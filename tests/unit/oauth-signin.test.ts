import { generateKeyPairSync, sign as cryptoSign, type JsonWebKey } from "node:crypto";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { readOAuthSignupFields } from "@/lib/signup-validation";
import { setAbrClientForTests } from "@/server/abr/client";
import { completeCandidateOAuthSignup, completeEmployerOAuthSignup } from "@/server/actions/auth";
import { setMyPasscode } from "@/server/actions/passcode";
import { OAUTH_SIGNUP_COOKIE, SESSION_COOKIE } from "@/server/auth/cookie-name";
import { passwordlessConfirmation, resolveOAuthUser } from "@/server/auth/oauth-accounts";
import { appleNameFromForm, authorizationUrl, newHandshake, OAuthError, safeNextPath, seal, unseal, verifyIdToken, type VerifiedProfile } from "@/server/auth/oidc";
import { __lastSignupCodeForTests } from "@/server/auth/signup-code";
import { decodeSession, encodeSession, signedInRecently } from "@/server/auth/session";
import { db } from "@/server/demo/store";
import type { DemoState } from "@/server/demo/state";

const jar = vi.hoisted(() => new Map<string, string>());

vi.mock("next/headers", () => ({
  headers: async () => ({ get: () => null }),
  cookies: async () => ({
    get: (name: string) => (jar.has(name) ? { name, value: jar.get(name) } : undefined),
    set: (name: string, value: string) => void jar.set(name, value),
    delete: (name: string | { name: string }) => void jar.delete(typeof name === "string" ? name : name.name),
  }),
}));

vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`redirect:${url}`);
  },
  notFound: () => {
    throw new Error("notFound");
  },
}));

vi.mock("next/cache", () => ({ revalidatePath: () => {}, revalidateTag: () => {} }));

// ---------------------------------------------------------------------------
// ID token verification
// ---------------------------------------------------------------------------

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const KEYS: JsonWebKey[] = [{ ...publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256", use: "sig" }];
const NOW = Date.parse("2026-10-14T00:00:00Z");
const b64 = (v: object) => Buffer.from(JSON.stringify(v)).toString("base64url");

function idToken(claims: Record<string, unknown> = {}, header: Record<string, unknown> = {}) {
  const h = b64({ alg: "RS256", kid: "k1", ...header });
  const p = b64({
    iss: "https://accounts.google.com",
    aud: "client-123",
    exp: NOW / 1000 + 300,
    nonce: "nonce-abc",
    sub: "google-sub-1",
    email: "Person@Example.com",
    email_verified: true,
    name: "Pat Person",
    ...claims,
  });
  return `${h}.${p}.${cryptoSign("RSA-SHA256", Buffer.from(`${h}.${p}`), privateKey).toString("base64url")}`;
}

const verify = (token: string, provider: "google" | "apple" = "google") => verifyIdToken(provider, token, { keys: KEYS, audience: "client-123", nonce: "nonce-abc", now: NOW });

function rejects(token: string, message: string, provider: "google" | "apple" = "google") {
  let error: unknown;
  try {
    verify(token, provider);
  } catch (err) {
    error = err;
  }
  expect(error).toBeInstanceOf(OAuthError);
  expect((error as OAuthError).message).toBe(message);
}

describe("ID token verification", () => {
  it("returns the profile from a valid token, with the email lowercased", () => {
    expect(verify(idToken())).toEqual({ provider: "google", subject: "google-sub-1", email: "person@example.com", emailVerified: true, name: "Pat Person" });
  });

  it("accepts Apple's string email_verified and audience arrays", () => {
    const token = idToken({ iss: "https://appleid.apple.com", aud: ["other", "client-123"], email_verified: "true", name: undefined });
    expect(verify(token, "apple")).toMatchObject({ provider: "apple", emailVerified: true });
  });

  it("rejects a tampered payload", () => {
    const [h, , s] = idToken().split(".");
    rejects(`${h}.${b64({ iss: "https://accounts.google.com", aud: "client-123", exp: NOW / 1000 + 300, nonce: "nonce-abc", sub: "attacker" })}.${s}`, "Bad token signature.");
  });

  it("rejects the wrong issuer, audience, nonce, an expired token and a missing subject", () => {
    rejects(idToken({ iss: "https://evil.example" }), "Wrong token issuer.");
    rejects(idToken(), "Wrong token issuer.", "apple");
    rejects(idToken({ aud: "someone-else" }), "Token wasn't issued for this app.");
    rejects(idToken({ nonce: "replayed" }), "Token nonce doesn't match.");
    rejects(idToken({ exp: NOW / 1000 - 120 }), "Token has expired.");
    rejects(idToken({ sub: "" }), "Token has no subject.");
  });

  it("rejects unknown keys and other algorithms", () => {
    rejects(idToken({}, { kid: "other" }), "Unknown signing key.");
    rejects(idToken({}, { alg: "none" }), "Unexpected token algorithm.");
    rejects("not-a-token", "Malformed ID token.");
  });

  it("reads Apple's one-time name field and ignores junk", () => {
    expect(appleNameFromForm(JSON.stringify({ name: { firstName: "Ana", lastName: "Silva" } }))).toBe("Ana Silva");
    expect(appleNameFromForm("{not json")).toBeUndefined();
    expect(appleNameFromForm(null)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Handshake helpers
// ---------------------------------------------------------------------------

describe("sign-in handshake", () => {
  it("seals values that can't be tampered with or used after expiry", () => {
    const token = seal({ provider: "google", subject: "s" }, 60, NOW);
    expect(unseal<{ subject: string }>(token, NOW)?.subject).toBe("s");
    expect(unseal(token, NOW + 61_000)).toBeNull();
    const [body, sig] = token.split(".");
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, "base64url").toString()), subject: "x" })).toString("base64url");
    expect(unseal(`${forged}.${sig}`, NOW)).toBeNull();
  });

  it("won't accept a session cookie as a sealed value", () => {
    const session = encodeSession({ uid: "usr_maya", exp: NOW / 1000 + 600 });
    expect(unseal(session, NOW)).toBeNull();
  });

  it("only follows same-site paths after sign-in", () => {
    expect(safeNextPath("/employer/dashboard")).toBe("/employer/dashboard");
    expect(safeNextPath("//evil.example")).toBeUndefined();
    expect(safeNextPath("/\\evil.example")).toBeUndefined();
    expect(safeNextPath("https://evil.example")).toBeUndefined();
    expect(safeNextPath("/next?to=https://evil.example")).toBeUndefined();
  });

  it("uses PKCE for Google and a form post for Apple, without exposing secrets", () => {
    const google = new URL(authorizationUrl(newHandshake("google", undefined, "signin")));
    expect(google.searchParams.get("code_challenge_method")).toBe("S256");
    expect(google.searchParams.get("code_challenge")).toBeTruthy();
    expect(google.searchParams.get("redirect_uri")).toMatch(/\/auth\/google\/callback$/);
    expect(google.search).not.toMatch(/secret|verifier/i);
    const apple = new URL(authorizationUrl(newHandshake("apple", undefined, "signin")));
    expect(apple.searchParams.get("response_mode")).toBe("form_post");
    expect(apple.searchParams.get("code_challenge")).toBeNull();
  });

  it("treats a sign-in as recent for ten minutes", () => {
    expect(signedInRecently(NOW / 1000 - 599, 600, NOW)).toBe(true);
    expect(signedInRecently(NOW / 1000 - 601, 600, NOW)).toBe(false);
    expect(signedInRecently(undefined, 600, NOW)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Matching a provider account to a Matchbase user
// ---------------------------------------------------------------------------

function fakeState(): DemoState {
  return {
    users: [{ id: "usr_1", email: "maya@northwind.example", name: "Maya", createdAt: "", isDemo: false }],
    credentials: [{ userId: "usr_1", passwordHash: "x" }],
    authIdentities: [],
  } as unknown as DemoState;
}

const profile = (over: Partial<VerifiedProfile> = {}): VerifiedProfile => ({ provider: "google", subject: "g-1", email: "maya@northwind.example", emailVerified: true, ...over });

describe("resolving who a Google/Apple account signs in as", () => {
  const now = new Date(NOW);

  it("links an existing account with the same verified email, then signs straight in next time", () => {
    const state = fakeState();
    expect(resolveOAuthUser(state, profile(), now)).toMatchObject({ kind: "user", linked: true, user: { id: "usr_1" } });
    expect(state.authIdentities).toHaveLength(1);
    expect(resolveOAuthUser(state, profile({ email: "changed@gmail.example" }), now)).toMatchObject({ kind: "user", linked: false, user: { id: "usr_1" } });
  });

  it("never links an account from an unverified or missing email: the person is asked for one instead", () => {
    const state = fakeState();
    expect(resolveOAuthUser(state, profile({ emailVerified: false }), now)).toEqual({
      kind: "signup",
      pending: { provider: "google", subject: "g-1", suggestedEmail: "maya@northwind.example", name: undefined },
    });
    expect(resolveOAuthUser(state, profile({ email: undefined, name: "Maya" }), now)).toEqual({
      kind: "signup",
      pending: { provider: "google", subject: "g-1", suggestedEmail: undefined, name: "Maya" },
    });
    expect(state.authIdentities).toHaveLength(0);
  });

  it("sends someone new to finish signing up with their details filled in", () => {
    const state = fakeState();
    const res = resolveOAuthUser(state, profile({ email: "new@person.example", name: "New Person" }), now);
    expect(res).toEqual({ kind: "signup", pending: { provider: "google", subject: "g-1", email: "new@person.example", name: "New Person" } });
    expect(state.authIdentities).toHaveLength(0);
  });

  it("knows who has no password", () => {
    const state = fakeState();
    expect(passwordlessConfirmation(state, "usr_1", true)).toBeNull();
    state.credentials = [];
    resolveOAuthUser(state, profile(), now);
    expect(passwordlessConfirmation(state, "usr_1", false)).toEqual({ recent: false, providers: [{ provider: "google", label: "Google" }] });
  });
});

// ---------------------------------------------------------------------------
// Finishing a Google/Apple signup
// ---------------------------------------------------------------------------

function completeForm(fields: Record<string, string>) {
  const form = new FormData();
  for (const [k, v] of Object.entries({ terms: "on", ...fields })) form.set(k, v);
  return form;
}

async function expectRedirect(promise: Promise<unknown>) {
  await expect(promise).rejects.toThrow(/^redirect:/);
}

describe("finishing a Google/Apple signup", () => {
  beforeAll(() => setAbrClientForTests(null));
  beforeEach(() => jar.clear());

  it("needs the pending sign-in", async () => {
    const res = await completeCandidateOAuthSignup(undefined, completeForm({ accountType: "candidate", name: "Kim Lee" }));
    expect(res?.error).toMatch(/expired/);
  });

  it("validates without a password or email field", () => {
    const parsed = readOAuthSignupFields(completeForm({ accountType: "employer", name: "Kim Lee", organisation: "", abn: "123" }));
    expect(parsed.success).toBe(false);
    if (!parsed.success) expect(parsed.error.issues.map((i) => i.path[0])).toEqual(expect.arrayContaining(["organisation", "abn"]));
  });

  it("creates a candidate with no password, linked to the provider and signed in", async () => {
    jar.set(OAUTH_SIGNUP_COOKIE, seal({ provider: "apple", subject: "apple-sub-cand", email: "kim.oauth@example.com", name: "Kim Lee" }, 600));
    await expectRedirect(completeCandidateOAuthSignup(undefined, completeForm({ accountType: "candidate", name: "Kim Lee" })));
    const state = db();
    const user = state.users.find((u) => u.email === "kim.oauth@example.com")!;
    expect(user).toBeTruthy();
    expect(state.credentials.some((c) => c.userId === user.id)).toBe(false);
    expect(state.authIdentities?.find((i) => i.userId === user.id)).toMatchObject({ provider: "apple", subject: "apple-sub-cand" });
    expect(state.candidates.some((c) => c.userId === user.id)).toBe(true);
    expect(jar.has(OAUTH_SIGNUP_COOKIE)).toBe(false);
    expect(decodeSession(jar.get(SESSION_COOKIE))?.uid).toBe(user.id);
  });

  it("takes the account type from the site, not the submitted form", async () => {
    jar.set(OAUTH_SIGNUP_COOKIE, seal({ provider: "google", subject: "g-seeker-site", email: "jo.seeker@example.com", name: "Jo Seeker" }, 600));
    await expectRedirect(
      completeCandidateOAuthSignup(
        undefined,
        completeForm({
          accountType: "employer",
          name: "Jo Seeker",
          organisation: "Test Org",
          abn: "53 000 000 851",
          abnDecision: "confirm",
          abnName: "TEST ORG PTY LTD",
        }),
      ),
    );
    const state = db();
    const user = state.users.find((u) => u.email === "jo.seeker@example.com")!;
    expect(state.candidates.some((c) => c.userId === user.id)).toBe(true);
    expect(state.members.some((m) => m.userId === user.id)).toBe(false);
  });

  it("refuses an email that already has an account", async () => {
    jar.set(OAUTH_SIGNUP_COOKIE, seal({ provider: "google", subject: "g-dupe", email: "kim.oauth@example.com" }, 600));
    const res = await completeCandidateOAuthSignup(undefined, completeForm({ accountType: "candidate", name: "Kim Again" }));
    expect(res?.error).toMatch(/already exists/);
  });

  it("asks for an email the provider didn't share and confirms it with a code before creating the account", async () => {
    jar.set(OAUTH_SIGNUP_COOKIE, seal({ provider: "apple", subject: "apple-no-email" }, 600));
    const base = { accountType: "candidate", name: "Noor Hidden" };

    expect((await completeCandidateOAuthSignup(undefined, completeForm({ ...base, intent: "create", email: "" })))?.fieldErrors?.email).toBe("Enter a valid email address");
    const sent = await completeCandidateOAuthSignup(undefined, completeForm({ ...base, intent: "code", email: "Noor.Hidden@example.com" }));
    expect(sent).toMatchObject({ verification: { email: "noor.hidden@example.com" }, existingAccount: false });
    const code = __lastSignupCodeForTests("noor.hidden@example.com")!;
    expect(sent?.verification).not.toHaveProperty("demoCode");

    const wrong = await completeCandidateOAuthSignup(undefined, completeForm({ ...base, intent: "create", email: "noor.hidden@example.com", verificationCode: code === "000000" ? "111111" : "000000" }));
    expect(wrong?.fieldErrors?.verificationCode).toBeTruthy();
    expect(db().users.some((u) => u.email === "noor.hidden@example.com")).toBe(false);

    await expectRedirect(completeCandidateOAuthSignup(undefined, completeForm({ ...base, intent: "create", email: "noor.hidden@example.com", verificationCode: code })));
    const user = db().users.find((u) => u.email === "noor.hidden@example.com")!;
    expect(db().authIdentities?.find((i) => i.userId === user.id)).toMatchObject({ provider: "apple", subject: "apple-no-email" });
  });

  it("connects the provider to an existing account once the person proves they own its email", async () => {
    jar.set(OAUTH_SIGNUP_COOKIE, seal({ provider: "google", subject: "g-unverified-maya", suggestedEmail: "maya@northwind.demo" }, 600));
    const sent = await completeCandidateOAuthSignup(undefined, completeForm({ intent: "code", email: "maya@northwind.demo" }));
    expect(sent).toMatchObject({ existingAccount: true });

    const maya = db().users.find((u) => u.email === "maya@northwind.demo")!;
    // Org members enter via product home (/app/hiring); legacy /employer redirects still resolve there.
    await expect(completeCandidateOAuthSignup(undefined, completeForm({ intent: "link", email: "maya@northwind.demo", verificationCode: __lastSignupCodeForTests("maya@northwind.demo")! }))).rejects.toThrow(
      /^redirect:\/(app\/hiring|employer)/,
    );
    expect(db().authIdentities?.find((i) => i.subject === "g-unverified-maya")?.userId).toBe(maya.id);
    expect(decodeSession(jar.get(SESSION_COOKIE))?.uid).toBe(maya.id);
    expect(db().users.filter((u) => u.email === "maya@northwind.demo")).toHaveLength(1);
  });

  it("puts employers through the ABN check, then lets a password-less owner set a passcode after a recent sign-in", async () => {
    jar.set(OAUTH_SIGNUP_COOKIE, seal({ provider: "google", subject: "g-employer", email: "owner.oauth@example.com", name: "Olive Owner" }, 600));
    const base = { accountType: "employer", name: "Olive Owner", organisation: "Olive Goods", abn: "53 000 000 851", industry: "retail" };

    const checked = await completeEmployerOAuthSignup(undefined, completeForm({ ...base, intent: "abn", terms: "" }));
    expect(checked?.abn?.checkedFor.abn).toBe("53000000851");
    expect(checked?.abn?.match.kind).not.toBe("none");
    expect(db().users.some((u) => u.email === "owner.oauth@example.com")).toBe(false);

    await expectRedirect(
      completeEmployerOAuthSignup(undefined, completeForm({ ...base, intent: "create", abnDecision: "confirm", abnName: "OLIVE GOODS" })),
    );
    const state = db();
    const user = state.users.find((u) => u.email === "owner.oauth@example.com")!;
    const org = state.organisations.find((o) => o.id === state.members.find((m) => m.userId === user.id)?.orgId)!;
    expect(org).toMatchObject({ name: "Olive Goods", verification: { status: "abn_validated", checkedAbn: "53000000851" } });
    expect(state.credentials.some((c) => c.userId === user.id)).toBe(false);

    expect(await setMyPasscode({ passcode: "4826", confirm: "4826" })).toEqual({ ok: true, data: undefined });

    const session = decodeSession(jar.get(SESSION_COOKIE))!;
    jar.set(SESSION_COOKIE, encodeSession({ ...session, at: Math.floor(Date.now() / 1000) - 3600 }));
    const stale = await setMyPasscode({ passcode: "1357", confirm: "1357" });
    expect(stale).toMatchObject({ ok: false, error: expect.stringMatching(/signing in again/) });
  });
});
