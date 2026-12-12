import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { decideVerification } from "@/lib/abn/decide";
import { abnHeldByVerifiedOrganisation, canActAsVerifiedOrganisation, canPublishPublicly } from "@/lib/abn/legitimacy";
import { reviewOutcome } from "@/lib/abn/review";
import { screenJobContent } from "@/lib/jobs/risk-screen";
import type { AbnLookup, AbrRecord } from "@/lib/abn/types";
import type { Organisation } from "@/lib/domain/types";
import { employerSignup as signup, type FormState } from "@/server/actions/auth";
import { setAbrClientForTests, type AbrClient } from "@/server/abr/client";
import { __lastSignupCodeForTests, __resetSignupCodesForTests } from "@/server/auth/signup-code";
import { db } from "@/server/demo/store";

vi.mock("next/headers", () => ({
  headers: async () => ({ get: () => null }),
  cookies: async () => ({ set: () => {}, get: () => undefined, delete: () => {} }),
}));

vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`redirect:${url}`);
  },
  notFound: () => {
    throw new Error("notFound");
  },
}));

const ABN = "51000000761";
const NOW = new Date("2026-10-26T00:00:00Z");
const record: AbrRecord = {
  abn: ABN,
  legalName: "APPLE PTY LTD",
  entityType: "Australian Private Company",
  abnStatus: "Active",
  businessNames: [],
};
const lookup: AbnLookup = { result: "active", record };

function fakeClient(): AbrClient {
  return {
    async lookup(abn) {
      return abn === ABN ? lookup : { result: "not_found", abn };
    },
  };
}

describe("employer trust — fake claim cannot lock a company (Scenarios A–C)", () => {
  const client = fakeClient();
  let n = 0;

  beforeEach(() => {
    __resetSignupCodesForTests();
    setAbrClientForTests(client);
  });
  afterAll(() => setAbrClientForTests(null));

  function form(fields: Record<string, string>) {
    const f = new FormData();
    const all = {
      accountType: "employer",
      name: "Test Owner",
      password: "correct-horse",
      confirmPassword: "correct-horse",
      terms: "on",
      industry: "retail",
      organisation: "Apple",
      abn: ABN,
      ...fields,
    };
    for (const [k, v] of Object.entries(all)) f.set(k, v);
    return f;
  }

  async function create(emailPrefix: string) {
    const email = `${emailPrefix}-${++n}@gmail.com`;
    const issued = await signup(undefined, form({ email, intent: "code" }));
    const code = __lastSignupCodeForTests(email) ?? "";
    const confirmed = await signup(issued, form({ email, intent: "confirm", verificationCode: code }));
    const result = await signup(
      confirmed,
      form({
        email,
        intent: "create",
        abnDecision: "confirm",
        abnName: "APPLE PTY LTD",
      }),
    ).catch((e: Error) => e);
    const user = db().users.find((u) => u.email === email);
    const member = user && db().members.find((m) => m.userId === user.id);
    const org = member && db().organisations.find((o) => o.id === member.orgId);
    return { result, org, user };
  }

  it("Scenario A: fake Gmail signup gets a workspace + pending claim, no exclusive ABN, cannot publish", async () => {
    const fake = await create("fake-apple");
    expect(String(fake.result)).toContain("/app/hiring?welcome=1");
    expect(fake.org?.abn).toBeUndefined();
    expect(fake.org?.verification?.status).toBe("abn_validated");
    expect(fake.org?.verification?.checkedAbn).toBe(ABN);
    expect(canPublishPublicly(fake.org!)).toBe(false);
    expect(canActAsVerifiedOrganisation(fake.org!)).toBe(false);
    expect(db().organisationClaims?.some((c) => c.workspaceOrgId === fake.org?.id && c.status === "pending")).toBe(true);
  });

  it("Scenario B: legitimate representative after a fake claim follows the same path with no extra burden", async () => {
    const fake = await create("fake-first");
    const real = await create("real-apple");
    expect(real.org?.verification?.status).toBe("abn_validated");
    expect(real.org?.abn).toBeUndefined();
    expect(canPublishPublicly(real.org!)).toBe(false);
    // Fake claim did not reserve the ABN.
    expect(abnHeldByVerifiedOrganisation(db().organisations, ABN)).toBe(false);
    expect(db().organisationClaims?.filter((c) => c.checkedAbn === ABN && c.status === "pending").length).toBeGreaterThanOrEqual(2);
    // Same verification bar for both — no extra steps forced by the fake claim.
    expect(fake.org?.verification?.status).toBe(real.org?.verification?.status);
  });

  it("Scenario C: after verification, a new claimant cannot take over or duplicate the verified org", () => {
    const verified: Organisation = {
      id: "org_apple_verified",
      name: "Apple",
      slug: "apple",
      industry: "Tech",
      headquarters: "Sydney",
      planId: "free",
      createdAt: NOW.toISOString(),
      isDemo: false,
      settings: {
        defaultCurrency: "AUD",
        timezone: "Australia/Sydney",
        clarificationAutopilot: true,
        clarificationResponseDays: 4,
        clarificationMaxReminders: 2,
        pipelineStages: [],
      },
      abn: ABN,
      verification: { status: "business_verified", source: "manual", checkedAt: NOW.toISOString(), checkedAbn: ABN },
    };
    expect(abnHeldByVerifiedOrganisation([verified], ABN)).toBe(true);
    const late = decideVerification({
      lookup,
      typed: { organisation: "Apple" },
      decision: "confirm",
      chosenName: "APPLE PTY LTD",
      abnHeldByVerifiedOrg: true,
      now: NOW,
    });
    expect(late).toMatchObject({
      ok: true,
      createClaim: true,
      verification: { status: "pending_review" },
    });
    if (late.ok) expect(late.abn).toBeUndefined();
    expect(canPublishPublicly({ verification: late.ok ? late.verification : undefined })).toBe(false);

    const takeover = reviewOutcome(
      {
        verification: { status: "pending_review", source: "abr", checkedAt: NOW.toISOString(), checkedAbn: ABN },
      },
      { decision: "verify", note: "Trying to steal Apple with a fake ASIC story." },
      { reviewerId: "usr_admin", now: NOW, checkedAbnHeldByVerifiedOrg: true },
    );
    expect(takeover).toMatchObject({ ok: false, error: expect.stringMatching(/verified organisation/) });
  });
});

describe("job risk screening", () => {
  it("blocks fee / crypto / money-mule patterns and allows ordinary ads", () => {
    expect(screenJobContent({ title: "Retail Assistant", description: "Serve customers in store." }).outcome).toBe("allow");
    expect(screenJobContent({ title: "Remote", description: "Send bitcoin deposit to start training." }).outcome).toBe("block");
    expect(screenJobContent({ title: "Clerk", description: "Receive and transfer money for clients daily." }).outcome).toBe("block");
    expect(screenJobContent({ title: "Role", description: "Apply via bit.ly/job123" }).outcome).toBe("hold");
  });
});

describe("ABN confirmation never auto-approves authority", () => {
  it("provider-unavailable and format-only paths never grant business_verified", () => {
    const unavailable = decideVerification({
      lookup: { result: "unavailable", abn: ABN, reason: "not_configured" },
      typed: { organisation: "Apple" },
      decision: "review",
      abnHeldByVerifiedOrg: false,
      now: NOW,
    });
    expect(unavailable).toMatchObject({ ok: true, verification: { status: "pending_review" } });
    if (unavailable.ok) expect(unavailable.verification.status).not.toBe("business_verified");
  });
});
