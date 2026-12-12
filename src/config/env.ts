import "server-only";
import { z } from "zod";
import { supabaseProjectUrl } from "@/server/supabase/project-url";

/**
 * Server environment, validated once at import time. Optional integrations
 * (Stripe, AI, email) fall back to clearly labelled demo adapters when their
 * credentials are absent. APP_DATA_MODE=supabase never falls back to demo:
 * missing Supabase credentials fail boot with the exact variable names.
 */
const optionalString = z
  .string()
  .trim()
  .transform((v) => (v.length === 0 ? undefined : v))
  .optional();

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  APP_DATA_MODE: z.enum(["demo", "supabase"]).default("demo"),
  SESSION_SECRET: optionalString,
  DEMO_DATA_DIR: optionalString,

  NEXT_PUBLIC_SUPABASE_URL: optionalString,
  NEXT_PUBLIC_SUPABASE_ANON_KEY: optionalString,
  SUPABASE_SERVICE_ROLE_KEY: optionalString,

  STRIPE_SECRET_KEY: optionalString,
  STRIPE_WEBHOOK_SECRET: optionalString,
  STRIPE_PRICE_GROWTH: optionalString,
  STRIPE_PRICE_BUSINESS: optionalString,
  STRIPE_PRICE_PREMIUM_MONTHLY: optionalString,
  STRIPE_PRICE_PREMIUM_ANNUAL: optionalString,

  AI_PROVIDER: z.enum(["none", "anthropic", "openai"]).default("none"),
  AI_API_KEY: optionalString,

  EMAIL_PROVIDER: z.enum(["none", "resend", "postmark"]).default("none"),
  EMAIL_API_KEY: optionalString,
  /** From address for account mail. Defaults to the Matchbase company mailbox. */
  EMAIL_FROM: optionalString,

  ABR_GUID: optionalString,

  /** Bearer/secret for POST /api/internal/offboarding/run. Falls back to CRON_SECRET. */
  OFFBOARDING_JOB_SECRET: optionalString,
  CRON_SECRET: optionalString,

  GOOGLE_CLIENT_ID: optionalString,
  GOOGLE_CLIENT_SECRET: optionalString,
  APPLE_CLIENT_ID: optionalString,
  APPLE_TEAM_ID: optionalString,
  APPLE_KEY_ID: optionalString,
  APPLE_PRIVATE_KEY: optionalString,

  /**
   * Sensitive-data vault KEK boundary. Default `none` fails encrypt/decrypt
   * clearly — never invent production keys. `env` is for local/test only;
   * `aws_kms` is a stub until real credentials exist (bucket B).
   */
  VAULT_KEK_PROVIDER: z.enum(["none", "env", "aws_kms"]).default("none"),
  VAULT_KEK_BASE64: optionalString,
  VAULT_KEK_SECRET: optionalString,
  VAULT_KEK_VERSION: optionalString,
  VAULT_AWS_KMS_KEY_ID: optionalString,
  /** Must be "enabled" AND capture-gate constant true before live UI capture. */
  VAULT_LIVE_CAPTURE: optionalString,

  /**
   * Identity checks. `none` never passes. `persona` runs only when the API key,
   * inquiry template, and webhook secret are all set. Document capture stays on
   * the provider's hosted flow.
   */
  /**
   * Server-only bootstrap for the Matchbase Admin Portal account.
   * Both must be set together, in a gitignored env file. The password is hashed
   * before it is stored and is never sent to the browser.
   */
  PORTAL_ADMIN_EMAIL: optionalString,
  PORTAL_ADMIN_PASSWORD: optionalString,

  IDENTITY_PROVIDER: z.enum(["none", "persona"]).default("none"),
  PERSONA_API_KEY: optionalString,
  PERSONA_TEMPLATE_ID: optionalString,
  PERSONA_WEBHOOK_SECRET: optionalString,
});

const parsed = schema.safeParse(process.env);

if (!parsed.success) {
  const issues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
  throw new Error(`Invalid environment configuration: ${issues}`);
}

const raw = parsed.data;

if (raw.APP_DATA_MODE === "supabase") {
  const required = [
    "NEXT_PUBLIC_SUPABASE_URL",
    "NEXT_PUBLIC_SUPABASE_ANON_KEY",
    "SUPABASE_SERVICE_ROLE_KEY",
  ] as const;
  const missing = required.filter((key) => !raw[key]);
  if (missing.length > 0) {
    throw new Error(
      `APP_DATA_MODE=supabase requires: ${missing.join(", ")}. Set these environment variables, or use APP_DATA_MODE=demo.`,
    );
  }
}

// `next build` imports route modules to collect page data; the secret is only required once the server runs.
if (raw.NODE_ENV === "production" && !raw.SESSION_SECRET && process.env.NEXT_PHASE !== "phase-production-build") {
  throw new Error("SESSION_SECRET must be set in production.");
}

export const env = {
  ...raw,
  NEXT_PUBLIC_SUPABASE_URL: raw.NEXT_PUBLIC_SUPABASE_URL ? supabaseProjectUrl(raw.NEXT_PUBLIC_SUPABASE_URL) : undefined,
  SESSION_SECRET: raw.SESSION_SECRET ?? "matchbase-local-dev-session-secret-change-me",
};

export const integrations = {
  supabase: Boolean(raw.NEXT_PUBLIC_SUPABASE_URL && raw.NEXT_PUBLIC_SUPABASE_ANON_KEY),
  stripe: Boolean(raw.STRIPE_SECRET_KEY && raw.STRIPE_WEBHOOK_SECRET),
  ai: raw.AI_PROVIDER !== "none" && Boolean(raw.AI_API_KEY),
  email: raw.EMAIL_PROVIDER !== "none" && Boolean(raw.EMAIL_API_KEY),
  abr: Boolean(raw.ABR_GUID),
  google: Boolean(raw.GOOGLE_CLIENT_ID && raw.GOOGLE_CLIENT_SECRET),
  apple: Boolean(raw.APPLE_CLIENT_ID && raw.APPLE_TEAM_ID && raw.APPLE_KEY_ID && raw.APPLE_PRIVATE_KEY),
  identity: raw.IDENTITY_PROVIDER === "persona" && Boolean(raw.PERSONA_API_KEY && raw.PERSONA_TEMPLATE_ID && raw.PERSONA_WEBHOOK_SECRET),
} as const;
