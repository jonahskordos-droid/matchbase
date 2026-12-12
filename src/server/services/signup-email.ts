import "server-only";
import { brand } from "@/config/brand";
import { env, integrations } from "@/config/env";

/** Company mailbox verification mail is sent from. */
export const SIGNUP_FROM_ADDRESS = "admin@matchbase.com.au";

const USER_ERROR = "We couldn't send the verification email. Please try again in a moment.";

export function signupEmailFrom(): string {
  const configured = env.EMAIL_FROM?.trim();
  if (!configured) return `${brand.name} <${SIGNUP_FROM_ADDRESS}>`;
  return configured.includes("<") ? configured : `${brand.name} <${configured}>`;
}

/** True when a real provider can send, or when tests are exercising the flow. */
export function signupVerificationEmailReady(): { ok: true } | { ok: false; error: string } {
  if (process.env.NODE_ENV === "test") return { ok: true };
  if (integrations.email && (env.EMAIL_PROVIDER === "resend" || env.EMAIL_PROVIDER === "postmark")) return { ok: true };
  console.error("Signup verification email is not configured. Set EMAIL_PROVIDER to resend or postmark and set EMAIL_API_KEY.");
  return { ok: false, error: "Verification email isn't connected on this site yet, so the code was not sent." };
}

function signupVerificationText(code: string): string {
  return [
    `You're creating a ${brand.name} account.`,
    "",
    `Your verification code is ${code}`,
    "",
    "This code expires in 10 minutes.",
    "Don't share this code with anyone. Matchbase will never ask you for it.",
    "",
    "If you didn't try to create an account, you can ignore this email.",
  ].join("\n");
}

function signupVerificationHtml(code: string): string {
  const digits = code
    .split("")
    .map(
      (digit) =>
        `<td style="width:44px;height:52px;border:1px solid #d7dee7;border-radius:10px;background:#f7f9fb;text-align:center;font-size:28px;font-weight:700;letter-spacing:0;color:#102033;">${digit}</td>`,
    )
    .join('<td style="width:8px;"></td>');
  return `<!doctype html>
<html>
  <body style="margin:0;padding:0;background:#f4f6f8;font-family:Arial,Helvetica,sans-serif;color:#102033;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f6f8;padding:32px 16px;">
      <tr>
        <td align="center">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:#ffffff;border:1px solid #e6ebf0;border-radius:16px;padding:32px 28px;">
            <tr>
              <td>
                <p style="margin:0 0 24px;font-size:22px;font-weight:700;letter-spacing:-0.03em;">
                  <span style="color:#102033;">match</span><span style="color:#0B57DE;">base</span>
                </p>
                <h1 style="margin:0 0 12px;font-size:20px;line-height:1.3;">Verify your Matchbase account</h1>
                <p style="margin:0 0 24px;font-size:15px;line-height:1.5;color:#3d4b5c;">You're creating a Matchbase account. Enter this code on the verification screen to finish signing up.</p>
                <table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 24px;">
                  <tr>${digits}</tr>
                </table>
                <p style="margin:0 0 8px;font-size:14px;line-height:1.5;color:#3d4b5c;">This code expires in 10 minutes.</p>
                <p style="margin:0;font-size:14px;line-height:1.5;color:#3d4b5c;">Don't share this code with anyone. Matchbase will never ask you for it.</p>
              </td>
            </tr>
          </table>
          <p style="max-width:480px;margin:16px 0 0;font-size:12px;line-height:1.5;color:#6b7785;">If you didn't try to create a Matchbase account, you can ignore this email.</p>
        </td>
      </tr>
    </table>
  </body>
</html>`;
}

/**
 * Sends the signup code. The code is not logged and is not returned to the browser.
 * Tests skip the network call.
 */
export async function sendSignupVerificationEmail(to: string, code: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const ready = signupVerificationEmailReady();
  if (!ready.ok) return ready;
  if (process.env.NODE_ENV === "test") return { ok: true };

  const from = signupEmailFrom();
  const subject = "Verify your Matchbase account";
  const html = signupVerificationHtml(code);
  const text = signupVerificationText(code);

  try {
    if (env.EMAIL_PROVIDER === "resend") {
      const response = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.EMAIL_API_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ from, to: [to], subject, html, text }),
        signal: AbortSignal.timeout(12_000),
      });
      if (!response.ok) {
        const detail = (await response.text()).replaceAll(code, "******").slice(0, 300);
        console.error(`Signup verification email was rejected (${response.status}). ${detail}`);
        return { ok: false, error: USER_ERROR };
      }
      return { ok: true };
    }

    if (env.EMAIL_PROVIDER === "postmark") {
      const response = await fetch("https://api.postmarkapp.com/email", {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "X-Postmark-Server-Token": env.EMAIL_API_KEY ?? "",
        },
        body: JSON.stringify({
          From: from,
          To: to,
          Subject: subject,
          HtmlBody: html,
          TextBody: text,
          MessageStream: "outbound",
        }),
        signal: AbortSignal.timeout(12_000),
      });
      if (!response.ok) {
        const detail = (await response.text()).replaceAll(code, "******").slice(0, 300);
        console.error(`Signup verification email was rejected (${response.status}). ${detail}`);
        return { ok: false, error: USER_ERROR };
      }
      return { ok: true };
    }
  } catch {
    return { ok: false, error: USER_ERROR };
  }

  return { ok: false, error: USER_ERROR };
}
