import { createClient } from "@supabase/supabase-js";
import { randomUUID } from "node:crypto";

const password = process.env.ONE_TIME_EMPLOYER_PASSWORD?.trim();
if (!password) {
  console.log("One-time employer setup is not configured. Skipping.");
  process.exit(0);
}

const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !key) {
  console.error("Supabase is not available for the one-time employer setup.");
  process.exit(1);
}

const email = "melbourne@dukpop.com.au";
const name = "Minsuk Kang";
const organisation = "Down Under Korea PTY LTD";
const legalName = "DOWN UNDER KOREA PTY LTD";
const abn = "17697291642";
const now = new Date().toISOString();
const id = (prefix) => `${prefix}_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
const sb = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });

const { data: existing, error: existingErr } = await sb.from("profiles").select("id").eq("email", email).maybeSingle();
if (existingErr) {
  console.error("Could not check whether the employer email already exists.");
  process.exit(1);
}
if (existing) {
  console.log("Employer account already exists. Skipping.");
  process.exit(0);
}

const { data: created, error: createErr } = await sb.auth.admin.createUser({
  email,
  password,
  email_confirm: true,
  user_metadata: { name },
});
if (createErr || !created.user) {
  console.error("Could not create the employer sign-in.");
  process.exit(1);
}

const userId = created.user.id;
try {
  const { error: profileErr } = await sb.from("profiles").upsert(
    { id: userId, email, name, is_demo: false, created_at: now, must_change_password: false },
    { onConflict: "id" },
  );
  if (profileErr) throw new Error("profile");

  const orgId = id("org");
  const slug = `down-under-korea-pty-ltd-${orgId.slice(-6)}`;
  const { error: orgErr } = await sb.from("organisations").insert({
    id: orgId,
    name: organisation,
    slug,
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
  if (orgErr) throw new Error("organisation");

  const { error: memErr } = await sb.from("org_members").insert({
    id: id("mem"),
    org_id: orgId,
    user_id: userId,
    role: "owner",
    title: "Owner",
    assigned_job_ids: [],
    joined_at: now,
  });
  if (memErr) throw new Error("membership");

  const periodEnd = new Date(Date.now() + 30 * 86400000).toISOString();
  const { error: subErr } = await sb.from("subscriptions").insert({
    id: id("sub"),
    org_id: orgId,
    plan_id: "free",
    status: "active",
    provider: "mock",
    current_period_start: now,
    current_period_end: periodEnd,
    cancel_at_period_end: false,
  });
  if (subErr) throw new Error("subscription");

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
  if (claimErr) throw new Error("claim");

  console.log("Employer account created.");
} catch {
  await sb.auth.admin.deleteUser(userId);
  console.error("Employer account setup did not finish.");
  process.exit(1);
}
