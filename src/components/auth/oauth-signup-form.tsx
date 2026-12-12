"use client";

import { startTransition, useActionState, useEffect, useState } from "react";
import Link from "next/link";
import { CircleAlert } from "lucide-react";
import { completeCandidateOAuthSignup, completeEmployerOAuthSignup } from "@/server/actions/auth";
import { normalizeVerificationCode, readOAuthSignupFields, toFieldErrors, verificationCodeFormatError } from "@/lib/signup-validation";
import { Button } from "@/components/ui/button";
import { Field, Input } from "@/components/ui/form-controls";
import { BusinessFields, useBusinessFields } from "@/components/auth/business-fields";

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Asks only for what Google or Apple didn't share. A provider-verified email is
 * shown read-only; otherwise the person types one and confirms it with a code.
 */
export function OAuthSignupForm({
  accountType: type,
  initialName,
  providerLabel,
  verifiedEmail,
  suggestedEmail,
  next,
}: {
  accountType: "employer" | "candidate";
  initialName: string;
  providerLabel: string;
  verifiedEmail?: string;
  suggestedEmail?: string;
  /** Vacancy to open after the account exists. */
  next?: string;
}) {
  const [state, action, pending] = useActionState(type === "employer" ? completeEmployerOAuthSignup : completeCandidateOAuthSignup, undefined);
  const [name, setName] = useState(initialName);
  const [email, setEmail] = useState(verifiedEmail ?? suggestedEmail ?? "");
  const [code, setCode] = useState("");
  const [terms, setTerms] = useState(false);
  const [clientFieldErrors, setClientFieldErrors] = useState<Record<string, string>>({});
  const [dismissedFields, setDismissedFields] = useState<string[]>([]);
  const biz = useBusinessFields(state?.abn);

  // Remember the emailed code step, even when a later response (an ABN check) doesn't repeat it.
  const [sent, setSent] = useState<{ email: string; existing: boolean; resendAvailableAt?: number } | null>(null);
  // Only a "send code" response says whether the email has an account.
  const incoming =
    state?.verification && typeof state.existingAccount === "boolean"
      ? { email: state.verification.email, existing: state.existingAccount, resendAvailableAt: state.verification.resendAvailableAt }
      : null;
  if (incoming && (sent?.email !== incoming.email || sent.resendAvailableAt !== incoming.resendAvailableAt)) {
    setSent(incoming);
    setCode("");
  }

  const needsCode = !verifiedEmail;
  const normalizedEmail = email.trim().toLowerCase();
  const codeSent = needsCode && sent?.email === normalizedEmail;
  const linking = codeSent && sent.existing;
  const employer = type === "employer";

  const fe = { ...(state?.fieldErrors ?? {}) };
  for (const field of dismissedFields) delete fe[field];
  Object.assign(fe, clientFieldErrors);

  function dismiss(field: string) {
    setClientFieldErrors((prev) => {
      if (!(field in prev)) return prev;
      const next = { ...prev };
      delete next[field];
      return next;
    });
    setDismissedFields((prev) => (prev.includes(field) ? prev : [...prev, field]));
  }

  function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const submitter = (event.nativeEvent as SubmitEvent).submitter;
    const data = new FormData(event.currentTarget, submitter instanceof HTMLElement ? submitter : undefined);
    const intent = String(data.get("intent") ?? "create");
    let next: Record<string, string> = {};
    if (needsCode && intent !== "abn" && !EMAIL_PATTERN.test(normalizedEmail)) next.email = "Enter a valid email address";
    if (intent === "link" || intent === "create") {
      if (needsCode) {
        const codeError = verificationCodeFormatError(normalizeVerificationCode(code));
        if (codeError) next.verificationCode = codeError;
      }
    }
    if (intent === "create" || intent === "abn") {
      const parsed = readOAuthSignupFields(data);
      next = { ...(parsed.success ? {} : toFieldErrors(parsed.error)), ...next };
      if (intent === "abn") delete next.terms;
    }
    setClientFieldErrors(next);
    setDismissedFields([]);
    if (Object.keys(next).length > 0) return;
    startTransition(() => {
      action(data);
    });
  }

  const resendWait = useResendCountdown(codeSent ? sent?.resendAvailableAt : undefined);
  const codeBlock = codeSent ? (
    <>
      <p role="status" className="text-sm text-muted-foreground">
        We sent a 6-digit code to <span className="font-medium text-foreground">{sent.email}</span>. It expires in 10 minutes.
      </p>
      <Field label="Verification code" htmlFor="verificationCode" error={fe.verificationCode} required>
        <Input
          id="verificationCode"
          name="verificationCode"
          inputMode="numeric"
          autoComplete="one-time-code"
          maxLength={6}
          value={code}
          aria-invalid={!!fe.verificationCode}
          onChange={(e) => {
            setCode(e.target.value);
            dismiss("verificationCode");
          }}
        />
      </Field>
    </>
  ) : null;

  const emailField = needsCode ? (
    <div className="space-y-2">
      <Field label={employer ? "Work email" : "Email"} htmlFor="email" error={fe.email} hint={`${providerLabel} didn't share a confirmed email, so we'll send you a code.`} required>
        <Input
          id="email"
          name="email"
          type="email"
          autoComplete="email"
          value={email}
          aria-invalid={!!fe.email}
          onChange={(e) => {
            setEmail(e.target.value);
            dismiss("email");
          }}
        />
      </Field>
      <Button type="submit" name="intent" value="code" variant="secondary" size="sm" disabled={pending || resendWait > 0}>
        {codeSent ? (resendWait > 0 ? `Resend verification code in ${resendWait}s` : "Resend verification code") : "Send code"}
      </Button>
    </div>
  ) : (
    <Field label={employer ? "Work email" : "Email"} htmlFor="email" hint={`Confirmed by ${providerLabel}.`}>
      <Input id="email" value={verifiedEmail} readOnly disabled />
    </Field>
  );

  const errorBanner = state?.error ? (
    <p role="alert" className="flex items-start gap-2 rounded-md bg-danger-bg px-3 py-2 text-sm text-danger-fg">
      <CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden /> {state.error}
    </p>
  ) : null;

  if (linking) {
    return (
      <form action={action} className="space-y-4" noValidate onSubmit={onSubmit}>
        {next ? <input type="hidden" name="next" value={next} /> : null}
        {errorBanner}
        {emailField}
        <p className="rounded-md bg-primary-soft/50 px-3 py-2 text-sm" data-testid="oauth-link-existing">
          There&apos;s already a Matchbase account for {sent.email}. Enter the code to connect {providerLabel} to it and sign in.
        </p>
        {codeBlock}
        <Button type="submit" name="intent" value="link" className="w-full" disabled={pending}>
          {pending ? "Connecting…" : `Connect ${providerLabel} and sign in`}
        </Button>
      </form>
    );
  }

  const businessReady = !employer || biz.ready;
  const ready = businessReady && (!needsCode || codeSent);

  return (
    <form action={action} className="space-y-4" noValidate onSubmit={onSubmit}>
      <input type="hidden" name="accountType" value={type} />
      {next ? <input type="hidden" name="next" value={next} /> : null}
      {errorBanner}
      <Field label="Full name" htmlFor="name" error={fe.name} hint={initialName ? undefined : `${providerLabel} didn't share your name.`} required>
        <Input
          id="name"
          name="name"
          autoComplete="name"
          value={name}
          onChange={(e) => {
            setName(e.target.value);
            dismiss("name");
          }}
          aria-invalid={!!fe.name}
        />
      </Field>
      {emailField}
      {codeBlock}
      {employer ? <BusinessFields biz={biz} fe={fe} dismiss={dismiss} pending={pending} /> : null}
      <div>
        <label className="flex items-start gap-2 text-sm">
          <input
            type="checkbox"
            name="terms"
            checked={terms}
            onChange={(e) => {
              setTerms(e.target.checked);
              dismiss("terms");
            }}
            className="mt-0.5 size-4 accent-[var(--primary)]"
            aria-invalid={!!fe.terms}
          />
          <span>
            I agree to the{" "}
            <Link href="/terms" className="text-primary hover:underline">
              terms
            </Link>{" "}
            and{" "}
            <Link href="/privacy" className="text-primary hover:underline">
              privacy overview
            </Link>
            .
          </span>
        </label>
        {fe.terms ? (
          <p role="alert" className="mt-1 text-xs text-danger-fg">
            {fe.terms}
          </p>
        ) : null}
      </div>
      <Button type="submit" name="intent" value="create" className="w-full" disabled={pending || !ready}>
        {pending ? "Creating account…" : employer ? "Create employer account" : "Create free profile"}
      </Button>
      {!ready ? (
        <p className="text-center text-xs text-muted-foreground">
          {needsCode && !codeSent ? "Send a code to your email to continue." : "Verify your ABN and confirm the matching name to continue."}
        </p>
      ) : !employer ? (
        <p className="text-center text-xs text-muted-foreground">Your profile stays private until you choose to make it discoverable.</p>
      ) : null}
    </form>
  );
}

function useResendCountdown(availableAt?: number) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!availableAt) return;
    setNow(Date.now());
    if (availableAt <= Date.now()) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [availableAt]);
  if (!availableAt) return 0;
  return Math.max(0, Math.ceil((availableAt - now) / 1000));
}
