"use client";

import { startTransition, useActionState, useEffect, useState } from "react";
import { useFormStatus } from "react-dom";
import Link from "next/link";
import { CircleAlert, Eye, EyeOff } from "lucide-react";
import { candidateSignup, employerSignup } from "@/server/actions/auth";
import { abnFormatError } from "@/lib/abn/format";
import { normalizeVerificationCode, readSignupFields, toFieldErrors, verificationCodeFormatError } from "@/lib/signup-validation";
import { Button } from "@/components/ui/button";
import { Field, Input } from "@/components/ui/form-controls";
import { BusinessFields, useBusinessFields } from "@/components/auth/business-fields";
/** Each site has its own signup: the employer site creates employer accounts, the main site job-seeker accounts. */
export function SignupForm({
  accountType: type,
  productIntent,
  next,
}: {
  accountType: "employer" | "candidate";
  productIntent?: "hiring" | "teams" | "both" | null;
  /** Vacancy to open after the account exists. */
  next?: string;
}) {
  const [state, action, pending] = useActionState(type === "employer" ? employerSignup : candidateSignup, undefined);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [terms, setTerms] = useState(false);
  const [verificationCode, setVerificationCode] = useState("");
  const [clientFieldErrors, setClientFieldErrors] = useState<Record<string, string>>({});
  const [dismissedFields, setDismissedFields] = useState<string[]>([]);
  const [sentAt, setSentAt] = useState<number | undefined>();
  const incomingAt = state?.verification?.resendAvailableAt;
  if (incomingAt && incomingAt !== sentAt) {
    setSentAt(incomingAt);
    setVerificationCode("");
  }

  const biz = useBusinessFields(state?.abn);

  const normalizedEmail = email.trim().toLowerCase();
  const codeSent = Boolean(state?.verification?.resendAvailableAt && state.verification.email === normalizedEmail);
  const emailVerified = Boolean(state?.emailVerified && codeSent);
  const resendWait = useResendCountdown(codeSent ? state?.verification?.resendAvailableAt : undefined);

  const employer = type === "employer";
  const abnReady = !employer || biz.ready;
  const canCreate = emailVerified && abnReady;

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
    const form = event.currentTarget;
    const submitter = (event.nativeEvent as SubmitEvent).submitter;
    const submitted = submitter instanceof HTMLButtonElement ? submitter.value : "";
    const intent = submitted === "create" || submitted === "abn" || submitted === "confirm" ? submitted : "code";
    const data = new FormData(form, submitter instanceof HTMLElement ? submitter : undefined);

    let next: Record<string, string> = {};
    if (intent === "abn") {
      if (employer) {
        if (biz.organisation.trim().length < 2) next.organisation = "Enter your organisation name";
        const abnError = abnFormatError(biz.abn);
        if (abnError) next.abn = abnError;
      }
    } else if (intent === "code") {
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) next.email = "Enter a valid email address";
    } else if (intent === "confirm") {
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) next.email = "Enter a valid email address";
      const codeError = verificationCodeFormatError(normalizeVerificationCode(String(data.get("verificationCode") ?? "")));
      if (codeError) next.verificationCode = codeError;
    } else {
      const parsed = readSignupFields(data);
      next = parsed.success ? {} : toFieldErrors(parsed.error);
      if (employer && !biz.ready) {
        next.abnDecision = "Verify your ABN and confirm the matching organisation name first.";
      }
    }

    if (Object.keys(next).length > 0) {
      setClientFieldErrors(next);
      setDismissedFields([]);
      return;
    }
    setClientFieldErrors({});
    setDismissedFields([]);
    startTransition(() => {
      action(data);
    });
  }

  return (
    <form action={action} className="space-y-4" noValidate onSubmit={onSubmit}>
      <input type="hidden" name="accountType" value={type} />
      {next ? <input type="hidden" name="next" value={next} /> : null}
      {productIntent ? <input type="hidden" name="productIntent" value={productIntent} /> : null}
      {state?.error ? (
        <p role="alert" className="flex items-start gap-2 rounded-md bg-danger-bg px-3 py-2 text-sm text-danger-fg">
          <CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden /> {state.error}
        </p>
      ) : null}
      <Field label="Full name" htmlFor="name" error={fe.name} required>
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
      {employer ? <BusinessFields biz={biz} fe={fe} dismiss={dismiss} pending={pending} /> : null}
      <Field label={type === "employer" ? "Work email" : "Email"} htmlFor="email" error={fe.email} required>
        <Input
          id="email"
          name="email"
          type="email"
          autoComplete="email"
          value={email}
          onChange={(e) => {
            setEmail(e.target.value);
            dismiss("email");
          }}
          aria-invalid={!!fe.email}
        />
      </Field>
      {emailVerified ? (
        <p role="status" className="text-sm text-muted-foreground">
          Email verified. Choose a password to finish creating your account.
        </p>
      ) : codeSent ? (
        <>
          <p role="status" className="text-sm text-muted-foreground">
            We sent a 6-digit code to <span className="font-medium text-foreground">{state?.verification?.email}</span>. It expires in 10 minutes.
          </p>
          <Field label="Verification code" htmlFor="verificationCode" error={fe.verificationCode} required>
            <Input
              id="verificationCode"
              name="verificationCode"
              inputMode="numeric"
              autoComplete="one-time-code"
              autoCorrect="off"
              spellCheck={false}
              maxLength={6}
              value={verificationCode}
              aria-invalid={!!fe.verificationCode}
              onChange={(e) => {
                setVerificationCode(e.target.value);
                dismiss("verificationCode");
              }}
            />
          </Field>
          <VerifyCodeButton pending={pending} />
          <ResendCodeButton resendWait={resendWait} pending={pending} />
        </>
      ) : (
        <div className="space-y-2">
          <ReceiveCodeButton pending={pending} />
          <p className="text-center text-xs text-muted-foreground">Enter your email, then receive a 6-digit code. Nothing is emailed until you click this.</p>
        </div>
      )}
      {emailVerified ? (
        <>
          <Field label="Password" htmlFor="password" error={fe.password} hint="At least 10 characters." required>
            <PasswordInput
              id="password"
              name="password"
              autoComplete="new-password"
              value={password}
              aria-invalid={!!fe.password}
              onChange={(e) => {
                setPassword(e.target.value);
                dismiss("password");
                dismiss("confirmPassword");
              }}
            />
          </Field>
          <Field label="Confirm password" htmlFor="confirmPassword" error={fe.confirmPassword} required>
            <PasswordInput
              id="confirmPassword"
              name="confirmPassword"
              autoComplete="new-password"
              value={confirmPassword}
              aria-invalid={!!fe.confirmPassword}
              onChange={(e) => {
                setConfirmPassword(e.target.value);
                dismiss("confirmPassword");
              }}
            />
          </Field>
        </>
      ) : null}
      {emailVerified ? (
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
      ) : null}
      <SignupButtons
        emailVerified={emailVerified}
        accountLabel={employer ? "Create employer account" : "Create free profile"}
        pending={pending}
        canCreate={canCreate}
        needAbn={employer && !biz.ready}
      />
      {type === "candidate" ? <p className="text-center text-xs text-muted-foreground">Your profile stays private until you choose to make it discoverable.</p> : null}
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

function ReceiveCodeButton({ pending }: { pending: boolean }) {
  const status = useFormStatus();
  const busy = pending || status.pending;
  const intent = String(status.data?.get("intent") ?? "");
  return (
    <Button type="submit" name="intent" value="code" variant="secondary" className="w-full" disabled={busy}>
      {busy && intent === "code" ? "Sending code…" : "Receive verification code"}
    </Button>
  );
}

function VerifyCodeButton({ pending }: { pending: boolean }) {
  const status = useFormStatus();
  const busy = pending || status.pending;
  const intent = String(status.data?.get("intent") ?? "");
  return (
    <Button type="submit" name="intent" value="confirm" className="w-full" disabled={busy}>
      {busy && intent === "confirm" ? "Checking code…" : "Verify code"}
    </Button>
  );
}

function PasswordInput({ id, ...props }: React.InputHTMLAttributes<HTMLInputElement>) {
  const [visible, setVisible] = useState(false);
  return (
    <div className="relative">
      <Input id={id} {...props} type={visible ? "text" : "password"} className="pr-10" />
      <button
        type="button"
        className="absolute top-1/2 right-2 -translate-y-1/2 text-muted-foreground"
        aria-label={visible ? "Hide password" : "Show password"}
        onClick={() => setVisible((current) => !current)}
      >
        {visible ? <EyeOff className="size-4" aria-hidden /> : <Eye className="size-4" aria-hidden />}
      </button>
    </div>
  );
}

function ResendCodeButton({ resendWait, pending }: { resendWait: number; pending: boolean }) {
  const status = useFormStatus();
  const busy = pending || status.pending;
  const intent = String(status.data?.get("intent") ?? "");
  const waiting = resendWait > 0;
  return (
    <Button type="submit" name="intent" value="code" variant="secondary" className="w-full" disabled={busy || waiting}>
      {busy && intent === "code" ? "Sending code…" : waiting ? `Resend verification code in ${resendWait}s` : "Resend verification code"}
    </Button>
  );
}

function SignupButtons({
  emailVerified,
  accountLabel,
  pending,
  canCreate,
  needAbn,
}: {
  emailVerified: boolean;
  accountLabel: string;
  pending: boolean;
  canCreate: boolean;
  needAbn: boolean;
}) {
  const status = useFormStatus();
  const busy = pending || status.pending;
  const intent = String(status.data?.get("intent") ?? "");
  if (!emailVerified) return null;
  return (
    <div className="space-y-2">
      <Button type="submit" name="intent" value="create" className="w-full" disabled={busy || !canCreate}>
        {busy && intent === "create" ? "Creating account…" : accountLabel}
      </Button>
      {needAbn ? <p className="text-center text-xs text-muted-foreground">Verify your ABN and confirm the matching name before creating your account.</p> : null}
    </div>
  );
}
