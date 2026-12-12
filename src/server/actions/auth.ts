"use server";

import { applicationReturnPath } from "@/lib/jobs/public-link";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { z } from "zod";
import { env } from "@/config/env";
import { decideVerification, toCheckView, type AbnDecision, type DecideOutcome } from "@/lib/abn/decide";
import { abnHeldByVerifiedOrganisation } from "@/lib/abn/legitimacy";
import type { AbnCheckView, AbnLookup } from "@/lib/abn/types";
import { DEFAULT_PIPELINE } from "@/lib/domain/labels";
import { emptyAvailability } from "@/lib/domain/time";
import type { Candidate, Organisation, OrganisationClaim, User } from "@/lib/domain/types";
import { PRODUCT_HOME, PRODUCT_INTENT_KEY, parseProductIntent } from "@/lib/products/routing";
import { workplaceIndustryById } from "@/lib/workforce/industry-awards";
import { lookupAbn } from "@/server/abr/client";
import { bootstrapSupabaseAccount, supabaseEmailTaken, supabaseEmailTakenByOther } from "@/server/auth/account-bootstrap";
import { linkIdentity } from "@/server/auth/oauth-accounts";
import { clearPendingSignup, readPendingSignup } from "@/server/auth/oauth-signup";
import { previewHostsGoogle, type OAuthProvider } from "@/server/auth/oidc";
import {
  normalizeVerificationCode,
  readAbnVerifyFields,
  readOAuthSignupFields,
  readSignupFields,
  toFieldErrors,
  verificationCodeFormatError,
} from "@/lib/signup-validation";
import { hashPassword, verifyPassword } from "@/server/auth/password";
import { ensureSupabasePortalAdmin, isReservedPortalEmail, portalHome } from "@/server/auth/portal-admin";
import {
  clearSignupEmailVerified,
  consumeSignupCode,
  discardSignupCode,
  issueSignupCode,
  loadSignupCode,
  markSignupEmailVerified,
  rememberSignupCode,
  SIGNUP_CODE_RESEND_MS,
  signupCodeError,
  signupCodeResendWait,
  signupEmailIsVerified,
  syncSignupCode,
  type SignupCodeResult,
} from "@/server/auth/signup-code";
import { endSession, getEmployerContext, getSessionUser, homeFor, homeForAsync, startSession } from "@/server/auth/session";
import { PREVIEW_DEMO_COOKIE } from "@/server/auth/cookie-name";
import { loadSupabaseSessionUser, signOutSupabaseAuth } from "@/server/auth/supabase-context";
import { DEMO_IDS } from "@/server/demo/seed";
import { commit, db } from "@/server/demo/store";
import { dataMode, getHiringRepo, isStorageError } from "@/server/db";
import { runWithDataMode } from "@/server/db/mode";
import { audit } from "@/server/services/audit";
import { sendSignupVerificationEmail, signupVerificationEmailReady } from "@/server/services/signup-email";
import { userClient } from "@/server/supabase/clients";
import { newId } from "@/server/util/ids";
import { rateLimit } from "@/server/util/rate-limit";

/** Post-signup destination from public CTA product intent (preference only). */
async function employerWelcomeHome(form?: FormData): Promise<string> {
  const fromForm = parseProductIntent(typeof form?.get("productIntent") === "string" ? String(form.get("productIntent")) : undefined);
  const jar = await cookies();
  const intent = fromForm ?? parseProductIntent(jar.get(PRODUCT_INTENT_KEY)?.value);
  if (intent === "teams") return `${PRODUCT_HOME.teams}?welcome=1`;
  return `${PRODUCT_HOME.hiring}?welcome=1`;
}

export type FormState =
  | {
      error?: string;
      fieldErrors?: Record<string, string>;
      /** Present after a code is emailed. The code itself is never returned. */
      verification?: { email: string; resendAvailableAt?: number };
      /** True only after the 6-digit code for verification.email was accepted. */
      emailVerified?: boolean;
      /** Employer signup: what the ABR said about the ABN. Never includes the ABR GUID. */
      abn?: AbnCheckView;
      /** Google/Apple signup: the typed email already has an account, so the code connects it instead. */
      existingAccount?: boolean;
    }
  | undefined;

function safeNext(next: unknown): string | null {
  return typeof next === "string" && next.startsWith("/") && !next.startsWith("//") ? next : null;
}

/** After a candidate account exists, return them to the vacancy they opened. */
function candidateAfterSignup(form: FormData): string {
  return applicationReturnPath(form.get("next")) ?? "/candidate/dashboard?welcome=1";
}

const loginSchema = z.object({ email: z.email("Enter a valid email address"), password: z.string().min(1, "Enter your password") });

export async function login(_prev: FormState, form: FormData): Promise<FormState> {
  const parsed = loginSchema.safeParse({
    email: String(form.get("email") ?? "")
      .trim()
      .toLowerCase(),
    password: form.get("password"),
  });
  if (!parsed.success) return { fieldErrors: Object.fromEntries(parsed.error.issues.map((i) => [String(i.path[0]), i.message])) };
  const limit = rateLimit(`login:${parsed.data.email}`, 8, 10 * 60_000);
  if (!limit.ok) return { error: "Too many sign-in attempts. Please wait a few minutes and try again." };

  const previewDemoPassword = process.env.VERCEL_ENV === "preview" && parsed.data.email.endsWith(".demo");
  if (previewDemoPassword && previewHostsGoogle()) await signOutSupabaseAuth();

  // Production auth: Supabase Auth only — never touch the demo store.
  if (dataMode() === "supabase" && !previewDemoPassword) {
    await ensureSupabasePortalAdmin(parsed.data.email);
    const sb = await userClient();
    const { data, error } = await sb.auth.signInWithPassword({
      email: parsed.data.email,
      password: parsed.data.password,
    });
    if (error || !data.user) {
      return { error: "That email and password combination didn't match an account." };
    }
    const session = await loadSupabaseSessionUser();
    if (!session) {
      return { error: "That email and password combination didn't match an account." };
    }
    await startSession(session.user.id);
    redirect(portalHome(session.user) ?? safeNext(form.get("next")) ?? (await homeForAsync(session.user)));
  }

  return runWithDataMode(previewDemoPassword ? "demo" : dataMode(), async () => {
    const state = db();
    const user = state.users.find((u) => u.email.toLowerCase() === parsed.data.email);
    const cred = user && state.credentials.find((c) => c.userId === user.id);
    if (!user || !cred || !verifyPassword(parsed.data.password, cred.passwordHash)) {
      return { error: "That email and password combination didn't match an account." };
    }
    if (previewDemoPassword) {
      const jar = await cookies();
      jar.set(PREVIEW_DEMO_COOKIE, "1", {
        httpOnly: true,
        sameSite: "lax",
        secure: env.NODE_ENV === "production",
        path: "/",
        maxAge: 60 * 60 * 24 * 7,
      });
    }
    await startSession(user.id);
    redirect(portalHome(user) ?? safeNext(form.get("next")) ?? homeFor(user));
  });
}

const PERSONAS: Record<string, { userId: string; orgId?: string }> = {
  owner: { userId: DEMO_IDS.maya, orgId: DEMO_IDS.northwind },
  recruiter: { userId: DEMO_IDS.daniel, orgId: DEMO_IDS.northwind },
  hiring_manager: { userId: DEMO_IDS.priya, orgId: DEMO_IDS.northwind },
  /** Fresh Hybe Collective owner — no seeded jobs or applications. */
  hybe_owner: { userId: DEMO_IDS.andy, orgId: DEMO_IDS.hybe },
  candidate: { userId: DEMO_IDS.sam },
  portal_admin: { userId: DEMO_IDS.portalAdmin },
};

/** One-click persona sign-in. Demo mode, and the development preview, only. */
export async function demoLogin(form: FormData | { persona: string; next?: string }) {
  if (env.APP_DATA_MODE !== "demo" && process.env.VERCEL_ENV !== "preview") throw new Error("Demo sign-in is disabled outside demo mode.");
  if (previewHostsGoogle()) await signOutSupabaseAuth();
  return runWithDataMode("demo", async () => {
    const personaKey = form instanceof FormData ? String(form.get("persona") ?? "") : form.persona;
    const nextRaw = form instanceof FormData ? form.get("next") : form.next;
    const persona = PERSONAS[personaKey];
    if (!persona) throw new Error("Unknown demo persona.");
    const user = db().users.find((u) => u.id === persona.userId);
    if (!user) throw new Error("Demo persona is missing from the demo data. Reset the demo data and try again.");
    if (process.env.VERCEL_ENV === "preview") {
      const jar = await cookies();
      jar.set(PREVIEW_DEMO_COOKIE, "1", {
        httpOnly: true,
        sameSite: "lax",
        secure: env.NODE_ENV === "production",
        path: "/",
        maxAge: 60 * 60 * 24 * 7,
      });
    }
    await startSession(user.id, persona.orgId);
    redirect(user.platformRole === "portal_admin" ? homeFor(user) : (safeNext(nextRaw) ?? homeFor(user)));
  });
}

export async function logout() {
  const session = await getSessionUser();
  const home = session ? homeFor(session.user) : "";
  await endSession();
  redirect(!session || home.startsWith("/candidate") || home.startsWith("/admin-portal") ? "/login" : "/employers/login");
}

export async function switchOrganisation(form: FormData) {
  const ctx = await getEmployerContext();
  const orgId = String(form.get("orgId"));
  if (!ctx || !ctx.memberships.some((m) => m.org.id === orgId)) throw new Error("You are not a member of that organisation.");
  await startSession(ctx.user.id, orgId, { keepAuthTime: true });
  redirect("/employer/dashboard");
}

const CODE_REQUESTS_PER_EMAIL = 5;
const CODE_REQUEST_WINDOW_MS = 10 * 60_000;
const CODE_REQUESTS_PER_IP = 20;

function verificationState(email: string, prev?: FormState): { email: string; resendAvailableAt?: number } {
  const resendAvailableAt = prev?.verification?.email === email ? prev.verification.resendAvailableAt : undefined;
  return resendAvailableAt ? { email, resendAvailableAt } : { email };
}

/** A previous code step, only when a code was actually emailed. */
function carriedVerification(prev: FormState, email: string): { email: string; resendAvailableAt: number } | undefined {
  const current = prev?.verification;
  if (!current || current.email !== email || current.resendAvailableAt == null) return undefined;
  return { email: current.email, resendAvailableAt: current.resendAvailableAt };
}

/** Emails a new code, or refuses while the resend countdown is still running. */
async function deliverSignupCode(email: string): Promise<
  | { ok: true; verification: { email: string; resendAvailableAt: number } }
  | { ok: false; error: string; verification?: { email: string; resendAvailableAt?: number } }
> {
  const delivery = signupVerificationEmailReady();
  if (!delivery.ok) return { ok: false, error: delivery.error };
  await loadSignupCode();
  const wait = signupCodeResendWait(email);
  if (wait > 0) {
    const seconds = Math.ceil(wait / 1000);
    return {
      ok: false,
      error: `Wait ${seconds} second${seconds === 1 ? "" : "s"} before requesting another code.`,
      verification: { email, resendAvailableAt: Date.now() + wait },
    };
  }
  const limited = await limitSignupCodeRequest(email);
  if (limited) return { ok: false, error: limited, verification: { email } };
  await clearSignupEmailVerified(email);
  const code = issueSignupCode(email);
  await rememberSignupCode(email);
  const sent = await sendSignupVerificationEmail(email, code);
  if (!sent.ok) {
    discardSignupCode(email);
    await syncSignupCode(email);
    return { ok: false, error: sent.error };
  }
  return { ok: true, verification: { email, resendAvailableAt: Date.now() + SIGNUP_CODE_RESEND_MS } };
}

async function takeSignupCode(email: string, code: string): Promise<SignupCodeResult> {
  await loadSignupCode();
  const check = consumeSignupCode(email, code);
  await syncSignupCode(email);
  return check;
}

async function limitSignupCodeRequest(email: string): Promise<string | null> {
  const ip = (await headers()).get("x-forwarded-for")?.split(",")[0]?.trim() || "local";
  const byEmail = rateLimit(`signup-code:${email}`, CODE_REQUESTS_PER_EMAIL, CODE_REQUEST_WINDOW_MS);
  const byIp = rateLimit(`signup-code-ip:${ip}`, CODE_REQUESTS_PER_IP, CODE_REQUEST_WINDOW_MS);
  if (!byEmail.ok || !byIp.ok) return "Too many verification codes requested. Please wait a few minutes and try again.";
  return null;
}

const ABN_LOOKUPS_PER_IP = 30;

async function checkAbn(v: { abn?: string; organisation?: string; tradingName?: string }): Promise<{ lookup: AbnLookup; view: AbnCheckView } | { error: string }> {
  const ip = (await headers()).get("x-forwarded-for")?.split(",")[0]?.trim() || "local";
  if (!rateLimit(`abn-lookup-ip:${ip}`, ABN_LOOKUPS_PER_IP, CODE_REQUEST_WINDOW_MS).ok) {
    return { error: "Too many ABN checks. Please wait a few minutes and try again." };
  }
  const lookup = await lookupAbn(v.abn ?? "");
  const typed = { organisation: v.organisation ?? "", tradingName: v.tradingName };
  const view = toCheckView(lookup, typed);
  if (dataMode() === "supabase") {
    try {
      view.heldElsewhere = await getHiringRepo().abnHeldByVerifiedOrganisation(view.abn);
    } catch (err) {
      if (!isStorageError(err)) throw err;
      return { error: "We couldn't check that ABN right now. Please try again in a moment." };
    }
  } else {
    view.heldElsewhere = abnHeldByVerifiedOrganisation(db().organisations, view.abn);
  }
  return { lookup, view };
}

function readAbnDecision(form: FormData): AbnDecision | undefined {
  const raw = form.get("abnDecision");
  return raw === "confirm" || raw === "review" ? raw : undefined;
}

/** Signup on the employer site: always creates an employer account, whatever the form says. */
export async function employerSignup(prev: FormState, form: FormData): Promise<FormState> {
  return signup("employer", prev, form);
}

/** Signup on the job-seeker site: always creates a job-seeker (candidate) account. */
export async function candidateSignup(prev: FormState, form: FormData): Promise<FormState> {
  return signup("candidate", prev, form);
}

async function signup(accountType: "employer" | "candidate", _prev: FormState, form: FormData): Promise<FormState> {
  form.set("accountType", accountType);
  const rawIntent = form.get("intent");
  const intent = rawIntent === "create" ? "create" : rawIntent === "abn" ? "abn" : rawIntent === "confirm" ? "confirm" : "code";
  const emailHint = String(form.get("email") ?? "")
    .trim()
    .toLowerCase();
  const carried = carriedVerification(_prev, emailHint);

  // Verify ABN can run before email/password — only org + ABN are required.
  if (intent === "abn") {
    const verified = emailHint && (await signupEmailIsVerified(emailHint)) ? { emailVerified: true as const } : {};
    if (accountType !== "employer") return { ...verified, ...(carried ? { verification: carried } : {}) };
    const abnParsed = readAbnVerifyFields(form);
    if (!abnParsed.success) {
      return { fieldErrors: toFieldErrors(abnParsed.error), ...verified, ...(carried ? { verification: carried } : {}), ...(_prev?.abn ? { abn: _prev.abn } : {}) };
    }
    const checked = await checkAbn(abnParsed.data);
    if ("error" in checked) return { error: checked.error, ...verified, ...(carried ? { verification: carried } : {}) };
    return { abn: checked.view, ...verified, ...(carried ? { verification: carried } : {}) };
  }

  const emailParsed = z.email("Enter a valid email address").max(120).safeParse(emailHint);
  const knownEmail = emailParsed.success ? emailParsed.data : "";
  const emailTaken = knownEmail
    ? isReservedPortalEmail(knownEmail) ||
      (dataMode() === "supabase" ? await supabaseEmailTaken(knownEmail) : db().users.some((u) => u.email.toLowerCase() === knownEmail))
    : false;

  if (intent === "code" || intent === "confirm") {
    if (!emailParsed.success) {
      return {
        fieldErrors: { email: emailParsed.error.issues[0]?.message ?? "Enter a valid email address" },
        ...(carried ? { verification: carried } : {}),
        ...(_prev?.abn ? { abn: _prev.abn } : {}),
      };
    }
    const email = emailParsed.data;
    if (emailTaken) {
      return { fieldErrors: { email: "An account with this email already exists. Try signing in." }, ...(carried ? { verification: carried } : {}), ...(_prev?.abn ? { abn: _prev.abn } : {}) };
    }
    if (intent === "code") {
      let abnView = _prev?.abn;
      if (accountType === "employer" && String(form.get("abn") ?? "").trim()) {
        const checked = await checkAbn({
          abn: String(form.get("abn") ?? ""),
          organisation: String(form.get("organisation") ?? ""),
          tradingName: String(form.get("tradingName") ?? "") || undefined,
        });
        if (!("error" in checked)) abnView = checked.view;
      }
      const delivered = await deliverSignupCode(email);
      if (!delivered.ok) {
        return { error: delivered.error, ...(delivered.verification ? { verification: delivered.verification } : {}), ...(abnView ? { abn: abnView } : {}) };
      }
      return { verification: delivered.verification, ...(abnView ? { abn: abnView } : {}) };
    }

    if (!rateLimit(`signup-verify:${email}`, 8, CODE_REQUEST_WINDOW_MS).ok) {
      return { error: "Too many attempts. Please wait a few minutes and try again.", verification: verificationState(email, _prev), ...(_prev?.abn ? { abn: _prev.abn } : {}) };
    }
    const code = normalizeVerificationCode(String(form.get("verificationCode") ?? ""));
    const formatError = verificationCodeFormatError(code);
    if (formatError) return { fieldErrors: { verificationCode: formatError }, verification: verificationState(email, _prev), ...(_prev?.abn ? { abn: _prev.abn } : {}) };
    const check = await takeSignupCode(email, code);
    if (check !== "ok") {
      return { fieldErrors: { verificationCode: signupCodeError(check) }, verification: verificationState(email, _prev), ...(_prev?.abn ? { abn: _prev.abn } : {}) };
    }
    await markSignupEmailVerified(email);
    return { emailVerified: true, verification: carried ?? { email, resendAvailableAt: Date.now() }, ...(_prev?.abn ? { abn: _prev.abn } : {}) };
  }

  const parsed = readSignupFields(form);
  if (!parsed.success) {
    return {
      fieldErrors: toFieldErrors(parsed.error),
      ...(carried ? { verification: carried } : {}),
      ...(_prev?.emailVerified && carried ? { emailVerified: true } : {}),
      ...(_prev?.abn ? { abn: _prev.abn } : {}),
    };
  }

  const v = parsed.data;
  const employer = v.accountType === "employer";
  const verified = await signupEmailIsVerified(v.email);
  if (!verified) {
    return { error: "Verify your email before creating your account.", ...(carried ? { verification: carried } : {}), ...(_prev?.abn ? { abn: _prev.abn } : {}) };
  }
  const takenNow =
    isReservedPortalEmail(v.email) ||
    (dataMode() === "supabase" ? await supabaseEmailTaken(v.email) : db().users.some((u) => u.email.toLowerCase() === v.email));
  if (takenNow) {
    return { fieldErrors: { email: "An account with this email already exists. Try signing in." }, emailVerified: true, verification: verificationState(v.email, _prev) };
  }

  let business: Extract<DecideOutcome, { ok: true }> | undefined;
  if (employer) {
    const decided = await decideBusiness(v, form);
    if (!decided.ok) return { ...decided.state, emailVerified: true, verification: verificationState(v.email, _prev) };
    business = decided.business;
  }

  if (dataMode() === "supabase") {
    try {
      const { user, orgId } = await bootstrapSupabaseAccount({
        accountType: v.accountType,
        name: v.name,
        email: v.email,
        password: v.password,
        organisation: v.organisation,
        tradingName: v.tradingName,
        workplace: v.workplace,
        industry: v.industry,
        business,
      });
      await clearSignupEmailVerified(v.email);
      await startSession(user.id, orgId);
      redirect(v.accountType === "employer" ? await employerWelcomeHome(form) : candidateAfterSignup(form));
    } catch (err) {
      if (isStorageError(err) && err.code === "conflict") {
        return { fieldErrors: { email: err.message }, emailVerified: true, verification: verificationState(v.email, _prev) };
      }
      throw err;
    }
  }

  const { user, orgId } = createAccount({ ...v, passwordHash: hashPassword(v.password), business });
  await clearSignupEmailVerified(v.email);
  await startSession(user.id, orgId);
  redirect(v.accountType === "employer" ? await employerWelcomeHome(form) : candidateAfterSignup(form));
}

/**
 * Finishes a Google/Apple signup with whatever the provider didn't share.
 * A provider-verified email is used as is (no password, no code). Otherwise
 * the person enters an email and confirms it with a code; if that email
 * already has an account, the provider is linked to it instead. Employers
 * still go through the ABN check.
 */
export async function completeEmployerOAuthSignup(prev: FormState, form: FormData): Promise<FormState> {
  return completeOAuthSignup("employer", prev, form);
}

export async function completeCandidateOAuthSignup(prev: FormState, form: FormData): Promise<FormState> {
  return completeOAuthSignup("candidate", prev, form);
}

async function completeOAuthSignup(accountType: "employer" | "candidate", _prev: FormState, form: FormData): Promise<FormState> {
  form.set("accountType", accountType);
  const pending = await readPendingSignup();
  if (!pending) return { error: "Your Google or Apple sign-in has expired. Go back to sign in and try again." };
  const rawIntent = form.get("intent");
  const intent = rawIntent === "abn" || rawIntent === "code" || rawIntent === "link" ? rawIntent : "create";

  // Production: OAuth identity lives in Supabase Auth. Profile/org/candidate bootstrap
  // requires an authenticated Auth user from the provider callback — never the demo store.
  if (dataMode() === "supabase") {
    return completeSupabaseOAuthSignup(accountType, _prev, form, pending, intent);
  }

  const state = db();

  if (state.authIdentities?.some((i) => i.provider === pending.provider && i.subject === pending.subject)) {
    return { error: "This account is already set up. Go back and sign in." };
  }

  if (intent === "abn") {
    const fields = new FormData();
    for (const [key, value] of form) fields.append(key, value);
    // Checking the ABN doesn't need the terms ticked yet; creating the account does.
    fields.set("terms", "on");
    const parsed = readOAuthSignupFields(fields);
    if (!parsed.success) return { fieldErrors: toFieldErrors(parsed.error) };
    if (parsed.data.accountType !== "employer") return {};
    const checked = await checkAbn(parsed.data);
    return "error" in checked ? { error: checked.error } : { abn: checked.view };
  }

  const providerEmail = pending.email;
  let email = providerEmail;
  if (!email) {
    const typed = z
      .email("Enter a valid email address")
      .max(120)
      .safeParse(
        String(form.get("email") ?? "")
          .trim()
          .toLowerCase(),
      );
    if (!typed.success) return { fieldErrors: { email: typed.error.issues[0]?.message ?? "Enter a valid email address" } };
    email = typed.data;
  }
  const verification = providerEmail ? undefined : { email };
  const existing = state.users.find((u) => u.email.toLowerCase() === email);

  if (intent === "code") {
    if (providerEmail) return {};
    const delivered = await deliverSignupCode(email);
    if (!delivered.ok) {
      return { error: delivered.error, ...(delivered.verification ? { verification: delivered.verification } : {}), existingAccount: !!existing };
    }
    return { verification: delivered.verification, existingAccount: !!existing };
  }

  if (intent === "link") {
    if (providerEmail || !existing) return { error: "There's no account to connect for this email.", verification };
    const codeError = await checkTypedCode(email, form);
    if (codeError) return { ...codeError, verification };
    linkIdentity(state, existing, { provider: pending.provider, subject: pending.subject, email }, new Date());
    audit({ actorId: existing.id, action: "auth.identity_linked", targetType: "user", targetId: existing.id, detail: `Connected ${pending.provider} after confirming ${email}` });
    commit();
    await clearPendingSignup();
    await startSession(existing.id);
    redirect(applicationReturnPath(form.get("next")) ?? homeFor(existing));
  }

  const parsed = readOAuthSignupFields(form);
  if (!parsed.success) return { fieldErrors: toFieldErrors(parsed.error), verification };
  const v = parsed.data;

  if (existing) {
    return providerEmail
      ? { error: "An account with this email already exists. Go back and sign in instead." }
      : { fieldErrors: { email: "An account with this email already exists. Send a code to connect it instead." }, verification };
  }
  if (!providerEmail) {
    const code = normalizeVerificationCode(String(form.get("verificationCode") ?? ""));
    const formatError = verificationCodeFormatError(code);
    if (formatError) return { fieldErrors: { verificationCode: formatError }, verification };
  }

  let business: Extract<DecideOutcome, { ok: true }> | undefined;
  if (v.accountType === "employer") {
    const decided = await decideBusiness(v, form);
    if (!decided.ok) return { ...decided.state, verification };
    business = decided.business;
  }

  if (!providerEmail) {
    const codeError = await checkTypedCode(email, form);
    if (codeError) return { ...codeError, verification };
  }

  const { user, orgId } = createAccount({ ...v, email, business, identity: { provider: pending.provider, subject: pending.subject } });
  audit({ orgId, actorId: user.id, action: "auth.signup_oauth", targetType: "user", targetId: user.id, detail: `Signed up with ${pending.provider}` });
  commit();
  await clearPendingSignup();
  await startSession(user.id, orgId);
  redirect(v.accountType === "employer" ? await employerWelcomeHome(form) : candidateAfterSignup(form));
}

/**
 * Finish Google/Apple signup against Supabase Auth.
 * Requires the Auth session from the provider callback (existingAuthUserId).
 * Live provider project credentials remain a B (ops) gap; this path is the D adapter.
 */
async function completeSupabaseOAuthSignup(
  accountType: "employer" | "candidate",
  _prev: FormState,
  form: FormData,
  pending: { provider: OAuthProvider; subject: string; email?: string },
  intent: "abn" | "code" | "link" | "create",
): Promise<FormState> {
  const sb = await userClient();
  const { data: authData } = await sb.auth.getUser();
  const authUser = authData.user;
  if (!authUser) {
    return {
      error:
        "Sign in with Google or Apple through Supabase Auth first, then finish account setup. Provider credentials must be configured in the Supabase project.",
    };
  }

  if (intent === "abn") {
    const fields = new FormData();
    for (const [key, value] of form) fields.append(key, value);
    fields.set("terms", "on");
    const parsed = readOAuthSignupFields(fields);
    if (!parsed.success) return { fieldErrors: toFieldErrors(parsed.error) };
    if (parsed.data.accountType !== "employer") return {};
    const checked = await checkAbn(parsed.data);
    return "error" in checked ? { error: checked.error } : { abn: checked.view };
  }

  if (intent === "link" || intent === "code") {
    return {
      error: "Connect an existing email via password sign-in, then link the provider in account settings. Signup linking of typed emails is demo-only.",
    };
  }

  const email = pending.email?.trim().toLowerCase();
  const authEmail = authUser.email?.trim().toLowerCase();
  if (!email || !authEmail || email !== authEmail) {
    return {
      error: "Google didn't confirm this email address, so it can't be used to open or join a Matchbase account. Sign in with your email and password instead.",
    };
  }

  if (await supabaseEmailTakenByOther(email, authUser.id)) {
    return { error: "An account with this email already exists. Sign in with your email and password instead." };
  }

  const parsed = readOAuthSignupFields(form);
  if (!parsed.success) return { fieldErrors: toFieldErrors(parsed.error) };
  const v = parsed.data;

  let business: Extract<DecideOutcome, { ok: true }> | undefined;
  if (v.accountType === "employer") {
    const decided = await decideBusiness(v, form);
    if (!decided.ok) return decided.state;
    business = decided.business;
  }

  try {
    const { user, orgId } = await bootstrapSupabaseAccount({
      accountType: v.accountType,
      name: v.name,
      email,
      organisation: v.organisation,
      tradingName: v.tradingName,
      workplace: v.workplace,
      industry: v.industry,
      business,
      existingAuthUserId: authUser.id,
      identity: { provider: pending.provider, subject: pending.subject },
    });
    await clearPendingSignup();
    await startSession(user.id, orgId);
    redirect(v.accountType === "employer" ? await employerWelcomeHome(form) : candidateAfterSignup(form));
  } catch (err) {
    if (isStorageError(err) && err.code === "conflict") {
      return { error: err.message };
    }
    throw err;
  }
}

/** Uses up the emailed code for a typed email. Returns an error state, or null when the code was right. */
async function checkTypedCode(email: string, form: FormData): Promise<NonNullable<FormState> | null> {
  if (!rateLimit(`signup-verify:${email}`, 8, CODE_REQUEST_WINDOW_MS).ok) return { error: "Too many attempts. Please wait a few minutes and try again." };
  const code = normalizeVerificationCode(String(form.get("verificationCode") ?? ""));
  const formatError = verificationCodeFormatError(code);
  if (formatError) return { fieldErrors: { verificationCode: formatError } };
  const check = await takeSignupCode(email, code);
  return check === "ok" ? null : { fieldErrors: { verificationCode: signupCodeError(check) } };
}

/** The browser's confirmation is only the person's say-so: check the ABN again before trusting anything. */
async function decideBusiness(
  v: { organisation?: string; abn?: string; tradingName?: string },
  form: FormData,
): Promise<{ ok: true; business: Extract<DecideOutcome, { ok: true }> } | { ok: false; state: NonNullable<FormState> }> {
  const checked = await checkAbn(v);
  if ("error" in checked) return { ok: false, state: { error: checked.error } };
  const outcome = decideVerification({
    lookup: checked.lookup,
    typed: { organisation: v.organisation ?? "", tradingName: v.tradingName },
    decision: readAbnDecision(form),
    chosenName: String(form.get("abnName") ?? "") || undefined,
    abnHeldByVerifiedOrg: checked.view.heldElsewhere ?? false,
    now: new Date(),
  });
  if (!outcome.ok) return { ok: false, state: { fieldErrors: { [outcome.field]: outcome.error }, abn: checked.view } };
  // Employer create requires a confirmed ABR name match — not manual review, inactive, or held-elsewhere shortcuts.
  if (outcome.verification.status !== "abn_validated") {
    return {
      ok: false,
      state: {
        fieldErrors: {
          abnDecision: "Verify your ABN and confirm the matching organisation name before creating your account.",
        },
        abn: checked.view,
      },
    };
  }
  return { ok: true, business: outcome };
}

interface NewAccount {
  accountType: "employer" | "candidate";
  name: string;
  email: string;
  /** Absent for people who sign in with Google or Apple only. */
  passwordHash?: string;
  organisation?: string;
  tradingName?: string;
  workplace?: string;
  industry?: string;
  business?: Extract<DecideOutcome, { ok: true }>;
  identity?: { provider: OAuthProvider; subject: string };
}

function workplaceFromSignup(industryId: string | undefined): {
  industry: string;
  settings: { workplaceIndustryId?: "retail" | "hospitality" | "restaurants" | "other"; unpaidMealMinutes?: number };
} {
  const industry = workplaceIndustryById(industryId);
  if (!industry) return { industry: "Not specified", settings: {} };
  return {
    industry: industry.label,
    settings: {
      workplaceIndustryId: industry.id,
      ...(industry.mealMax != null && industry.mealMin != null ? { unpaidMealMinutes: industry.mealMin } : {}),
    },
  };
}

/** Creates the user plus their organisation (employers) or candidate profile, and commits. */
function createAccount(v: NewAccount): { user: User; orgId?: string } {
  const state = db();
  const now = new Date().toISOString();
  const user: User = { id: newId("usr"), email: v.email, name: v.name, createdAt: now, isDemo: false };
  state.users.push(user);
  if (v.passwordHash) state.credentials.push({ userId: user.id, passwordHash: v.passwordHash });
  if (v.identity) linkIdentity(state, user, { ...v.identity, email: v.email }, new Date());
  const business = v.business;

  let orgId: string | undefined;
  if (v.accountType === "employer") {
    const org: Organisation = {
      id: newId("org"),
      name: v.organisation!,
      slug:
        v
          .organisation!.toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/(^-|-$)/g, "")
          .slice(0, 40) || "org",
      industry: workplaceFromSignup(v.industry).industry,
      headquarters: "",
      planId: "free",
      createdAt: now,
      isDemo: false,
      settings: {
        defaultCurrency: "AUD",
        timezone: "Australia/Sydney",
        clarificationAutopilot: true,
        clarificationResponseDays: 4,
        clarificationMaxReminders: 2,
        pipelineStages: DEFAULT_PIPELINE,
        ...workplaceFromSignup(v.industry).settings,
      },
      // Exclusive ABN is never assigned at signup — only after authority verification.
      abn: undefined,
      legalName: business?.legalName,
      tradingName: v.tradingName,
      workplaces: v.workplace ? [{ id: newId("wp"), label: v.workplace }] : [],
      verification: business?.verification,
    };
    state.organisations.push(org);
    state.members.push({ id: newId("mem"), orgId: org.id, userId: user.id, role: "owner", title: "Owner", assignedJobIds: [], joinedAt: now });
    const end = new Date(Date.now() + 30 * 86_400_000).toISOString();
    state.subscriptions.push({ id: newId("sub"), orgId: org.id, planId: "free", status: "active", provider: "mock", currentPeriodStart: now, currentPeriodEnd: end, cancelAtPeriodEnd: false });
    audit({ orgId: org.id, actorId: user.id, action: "organisation.created", targetType: "organisation", targetId: org.id });
    if (business) {
      const ver = business.verification;
      audit({
        orgId: org.id,
        actorId: user.id,
        action: "organisation.abn_checked",
        targetType: "organisation",
        targetId: org.id,
        detail: `${ver.status} via ${ver.source}; ABR result ${ver.abr?.result ?? "none"}${ver.reason ? `; ${ver.reason}` : ""}`,
      });
      if (business.createClaim && ver.checkedAbn) {
        state.organisationClaims ??= [];
        const claim: OrganisationClaim = {
          id: newId("oclaim"),
          workspaceOrgId: org.id,
          claimantUserId: user.id,
          checkedAbn: ver.checkedAbn,
          submittedName: v.organisation!,
          tradingName: v.tradingName,
          status: "pending",
          reason: ver.reason,
          createdAt: now,
          updatedAt: now,
        };
        state.organisationClaims.push(claim);
        audit({
          orgId: org.id,
          actorId: user.id,
          action: "organisation.claim_created",
          targetType: "organisation_claim",
          targetId: claim.id,
          detail: `Pending non-exclusive claim for ABN ${ver.checkedAbn}`,
        });
      }
    }
    orgId = org.id;
  } else {
    const candidate: Candidate = {
      id: newId("cand"),
      userId: user.id,
      fullName: v.name,
      preferredName: v.name.split(" ")[0],
      email: v.email,
      location: { lat: -33.8688, lng: 151.2093, label: "Not set", city: "", country: "" },
      headline: "",
      summary: "",
      searchStatus: "actively_looking",
      experience: [],
      skills: [],
      qualifications: [],
      yearsExperience: 0,
      availability: emptyAvailability("Australia/Sydney"),
      preferences: { desiredTitles: [], industries: [], employmentTypes: [], arrangements: [], preferredLocations: [], willingToRelocate: false },
      marketplace: { discoverable: false, paused: false, hiddenOrgIds: [] },
      consents: [{ id: newId("cns"), type: "application_processing", granted: true, at: now, context: "Accepted terms at sign-up" }],
      notificationPrefs: { inApp: true, email: false, clarificationRequests: true, invitations: false, jobRecommendations: true, maxClarificationsPerWeek: 3 },
      profileUpdatedAt: now,
      availabilityUpdatedAt: now,
      salaryUpdatedAt: now,
      createdAt: now,
      applicantOnly: false,
      isDemo: false,
    };
    state.candidates.push(candidate);
    user.candidateId = candidate.id;
  }
  commit();
  return { user, orgId };
}

export async function currentUserHome(): Promise<string | null> {
  const s = await getSessionUser();
  return s ? homeFor(s.user) : null;
}
