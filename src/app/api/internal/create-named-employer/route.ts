import { timingSafeEqual } from "node:crypto";
import { randomUUID } from "node:crypto";
import { createClient } from "@supabase/supabase-js";

export const dynamic = "force-dynamic";

function sameSecret(expected: string, got: string): boolean {
  const a = Buffer.from(expected);
  const b = Buffer.from(got);
  return a.length === b.length && timingSafeEqual(a, b);
}

function id(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

export async function POST(request: Request) {
  const expected = process.env.ONE_TIME_EMPLOYER_PASSWORD?.trim();
  const got = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "").trim() ?? "";
  if (!expected || !got || !sameSecret(expected, got)) {
    return new Response("Not found", { status: 404 });
  }

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) {
    return Response.json({ ok: false, detail: "Supabase is not available." }, { status: 500 });
  }

  const email = "melbourne@dukpop.com.au";
  const name = "Minsuk Kang";
  const organisation = "Down Under Korea PTY LTD";
  const legalName = "DOWN UNDER KOREA PTY LTD";
  const abn = "17697291642";
  const now = new Date().toISOString();
  const sb = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });

  const { data: existing, error: existingErr } = await sb.from("profiles").select("id").eq("email", email).maybeSingle();
  if (existingErr) {
    return Response.json({ ok: false, detail: `email check: ${existingErr.message}` }, { status: 500 });
  }
  if (existing) {
    return Response.json({ ok: true, detail: "already exists" });
  }

  const { data: created, error: createErr } = await sb.auth.admin.createUser({
    email,
    password: expected,
    email_confirm: true,
    user_metadata: { name },
  });
  if (createErr || !created.user) {
    return Response.json({ ok: false, detail: `sign-in: ${createErr?.message ?? "no user"}` }, { status: 500 });
  }

  const userId = created.user.id;
  const fail = async (detail: string) => {
    await sb.auth.admin.deleteUser(userId);
    return Response.json({ ok: false, detail }, { status: 500 });
  };

  const { error: profileErr } = await sb.from("profiles").upsert(
    { id: userId, email, name, is_demo: false, created_at: now, must_change_password: false },
    { onConflict: "id" },
  );
  if (profileErr) return fail(`profile: ${profileErr.message}`);

  const orgId = id("org");
  const { error: orgErr } = await sb.from("organisations").insert({
    id: orgId,
    name: organisation,
    slug: `down-under-korea-pty-ltd-${orgId.slice(-6)}`,
    industry: "Retail",
    headquarters: "VIC 3000",
    settings: {
      defaultCurrency: "AUD",
      timezone: "Australia/Sydney",
      clarificationAutopilot: true,
      clarificationResponseDays: 4,
      clarificationMaxReminders: 2,
      pipelineStages: [
        { id: "applied", label: "Applied", sensitive: false },
        { id: "screening", label: "Screening", sensitive: false },
        { id: "clarification", label: "Clarification requested", sensitive: false },
        { id: "ready_for_review", label: "Ready for review", sensitive: false },
        { id: "shortlisted", label: "Shortlisted", sensitive: false },
        { id: "interview", label: "Interview", sensitive: false },
        { id: "offer", label: "Offer", sensitive: true },
        { id: "hired", label: "Hired", sensitive: true },
        { id: "closed", label: "Closed / not progressing", sensitive: true },
      ],
      workplaceIndustryId: "retail",
      unpaidMealMinutes: 30,
    },
    is_demo: false,
    created_at: now,
    abn: null,
    legal_name: legalName,
    trading_name: null,
    verification_status: "abn_validated",
    verification_source: "abr",
    verification_checked_at: now,
    verification_summary: {
      reason: "ABN confirmed on the public Australian Business Register. Authority to represent this business is still pending.",
      checkedAbn: abn,
      confirmedName: legalName,
      matchKind: "likely",
      abr: {
        result: "active",
        legalName,
        entityType: "Australian Private Company",
        abnStatus: "Active",
        businessNames: [],
      },
    },
  });
  if (orgErr) return fail(`organisation: ${orgErr.message}`);

  const { error: memErr } = await sb.from("org_members").insert({
    id: id("mem"),
    org_id: orgId,
    user_id: userId,
    role: "owner",
    title: "Owner",
    assigned_job_ids: [],
    joined_at: now,
  });
  if (memErr) return fail(`membership: ${memErr.message}`);

  const { error: subErr } = await sb.from("subscriptions").insert({
    id: id("sub"),
    org_id: orgId,
    plan_id: "free",
    status: "active",
    provider: "mock",
    current_period_start: now,
    current_period_end: new Date(Date.now() + 30 * 86400000).toISOString(),
    cancel_at_period_end: false,
  });
  if (subErr) return fail(`subscription: ${subErr.message}`);

  const { error: claimErr } = await sb.from("organisation_claims").insert({
    id: id("oclaim"),
    workspace_org_id: orgId,
    claimant_user_id: userId,
    checked_abn: abn,
    submitted_name: organisation,
    status: "pending",
    reason: "ABN confirmed on the public Australian Business Register. Authority to represent this business is still pending.",
    created_at: now,
    updated_at: now,
  });
  if (claimErr) return fail(`claim: ${claimErr.message}`);

  return Response.json({ ok: true, detail: "created", orgId });
}
