import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { decideVerification, toCheckView, type AbnDecision } from "@/lib/abn/decide";
import { abnChecksumValid, abnFormatError, formatAbn, normaliseAbn } from "@/lib/abn/format";
import { canPublishPublicly, VERIFICATION_LABELS } from "@/lib/abn/legitimacy";
import { compareNames, matchNames, normaliseName } from "@/lib/abn/name-match";
import type { AbnLookup, AbrRecord } from "@/lib/abn/types";
import type { VerificationStatus } from "@/lib/domain/types";
import { readSignupFields, toFieldErrors } from "@/lib/signup-validation";
import { employerSignup as signup, type FormState } from "@/server/actions/auth";
import { createAbrClient, lookupAbn, parseAbrResponse, setAbrClientForTests, type AbrClient } from "@/server/abr/client";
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

// Fictional, checksum-valid ABNs.
const ABN = {
  officeworks: "51000000761",
  cafe: "62000000530",
  soleTrader: "73000000250",
  cancelled: "73000000282",
  missing: "84000000051",
  outage: "84000000083",
  shared: "53000000770",
};

const record = (abn: string, legalName: string, extra: Partial<AbrRecord> = {}): AbrRecord => ({
  abn,
  legalName,
  entityType: "Australian Private Company",
  abnStatus: "Active",
  businessNames: [],
  ...extra,
});

const REGISTRY: Record<string, AbnLookup> = {
  [ABN.officeworks]: { result: "active", record: record(ABN.officeworks, "OFFICEWORKS LTD", { entityType: "Australian Public Company" }) },
  [ABN.cafe]: { result: "active", record: record(ABN.cafe, "J & K HOLDINGS PTY LTD", { businessNames: ["BEAN STREET CAFE", "BEAN STREET CATERING"] }) },
  [ABN.soleTrader]: { result: "active", record: record(ABN.soleTrader, "CITIZEN, JANE", { entityType: "Individual/Sole Trader" }) },
  [ABN.cancelled]: { result: "inactive", record: record(ABN.cancelled, "OLD SHOP PTY LTD", { abnStatus: "Cancelled" }) },
  [ABN.missing]: { result: "not_found", abn: ABN.missing },
  [ABN.outage]: { result: "unavailable", abn: ABN.outage, reason: "timeout" },
  [ABN.shared]: { result: "active", record: record(ABN.shared, "HARBOUR GROUP PTY LTD") },
};

function fakeClient() {
  const calls: string[] = [];
  const client: AbrClient = {
    async lookup(abn) {
      calls.push(abn);
      return REGISTRY[abn] ?? { result: "not_found", abn };
    },
  };
  return { client, calls };
}

const NOW = new Date("2026-10-14T00:00:00Z");

function decide(abn: string, organisation: string, decision?: AbnDecision, chosenName?: string, extra: { tradingName?: string; held?: boolean } = {}) {
  return decideVerification({ lookup: REGISTRY[abn], typed: { organisation, tradingName: extra.tradingName }, decision, chosenName, abnHeldByVerifiedOrg: extra.held ?? false, now: NOW });
}

describe("ABN format", () => {
  it("validates the ABR checksum and formats for display", () => {
    expect(abnChecksumValid("51824753556")).toBe(true);
    expect(abnChecksumValid("51824753557")).toBe(false);
    expect(normaliseAbn("51 824-753 556")).toBe("51824753556");
    expect(formatAbn("51824753556")).toBe("51 824 753 556");
    expect(abnFormatError("")).toBe("Enter your 11-digit ABN");
    expect(abnFormatError("1234")).toMatch(/11 digits/);
    expect(abnFormatError("51 824 753 557")).toMatch(/isn't a valid ABN/);
  });

  it("never sends an invalid ABN to the registry", async () => {
    const { client, calls } = fakeClient();
    const result = await lookupAbn("51 824 753 557", client);
    expect(result).toEqual({ result: "format_invalid", abn: "51824753557" });
    expect(calls).toEqual([]);
    expect(decideVerification({ lookup: result, typed: { organisation: "Anything" }, decision: "confirm", abnHeldByVerifiedOrg: false, now: NOW })).toMatchObject({ ok: false, field: "abn" });
  });
});

describe("name matching", () => {
  it("Officeworks matches OFFICEWORKS LTD", () => {
    expect(compareNames("Officeworks", "OFFICEWORKS LTD")).toBe("likely");
    expect(matchNames({ organisation: "Officeworks" }, (REGISTRY[ABN.officeworks] as { record: AbrRecord }).record)).toEqual({
      kind: "likely",
      matched: "OFFICEWORKS LTD",
    });
  });

  it("ignores case, spacing, harmless punctuation and Pty Ltd / Limited", () => {
    expect(normaliseName("  Smith & Co.  Pty. Ltd. ")).toBe("smith and co");
    expect(compareNames("smith & co", "SMITH AND CO PTY LIMITED")).toBe("likely");
    expect(compareNames("O'Brien's Plumbing", "OBRIENS PLUMBING PTY LTD")).toBe("likely");
    expect(compareNames("Office Works", "OFFICEWORKS LIMITED")).toBe("likely");
    expect(compareNames("Bean Street Café", "BEAN STREET CAFE")).toBe("likely");
  });

  it("labels near misses (≥80% similar) as possible, never likely", () => {
    expect(compareNames("Officework", "OFFICEWORKS LTD")).toBe("possible");
    // Typos still clear enough to show: Pepzi/Pepsi, Mas/Max.
    expect(compareNames("Coke zero and Pepzi Mas", "Coke zero and Pepsi Max")).toBe("possible");
  });

  it("rejects names under 80% similarity so unrelated or weakly related names never appear", () => {
    expect(compareNames("Bob's Bakery", "OFFICEWORKS LTD")).toBe("none");
    expect(compareNames("Ltd", "OFFICEWORKS LTD")).toBe("none");
    expect(compareNames("I love sprite", "Coke zero and Pepsi Max")).toBe("none");
    // Extra words drop similarity below the threshold.
    expect(compareNames("Harbour Group Services", "HARBOUR GROUP PTY LTD")).toBe("none");
    // "Kpop" vs "Korea" is only ~75% — must use the registered business name or type Korea.
    expect(compareNames("Down Under Kpop", "DOWN UNDER KOREA PTY LTD")).toBe("none");
    expect(compareNames("Down Under Korea", "DOWN UNDER KOREA PTY LTD")).toBe("likely");
    expect(compareNames("Down Under Kpop", "DOWN UNDER KPOP")).toBe("likely");
  });
});

describe("deciding the starting legitimacy", () => {
  it("confirming a likely match gives abn_validated without exclusive ABN ownership", () => {
    const outcome = decide(ABN.officeworks, "Officeworks", "confirm", "OFFICEWORKS LTD");
    expect(outcome).toMatchObject({ ok: true, legalName: "OFFICEWORKS LTD", createClaim: true });
    if (outcome.ok) {
      expect(outcome.abn).toBeUndefined();
      expect(outcome.verification).toMatchObject({
        status: "abn_validated",
        source: "abr",
        confirmedName: "OFFICEWORKS LTD",
        matchKind: "likely",
        checkedAbn: ABN.officeworks,
      });
    }
  });

  it("a registered business name different from the legal entity can be confirmed", () => {
    const view = toCheckView(REGISTRY[ABN.cafe], { organisation: "Bean Street Café" });
    expect(view.match).toEqual({ kind: "likely", matched: "BEAN STREET CAFE" });
    const outcome = decide(ABN.cafe, "Bean Street Café", "confirm", "BEAN STREET CAFE");
    expect(outcome).toMatchObject({ ok: true, legalName: "J & K HOLDINGS PTY LTD", verification: { status: "abn_validated", confirmedName: "BEAN STREET CAFE" } });
  });

  it("matches a trading name when the organisation name is the legal entity", () => {
    expect(matchNames({ organisation: "Something Else", tradingName: "Bean Street Catering" }, (REGISTRY[ABN.cafe] as { record: AbrRecord }).record)).toEqual({ kind: "likely", matched: "BEAN STREET CATERING" });
  });

  it("a sole trader can confirm their own name", () => {
    expect(compareNames("Jane Citizen", "CITIZEN, JANE")).toBe("likely");
    expect(decide(ABN.soleTrader, "Jane Citizen", "confirm", "CITIZEN, JANE")).toMatchObject({ ok: true, verification: { status: "abn_validated" } });
  });

  it("an active ABN with an unrelated name isn't accepted; review is the way forward", () => {
    expect(decide(ABN.officeworks, "Bob's Bakery", "confirm", "OFFICEWORKS LTD")).toMatchObject({ ok: false, field: "abnDecision", error: expect.stringMatching(/doesn't match/) });
    const review = decide(ABN.officeworks, "Bob's Bakery", "review");
    expect(review).toMatchObject({ ok: true, verification: { status: "pending_review" } });
  });

  it("a possible match needs an explicit choice", () => {
    expect(toCheckView(REGISTRY[ABN.officeworks], { organisation: "Officework" }).match.kind).toBe("possible");
    expect(toCheckView(REGISTRY[ABN.officeworks], { organisation: "Officework" }).record?.legalName).toBe("OFFICEWORKS LTD");
    // Under 80%: no ABR entity details in the view (don't leak the legal name).
    const mismatch = toCheckView(REGISTRY[ABN.officeworks], { organisation: "I am tired" });
    expect(mismatch.match.kind).toBe("none");
    expect(mismatch.record).toBeUndefined();
    expect(mismatch.result).toBe("active");
    expect(decide(ABN.officeworks, "Officework")).toMatchObject({ ok: false, field: "abnDecision" });
    expect(decide(ABN.officeworks, "Officework", "confirm")).toMatchObject({ ok: false, field: "abnDecision" });
    expect(decide(ABN.officeworks, "Officework", "confirm", "SOMEONE ELSE")).toMatchObject({ ok: false, field: "abnDecision" });
    expect(decide(ABN.officeworks, "Officework", "confirm", "OFFICEWORKS LTD")).toMatchObject({ ok: true, verification: { status: "abn_validated", matchKind: "possible" } });
  });

  it("an inactive ABN is restricted", () => {
    const outcome = decide(ABN.cancelled, "Old Shop", "confirm", "OLD SHOP PTY LTD");
    expect(outcome).toMatchObject({
      ok: true,
      legalName: "OLD SHOP PTY LTD",
      verification: { status: "restricted", checkedAbn: ABN.cancelled, reason: expect.stringMatching(/cancelled/) },
    });
    if (outcome.ok) expect(outcome.abn).toBeUndefined();
  });

  it("not found and unavailable can only go to manual review", () => {
    expect(decide(ABN.missing, "Anything", "confirm")).toMatchObject({ ok: false, field: "abn" });
    const missingReview = decide(ABN.missing, "Anything", "review");
    expect(missingReview).toMatchObject({ ok: true, verification: { status: "pending_review", checkedAbn: ABN.missing } });
    if (missingReview.ok) expect(missingReview.abn).toBeUndefined();
    expect(decide(ABN.outage, "Anything", "confirm")).toMatchObject({ ok: false, field: "abnDecision", error: expect.stringMatching(/couldn't check/) });
    const outageReview = decide(ABN.outage, "Anything", "review");
    expect(outageReview).toMatchObject({ ok: true, verification: { status: "pending_review", source: "manual" } });
    if (outageReview.ok) expect(outageReview.abn).toBeUndefined();
  });

  it("an ABN held by a verified organisation creates a pending claim, not exclusive ownership", () => {
    const outcome = decide(ABN.officeworks, "Officeworks", "confirm", "OFFICEWORKS LTD", { held: true });
    expect(outcome).toMatchObject({
      ok: true,
      createClaim: true,
      verification: { status: "pending_review", checkedAbn: ABN.officeworks, reason: expect.stringMatching(/verified organisation already represents/i) },
    });
    expect(outcome.ok ? outcome.abn : "error").toBeUndefined();
  });

  it("never returns business_verified, whatever the input", () => {
    const statuses = new Set<string>();
    for (const abn of Object.values(ABN)) {
      for (const name of ["Officeworks", "Bean Street Café", "Jane Citizen", "Bob's Bakery"]) {
        for (const decision of [undefined, "confirm", "review"] as const) {
          for (const held of [false, true]) {
            const lookup = REGISTRY[abn];
            const names = "record" in lookup ? [lookup.record.legalName, ...lookup.record.businessNames] : [undefined];
            for (const chosen of names) {
              const outcome = decide(abn, name, decision, chosen, { held });
              if (outcome.ok) statuses.add(outcome.verification.status);
            }
          }
        }
      }
    }
    expect(statuses.has("business_verified")).toBe(false);
    expect([...statuses].sort()).toEqual(["abn_validated", "pending_review", "restricted"]);
  });
});

describe("publishing rules", () => {
  it("only business_verified can publish; ABN confirmation alone is not ownership", () => {
    const allowed = (["unverified", "pending_review", "abn_validated", "business_verified", "restricted"] as VerificationStatus[]).filter((status) =>
      canPublishPublicly({ verification: { status, source: "manual", checkedAt: NOW.toISOString() } }),
    );
    expect(allowed).toEqual(["business_verified"]);
    expect(canPublishPublicly({})).toBe(false);
    for (const [status, { label }] of Object.entries(VERIFICATION_LABELS)) {
      if (status !== "business_verified") expect(label.toLowerCase()).not.toMatch(/\bverified organisation\b/);
    }
  });
});

describe("ABR client", () => {
  it("parses canned JSONP answers", () => {
    const active = `c({"Abn":"51824753556","AbnStatus":"Active","EntityName":"AUSTRALIAN TAXATION OFFICE","EntityTypeName":"Commonwealth Government Entity","BusinessName":[],"Message":""})`;
    expect(parseAbrResponse("51824753556", active)).toEqual({
      result: "active",
      record: { abn: "51824753556", legalName: "AUSTRALIAN TAXATION OFFICE", entityType: "Commonwealth Government Entity", abnStatus: "Active", businessNames: [] },
    });
    const cancelled = `c({"Abn":"73000000282","AbnStatus":"Cancelled","EntityName":"OLD SHOP PTY LTD","EntityTypeName":"Australian Private Company","BusinessName":["OLD SHOP"],"Message":""})`;
    expect(parseAbrResponse("73000000282", cancelled)).toMatchObject({ result: "inactive", record: { abnStatus: "Cancelled", businessNames: ["OLD SHOP"] } });
    expect(parseAbrResponse("84000000051", `c({"Abn":"","AbnStatus":"","Message":"Search text is not a valid ABN or ACN"})`)).toEqual({ result: "not_found", abn: "84000000051" });
    expect(parseAbrResponse("84000000051", `c({"Abn":"","Message":"The GUID entered is not recognised as a Registered Party"})`)).toMatchObject({ result: "unavailable" });
    expect(parseAbrResponse("84000000051", "<html>oops</html>")).toMatchObject({ result: "unavailable" });
  });

  it("reports unavailable without a GUID, on timeout and on errors, without leaking the GUID", async () => {
    expect(await createAbrClient(undefined).lookup("51824753556")).toEqual({ result: "unavailable", abn: "51824753556", reason: "not_configured" });

    const timeout = Object.assign(new Error("timed out"), { name: "TimeoutError" });
    expect(await createAbrClient("secret-guid", (() => Promise.reject(timeout)) as typeof fetch).lookup("51824753556")).toMatchObject({ result: "unavailable", reason: "timeout" });
    expect(await createAbrClient("secret-guid", (async () => new Response("", { status: 500 })) as typeof fetch).lookup("51824753556")).toMatchObject({ result: "unavailable", reason: "error" });

    let requested = "";
    const ok = (async (url: string) => {
      requested = url;
      return new Response(`c({"Abn":"51824753556","AbnStatus":"Active","EntityName":"X","EntityTypeName":"Y","BusinessName":null,"Message":""})`);
    }) as unknown as typeof fetch;
    const result = await createAbrClient("secret-guid", ok).lookup("51824753556");
    expect(requested).toContain("guid=secret-guid");
    expect(JSON.stringify(result)).not.toContain("secret-guid");
  });
});

describe("employer signup with an ABN", () => {
  const { client, calls } = fakeClient();
  let n = 0;

  beforeEach(() => {
    __resetSignupCodesForTests();
    setAbrClientForTests(client);
  });
  afterAll(() => setAbrClientForTests(null));

  function form(fields: Record<string, string>) {
    const f = new FormData();
    const all = { accountType: "employer", name: "Test Owner", password: "correct-horse", confirmPassword: "correct-horse", terms: "on", industry: "retail", ...fields };
    for (const [k, v] of Object.entries(all)) f.set(k, v);
    return f;
  }

  async function create(fields: Record<string, string>, decision?: (s: FormState) => Record<string, string>) {
    const email = fields.email ?? `abn-${++n}@example.com`;
    const issued = await signup(undefined, form({ ...fields, email, intent: "code" }));
    const code = __lastSignupCodeForTests(email) ?? "";
    const confirmed = await signup(issued, form({ ...fields, email, intent: "confirm", verificationCode: code }));
    const extra = decision ? decision(confirmed ?? issued) : {};
    const result = await signup(confirmed, form({ ...fields, ...extra, email, intent: "create" })).catch((e: Error) => e);
    const user = db().users.find((u) => u.email === email);
    const member = user && db().members.find((m) => m.userId === user.id);
    const org = member && db().organisations.find((o) => o.id === member.orgId);
    return { issued, result, org };
  }

  it("rejects a bad checksum as a field error without calling the registry", async () => {
    const before = calls.length;
    const result = await signup(undefined, form({ email: "bad-abn@example.com", organisation: "Officeworks", abn: "51 824 753 557", intent: "create" }));
    expect(result?.fieldErrors?.abn).toMatch(/isn't a valid ABN/);
    expect(result?.verification).toBeUndefined();
    expect(calls.length).toBe(before);
    const parsed = readSignupFields(form({ email: "x@example.com", organisation: "Officeworks" }));
    expect(parsed.success).toBe(false);
    if (!parsed.success) expect(toFieldErrors(parsed.error).abn).toBe("Enter your 11-digit ABN");
  });

  it("shows the record on Continue and stores the confirmed details separately", async () => {
    const { issued, result, org } = await create({ organisation: "Officeworks", abn: "51 000 000 761", workplace: "Sydney CBD store" }, (s) => ({ abnDecision: "confirm", abnName: s?.abn?.match.matched ?? "" }));
    expect(issued?.abn).toMatchObject({ result: "active", match: { kind: "likely", matched: "OFFICEWORKS LTD" }, record: { legalName: "OFFICEWORKS LTD" } });
    expect(String(result)).toContain("/app/hiring?welcome=1");
    expect(org).toMatchObject({
      name: "Officeworks",
      legalName: "OFFICEWORKS LTD",
      abn: undefined,
      verification: { status: "abn_validated", source: "abr", checkedAbn: ABN.officeworks },
    });
    expect(org?.workplaces?.map((w) => w.label)).toEqual(["Sydney CBD store"]);
    expect(db().auditLogs.some((a) => a.targetId === org?.id && a.action === "organisation.abn_checked")).toBe(true);
    expect(db().organisationClaims?.some((c) => c.workspaceOrgId === org?.id && c.status === "pending" && c.checkedAbn === ABN.officeworks)).toBe(true);
  });

  it("re-checks on submit rather than trusting the browser", async () => {
    const { result, org } = await create({ organisation: "Bob's Bakery", abn: ABN.cafe }, () => ({ abnDecision: "confirm", abnName: "J & K HOLDINGS PTY LTD" }));
    expect((result as FormState)?.fieldErrors?.abnDecision).toMatch(/doesn't match/);
    expect(org).toBeUndefined();
  });

  it("can confirm, go back and correct the name, then confirm again", async () => {
    const email = "correct-me@example.com";
    const issued = await signup(undefined, form({ email, organisation: "Bean Street Cafe", abn: ABN.officeworks, intent: "code" }));
    const confirmed = await signup(issued, form({ email, intent: "confirm", verificationCode: __lastSignupCodeForTests(email) ?? "" }));
    expect(confirmed?.emailVerified).toBe(true);
    const rechecked = await signup(confirmed, form({ email, organisation: "Officeworks", abn: ABN.officeworks, intent: "abn" }));
    expect(rechecked?.verification?.email).toBe(email);
    expect(rechecked?.abn).toMatchObject({ match: { kind: "likely" }, checkedFor: { organisation: "Officeworks" } });
    const done = await signup(
      rechecked,
      form({ email, organisation: "Officeworks", abn: ABN.officeworks, intent: "create", abnDecision: "confirm", abnName: "OFFICEWORKS LTD" }),
    ).catch((e: Error) => e);
    expect(String(done)).toContain("redirect:");
  });

  it("an unavailable registry cannot create an account — confirm match is required", async () => {
    const blocked = await create({ organisation: "Outage Co", abn: ABN.outage }, () => ({ abnDecision: "confirm" }));
    expect((blocked.result as FormState)?.fieldErrors?.abnDecision).toMatch(/couldn't check/);
    const review = await create({ organisation: "Outage Co", abn: ABN.outage }, () => ({ abnDecision: "review" }));
    expect(review.issued?.abn?.result).toBe("unavailable");
    expect((review.result as FormState)?.fieldErrors?.abnDecision).toMatch(/Verify your ABN and confirm/);
    expect(review.org).toBeUndefined();
  });

  it("two accounts can claim the same ABN without locking each other out until one is verified", async () => {
    const first = await create({ organisation: "Harbour Group", abn: ABN.shared, workplace: "Bondi" }, () => ({ abnDecision: "confirm", abnName: "HARBOUR GROUP PTY LTD" }));
    expect(first.org).toMatchObject({ abn: undefined, verification: { status: "abn_validated", checkedAbn: ABN.shared } });
    const second = await create({ organisation: "Harbour Group", abn: ABN.shared, workplace: "Manly" }, () => ({ abnDecision: "confirm", abnName: "HARBOUR GROUP PTY LTD" }));
    expect(second.issued?.abn?.heldElsewhere).toBe(false);
    expect(second.org).toMatchObject({ abn: undefined, verification: { status: "abn_validated", checkedAbn: ABN.shared } });
    expect(db().organisations.filter((o) => o.abn === ABN.shared)).toHaveLength(0);
    expect(db().organisationClaims?.filter((c) => c.checkedAbn === ABN.shared && c.status === "pending").length).toBeGreaterThanOrEqual(2);

    const northwind = db().organisations.find((o) => o.id === "org_northwind");
    expect(northwind?.workplaces?.length).toBeGreaterThan(1);
    expect(northwind?.verification).toMatchObject({ status: "business_verified", source: "manual" });
  });

  it("an inactive ABN cannot create an account until the ABN matches an active record", async () => {
    const { issued, result, org } = await create({ organisation: "Old Shop", abn: ABN.cancelled });
    expect(issued?.abn?.result).toBe("inactive");
    expect((result as FormState)?.fieldErrors?.abnDecision).toMatch(/Verify your ABN and confirm/);
    expect(org).toBeUndefined();
  });

  it("Verify ABN works before email is filled", async () => {
    const f = new FormData();
    f.set("accountType", "employer");
    f.set("intent", "abn");
    f.set("organisation", "Officeworks");
    f.set("abn", "51 000 000 761");
    const result = await signup(undefined, f);
    expect(result?.fieldErrors).toBeUndefined();
    expect(result?.abn).toMatchObject({ result: "active", match: { kind: "likely", matched: "OFFICEWORKS LTD" } });
    expect(result?.verification).toBeUndefined();
  });
});
