export const SESSION_COOKIE = "mf_session";
export const UNLOCK_COOKIE = "mf_unlock";
/** The in-flight Google/Apple handshake (state, nonce, PKCE verifier). */
export const OAUTH_STATE_COOKIE = "mf_oauth";
/** A verified Google/Apple profile waiting for the person to finish signing up. */
export const OAUTH_SIGNUP_COOKIE = "mf_oauth_signup";
/** Signed site and return path for a Supabase Google round trip. */
export const SUPABASE_OAUTH_COOKIE = "mf_supabase_oauth";
/** Preview only. Marks this browser as a practice-account session so demo data stays in use. */
export const PREVIEW_DEMO_COOKIE = "mb_preview_demo";
/** Hashed signup verification code. The code itself is never stored. */
export const SIGNUP_CODE_COOKIE = "mb_signup_code";
/** Proof that this browser confirmed the signup code. The code itself is not stored. */
export const SIGNUP_VERIFIED_COOKIE = "mb_signup_verified";
