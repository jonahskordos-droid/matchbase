import "server-only";
import { createHmac, randomInt, timingSafeEqual } from "node:crypto";
import { cookies } from "next/headers";
import { env, integrations } from "@/config/env";
import { SIGNUP_CODE_COOKIE, SIGNUP_VERIFIED_COOKIE } from "@/server/auth/cookie-name";

/**
 * One-time signup codes. Only a hash is kept, bound to the email address.
 * The hash also lives in an httpOnly cookie so a later request on another
 * server can check it. The plaintext code is emailed and never stored.
 * Never log the code.
 */

const TTL_MS = 10 * 60_000;
const MAX_ATTEMPTS = 5;
/** How long a person must wait before a new code replaces the current one. */
export const SIGNUP_CODE_RESEND_MS = 60_000;

export type SignupCodeResult = "ok" | "mismatch" | "expired" | "locked" | "missing";

interface PendingCode {
  hash: Buffer;
  expiresAt: number;
  attempts: number;
  sentAt: number;
}

const g = globalThis as unknown as { __mbSignupCodes?: Map<string, PendingCode> };
function pendingCodes(): Map<string, PendingCode> {
  return (g.__mbSignupCodes ??= new Map());
}

function hashCode(email: string, code: string): Buffer {
  return createHmac("sha256", env.SESSION_SECRET).update(`signup-email-code\0${email}\0${code}`).digest();
}

function dummyHash(): Buffer {
  return createHmac("sha256", env.SESSION_SECRET).update("signup-email-code-dummy").digest();
}

export function formatSignupCode(n: number): string {
  return n.toString().padStart(6, "0");
}

/** Replaces any previous code for this email. Returns the plaintext code once. */
export function issueSignupCode(email: string): string {
  const code = formatSignupCode(randomInt(0, 1_000_000));
  const now = Date.now();
  pendingCodes().set(email, { hash: hashCode(email, code), expiresAt: now + TTL_MS, attempts: 0, sentAt: now });
  rememberIssuedCodeForTests(email, code);
  return code;
}

/** Milliseconds until this email may be sent a replacement code. */
export function signupCodeResendWait(email: string, now = Date.now()): number {
  const entry = pendingCodes().get(email);
  if (!entry || entry.expiresAt <= now) return 0;
  return Math.max(0, entry.sentAt + SIGNUP_CODE_RESEND_MS - now);
}

export function discardSignupCode(email: string): void {
  pendingCodes().delete(email);
}

/** Checks the code for this email. A match is single-use and removed immediately. */
export function consumeSignupCode(email: string, code: string): SignupCodeResult {
  if (!/^\d{6}$/.test(code)) return "mismatch";
  const actual = hashCode(email, code);
  const entry = pendingCodes().get(email);
  if (!entry) {
    timingSafeEqual(actual, dummyHash());
    return "missing";
  }
  if (entry.expiresAt <= Date.now()) {
    pendingCodes().delete(email);
    if (actual.length === entry.hash.length) timingSafeEqual(actual, entry.hash);
    return "expired";
  }
  const match = actual.length === entry.hash.length && timingSafeEqual(actual, entry.hash);
  if (!match) {
    entry.attempts += 1;
    if (entry.attempts >= MAX_ATTEMPTS) {
      pendingCodes().delete(email);
      return "locked";
    }
    return "mismatch";
  }
  pendingCodes().delete(email);
  return "ok";
}

export function signupCodeError(result: Exclude<SignupCodeResult, "ok">): string {
  switch (result) {
    case "expired":
      return "That code has expired. Request a new one.";
    case "locked":
      return "Too many incorrect attempts. Request a new code.";
    case "missing":
      return "Request a verification code for this email first.";
    case "mismatch":
      return "That code doesn't match.";
  }
}

/**
 * No email provider is wired up. In demo or development the caller may show the
 * code in the UI, labelled as a demo delivery — never as a sent email.
 */
export function signupCodeDeliveryAvailable(): { ok: true } | { ok: false; error: string } {
  if (integrations.email) {
    return { ok: false, error: "Email delivery isn't available in this build, so a verification code can't be sent." };
  }
  if (env.APP_DATA_MODE === "demo" || env.NODE_ENV === "development") return { ok: true };
  return { ok: false, error: "Email isn't configured, so a verification code can't be sent." };
}

interface StoredCode {
  email: string;
  hash: string;
  exp: number;
  attempts: number;
  sentAt: number;
}

function sealStored(record: StoredCode): string {
  const body = Buffer.from(JSON.stringify(record)).toString("base64url");
  const sig = createHmac("sha256", env.SESSION_SECRET).update(`signup-code-cookie\0${body}`).digest("base64url");
  return `${body}.${sig}`;
}

function openStored(token: string | undefined): StoredCode | null {
  if (!token) return null;
  const dot = token.lastIndexOf(".");
  if (dot <= 0) return null;
  const body = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = createHmac("sha256", env.SESSION_SECRET).update(`signup-code-cookie\0${body}`).digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(body, "base64url").toString()) as StoredCode;
    if (!parsed.email || !parsed.hash || typeof parsed.exp !== "number") return null;
    return parsed;
  } catch {
    return null;
  }
}

/** Copies the hashed code into an httpOnly cookie so another server can check it. */
export async function rememberSignupCode(email: string): Promise<void> {
  const entry = pendingCodes().get(email);
  if (!entry) return;
  const jar = await cookies();
  jar.set(
    SIGNUP_CODE_COOKIE,
    sealStored({
      email,
      hash: entry.hash.toString("base64"),
      exp: entry.expiresAt,
      attempts: entry.attempts,
      sentAt: entry.sentAt,
    }),
    {
      httpOnly: true,
      sameSite: "lax",
      secure: env.NODE_ENV === "production",
      path: "/",
      maxAge: Math.max(1, Math.ceil((entry.expiresAt - Date.now()) / 1000)),
    },
  );
}

/** Loads the cookie into this process when the in-memory copy is missing or older. */
export async function loadSignupCode(): Promise<void> {
  const jar = await cookies();
  const stored = openStored(jar.get(SIGNUP_CODE_COOKIE)?.value);
  if (!stored) return;
  const current = pendingCodes().get(stored.email);
  if (current && current.sentAt >= stored.sentAt) return;
  pendingCodes().set(stored.email, {
    hash: Buffer.from(stored.hash, "base64"),
    expiresAt: stored.exp,
    attempts: stored.attempts,
    sentAt: stored.sentAt,
  });
}

/** Writes the latest attempt count, or clears the cookie once the code is gone. */
export async function syncSignupCode(email: string): Promise<void> {
  if (pendingCodes().has(email)) {
    await rememberSignupCode(email);
    return;
  }
  const jar = await cookies();
  jar.delete(SIGNUP_CODE_COOKIE);
}

const lastIssued = { email: "", code: "" };

function rememberIssuedCodeForTests(email: string, code: string) {
  if (process.env.NODE_ENV !== "test") return;
  lastIssued.email = email;
  lastIssued.code = code;
}

/** Test-only. Production callers never receive the code back. */
export function __lastSignupCodeForTests(email: string): string | undefined {
  if (process.env.NODE_ENV !== "test") return undefined;
  return lastIssued.email === email ? lastIssued.code : undefined;
}

const VERIFIED_MS = 30 * 60_000;
const verifiedEmails = globalThis as unknown as { __mbSignupVerified?: Map<string, number> };
function verifiedMap(): Map<string, number> {
  return (verifiedEmails.__mbSignupVerified ??= new Map());
}

function sealVerified(email: string, exp: number): string {
  const body = Buffer.from(JSON.stringify({ email, exp })).toString("base64url");
  const sig = createHmac("sha256", env.SESSION_SECRET).update(`signup-verified\0${body}`).digest("base64url");
  return `${body}.${sig}`;
}

function openVerified(token: string | undefined): { email: string; exp: number } | null {
  if (!token) return null;
  const dot = token.lastIndexOf(".");
  if (dot <= 0) return null;
  const body = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = createHmac("sha256", env.SESSION_SECRET).update(`signup-verified\0${body}`).digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(body, "base64url").toString()) as { email?: string; exp?: number };
    if (!parsed.email || typeof parsed.exp !== "number") return null;
    return { email: parsed.email, exp: parsed.exp };
  } catch {
    return null;
  }
}

/** Remembers that this email entered the right code. A new code clears it. */
export async function markSignupEmailVerified(email: string): Promise<void> {
  const exp = Date.now() + VERIFIED_MS;
  verifiedMap().set(email, exp);
  const jar = await cookies();
  jar.set(SIGNUP_VERIFIED_COOKIE, sealVerified(email, exp), {
    httpOnly: true,
    sameSite: "lax",
    secure: env.NODE_ENV === "production",
    path: "/",
    maxAge: Math.ceil(VERIFIED_MS / 1000),
  });
}

export async function clearSignupEmailVerified(email: string): Promise<void> {
  verifiedMap().delete(email);
  const jar = await cookies();
  const stored = openVerified(jar.get(SIGNUP_VERIFIED_COOKIE)?.value);
  if (!stored || stored.email === email) jar.delete(SIGNUP_VERIFIED_COOKIE);
}

export async function signupEmailIsVerified(email: string): Promise<boolean> {
  const jar = await cookies();
  const stored = openVerified(jar.get(SIGNUP_VERIFIED_COOKIE)?.value);
  if (stored && stored.exp > Date.now()) verifiedMap().set(stored.email, stored.exp);
  const exp = verifiedMap().get(email);
  return typeof exp === "number" && exp > Date.now();
}

export function __resetSignupCodesForTests() {
  pendingCodes().clear();
  verifiedMap().clear();
  lastIssued.email = "";
  lastIssued.code = "";
}
