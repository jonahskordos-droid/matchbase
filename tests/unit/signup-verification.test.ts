import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const cookieJar = vi.hoisted(() => new Map<string, string>());
import { readSignupFields, toFieldErrors } from "@/lib/signup-validation";
import { setAbrClientForTests } from "@/server/abr/client";
import { candidateSignup, employerSignup as signup } from "@/server/actions/auth";
import { verifyPassword } from "@/server/auth/password";
import { __lastSignupCodeForTests, __resetSignupCodesForTests, consumeSignupCode, formatSignupCode, issueSignupCode, signupCodeResendWait } from "@/server/auth/signup-code";
import { db } from "@/server/demo/store";

vi.mock("next/headers", () => ({
  headers: async () => ({ get: () => null }),
  cookies: async () => ({
    set: (name: string, value: string) => {
      cookieJar.set(name, value);
    },
    get: (name: string) => (cookieJar.has(name) ? { value: cookieJar.get(name) } : undefined),
    delete: (name: string) => {
      cookieJar.delete(name);
    },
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

function signupForm(overrides: Record<string, string> = {}) {
  const form = new FormData();
  const fields = {
    accountType: "employer",
    name: "Test User",
    email: "new.person@example.com",
    password: "correct-horse",
    confirmPassword: "correct-horse",
    organisation: "Test Org",
    abn: "53 000 000 851",
    abnDecision: "confirm",
    abnName: "TEST ORG PTY LTD",
    terms: "on",
    industry: "retail",
    ...overrides,
  };
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  return form;
}

describe("signup field validation", () => {
  it("rejects a confirm password that does not match", () => {
    const parsed = readSignupFields(signupForm({ confirmPassword: "different-password" }));
    expect(parsed.success).toBe(false);
    if (!parsed.success) expect(toFieldErrors(parsed.error).confirmPassword).toBe("Passwords do not match");
  });

  it("asks for a confirmation when it is empty", () => {
    const parsed = readSignupFields(signupForm({ confirmPassword: "" }));
    expect(parsed.success).toBe(false);
    if (!parsed.success) expect(toFieldErrors(parsed.error).confirmPassword).toBe("Confirm your password");
  });

  it("accepts matching passwords without treating the confirmation as a stored field", () => {
    const parsed = readSignupFields(signupForm());
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.password).toBe("correct-horse");
      expect(parsed.data.confirmPassword).toBe("correct-horse");
    }
  });
});

describe("signup verification codes", () => {
  beforeEach(() => {
    __resetSignupCodesForTests();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-13T00:00:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("formats a crypto-range integer as 6 digits", () => {
    expect(formatSignupCode(7)).toBe("000007");
    expect(formatSignupCode(0)).toBe("000000");
    expect(formatSignupCode(999999)).toBe("999999");
  });

  it("accepts the issued code once for that email only", () => {
    const code = issueSignupCode("person@example.com");
    expect(code).toMatch(/^\d{6}$/);
    expect(consumeSignupCode("other@example.com", code)).toBe("missing");
    expect(consumeSignupCode("person@example.com", code)).toBe("ok");
    expect(consumeSignupCode("person@example.com", code)).toBe("missing");
  });

  it("rejects a wrong code and locks after repeated attempts", () => {
    const code = issueSignupCode("person@example.com");
    const wrong = code === "000000" ? "111111" : "000000";
    expect(consumeSignupCode("person@example.com", wrong)).toBe("mismatch");
    expect(consumeSignupCode("person@example.com", wrong)).toBe("mismatch");
    expect(consumeSignupCode("person@example.com", wrong)).toBe("mismatch");
    expect(consumeSignupCode("person@example.com", wrong)).toBe("mismatch");
    expect(consumeSignupCode("person@example.com", wrong)).toBe("locked");
    expect(consumeSignupCode("person@example.com", code)).toBe("missing");
  });

  it("expires the code", () => {
    const code = issueSignupCode("person@example.com");
    vi.setSystemTime(new Date("2026-10-13T00:10:01Z"));
    expect(consumeSignupCode("person@example.com", code)).toBe("expired");
    expect(consumeSignupCode("person@example.com", code)).toBe("missing");
  });

  it("waits before a replacement code, then invalidates the previous one", () => {
    const first = issueSignupCode("person@example.com");
    expect(signupCodeResendWait("person@example.com")).toBe(60_000);
    vi.setSystemTime(new Date("2026-10-13T00:01:01Z"));
    expect(signupCodeResendWait("person@example.com")).toBe(0);
    const second = issueSignupCode("person@example.com");
    expect(consumeSignupCode("person@example.com", first)).toBe("mismatch");
    expect(consumeSignupCode("person@example.com", second)).toBe("ok");
  });

  it("does not log the code", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const debug = vi.spyOn(console, "debug").mockImplementation(() => {});
    const code = issueSignupCode("quiet@example.com");
    expect(code).toMatch(/^\d{6}$/);
    for (const spy of [log, info, debug]) {
      expect(spy.mock.calls.flat().join(" ")).not.toContain(code);
      spy.mockRestore();
    }
  });
});

describe("signup action", () => {
  const email = "signup-action-test@example.com";

  beforeAll(() =>
    setAbrClientForTests({
      async lookup(abn) {
        if (abn === "53000000851") {
          return {
            result: "active",
            record: {
              abn,
              legalName: "TEST ORG PTY LTD",
              entityType: "Australian Private Company",
              abnStatus: "Active",
              businessNames: [],
            },
          };
        }
        return { result: "not_found", abn };
      },
    }),
  );
  afterAll(() => setAbrClientForTests(null));

  function form(overrides: Record<string, string> = {}) {
    return signupForm({ email, ...overrides });
  }

  it("rejects a mismatched confirm password before creating an account", async () => {
    const before = db().users.length;
    const result = await signup(undefined, form({ confirmPassword: "different-password", intent: "create" }));
    expect(result?.fieldErrors?.confirmPassword).toBe("Passwords do not match");
    expect(result?.verification).toBeUndefined();
    expect(db().users.length).toBe(before);
  });

  it("rejects a wrong code and creates an account only for the matching code", async () => {
    const issued = await signup(undefined, form({ intent: "code" }));
    const code = __lastSignupCodeForTests(email) ?? "";
    expect(code).toMatch(/^\d{6}$/);
    expect(issued?.verification).toMatchObject({ email });
    expect(issued?.verification).not.toHaveProperty("demoCode");
    expect(JSON.stringify(issued)).not.toContain(code);
    expect(db().users.some((u) => u.email === email)).toBe(false);

    const wrong = await signup(issued, form({ intent: "confirm", verificationCode: code === "000000" ? "111111" : "000000" }));
    expect(wrong?.fieldErrors?.verificationCode).toBe("That code doesn't match.");
    expect(wrong?.emailVerified).not.toBe(true);
    expect(db().users.some((u) => u.email === email)).toBe(false);

    const confirmed = await signup(wrong, form({ intent: "confirm", verificationCode: code }));
    expect(confirmed?.emailVerified).toBe(true);
    await expect(signup(confirmed, form({ intent: "create" }))).rejects.toThrow("/app/hiring?welcome=1");

    const user = db().users.find((u) => u.email === email);
    const credential = db().credentials.find((c) => c.userId === user?.id);
    expect(user?.name).toBe("Test User");
    expect(user).not.toHaveProperty("confirmPassword");
    expect(credential?.passwordHash.startsWith("scrypt$")).toBe(true);
    expect(credential?.passwordHash).not.toContain("correct-horse");
    expect(verifyPassword("correct-horse", credential?.passwordHash ?? "")).toBe(true);

    db().users.splice(db().users.indexOf(user!), 1);
    const replay = await signup(undefined, form({ intent: "create" }));
    expect(replay?.error).toBe("Verify your email before creating your account.");
    expect(db().users.some((u) => u.email === email)).toBe(false);
  });

  it("signs people up on the job seeker site as job seekers, whatever account type the form sends", async () => {
    const seeker = "seeker-site-signup@example.com";
    const issued = await candidateSignup(undefined, signupForm({ email: seeker, intent: "code" }));
    const code = __lastSignupCodeForTests(seeker) ?? "";
    expect(JSON.stringify(issued)).not.toContain(code);
    const confirmed = await candidateSignup(issued, signupForm({ email: seeker, intent: "confirm", verificationCode: code }));
    expect(confirmed?.emailVerified).toBe(true);
    await expect(candidateSignup(confirmed, signupForm({ email: seeker, intent: "create" }))).rejects.toThrow("redirect:/candidate");

    const user = db().users.find((u) => u.email === seeker)!;
    expect(db().candidates.some((c) => c.userId === user.id)).toBe(true);
    expect(db().members.some((m) => m.userId === user.id)).toBe(false);
  });

  it("refuses another code until the countdown ends, and still accepts the first code from the cookie", async () => {
    const resent = "resend-cookie@example.com";
    const issued = await signup(undefined, form({ email: resent, intent: "code" }));
    const code = __lastSignupCodeForTests(resent) ?? "";
    const again = await signup(issued, form({ email: resent, intent: "code" }));
    expect(again?.error).toMatch(/Wait \d+ seconds/);
    expect(__lastSignupCodeForTests(resent)).toBe(code);
    __resetSignupCodesForTests();
    const confirmed = await signup(issued, form({ email: resent, intent: "confirm", verificationCode: code }));
    expect(confirmed?.emailVerified).toBe(true);
    await expect(signup(confirmed, form({ email: resent, intent: "create" }))).rejects.toThrow("/app/hiring?welcome=1");
    const user = db().users.find((u) => u.email === resent);
    if (user) db().users.splice(db().users.indexOf(user), 1);
  });
});
