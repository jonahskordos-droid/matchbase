import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import type {
  Application,
  Candidate,
  CandidateInvitation,
  ClarificationRequest,
  Interview,
  InterviewFeedback,
  Job,
  RecruiterNote,
  StageChange,
  TalentPool,
} from "@/lib/domain/types";
import {
  applicationCoreToRow,
  candidateToRow,
  clarificationToRow,
  interviewToRow,
  invitationToRow,
  jobToRow,
  mapApplicationRow,
  mapCandidateRow,
  mapClarificationRow,
  mapInterviewRow,
  mapInvitationRow,
  mapJobRow,
  mapTalentPoolRow,
} from "@/lib/hiring/hiring-map";
import { serviceClient, userClient } from "@/server/supabase/clients";
import { StorageError } from "./errors";
import type { HiringRepo } from "./hiring-repo";

function mapUnavailable(err: { message?: string; code?: string } | null, action: string): never {
  throw new StorageError(`Supabase ${action} failed: ${err?.message ?? "unknown error"}`, "unavailable", { cause: err });
}

function mapForbidden(err: { message?: string } | null, action: string): never {
  throw new StorageError(`Supabase ${action} forbidden: ${err?.message ?? "RLS denied"}`, "forbidden", { cause: err });
}

function throwFromPostgrest(err: { message?: string; code?: string } | null, action: string): never {
  if (err?.code === "42501" || /permission|rls|policy/i.test(err?.message ?? "")) mapForbidden(err, action);
  if (err?.code === "23505") {
    throw new StorageError(`Supabase ${action} conflict: ${err.message}`, "conflict", { cause: err });
  }
  mapUnavailable(err, action);
}

async function client(): Promise<SupabaseClient> {
  try {
    return await userClient();
  } catch (err) {
    throw new StorageError(err instanceof Error ? err.message : "Supabase client is unavailable", "unavailable", { cause: err });
  }
}

async function hydrateApplication(sb: SupabaseClient, row: Record<string, unknown>): Promise<Application> {
  const id = String(row.id);
  const [{ data: stages }, { data: notes }, { data: docs }] = await Promise.all([
    sb
      .from("application_stage_changes")
      .select("from_stage, to_stage, by, note, at")
      .eq("application_id", id)
      .order("at", { ascending: true }),
    sb.from("application_notes").select("id, author_id, body, at").eq("application_id", id).order("at", { ascending: false }),
    sb
      .from("application_documents")
      .select("id, kind, file_name, mime_type, size_bytes, storage_key, uploaded_at")
      .eq("application_id", id),
  ]);

  const stageHistory: StageChange[] = (stages ?? []).map((s) => ({
    from: (s.from_stage as StageChange["from"]) ?? null,
    to: s.to_stage as StageChange["to"],
    at: String(s.at),
    by: (s.by as StageChange["by"]) ?? "system",
    note: s.note ? String(s.note) : undefined,
  }));
  const noteList: RecruiterNote[] = (notes ?? []).map((n) => ({
    id: String(n.id),
    authorId: String(n.author_id ?? ""),
    body: String(n.body ?? ""),
    at: String(n.at),
  }));
  const documents = (docs ?? []).map((d) => ({
    id: String(d.id),
    kind: d.kind as Application["documents"][number]["kind"],
    fileName: String(d.file_name),
    mimeType: String(d.mime_type),
    sizeBytes: Number(d.size_bytes),
    storageKey: String(d.storage_key),
    uploadedAt: String(d.uploaded_at),
  }));
  return mapApplicationRow(row, { stageHistory, notes: noteList, documents });
}

async function syncApplicationChildren(sb: SupabaseClient, app: Application): Promise<void> {
  // Stage history: append missing rows only (append-only table).
  const { data: existingStages, error: stErr } = await sb
    .from("application_stage_changes")
    .select("from_stage, to_stage, at, note")
    .eq("application_id", app.id);
  if (stErr) throwFromPostgrest(stErr, "list application_stage_changes");
  const existingKeys = new Set(
    (existingStages ?? []).map((s) => `${s.from_stage ?? "null"}|${s.to_stage}|${s.at}|${s.note ?? ""}`),
  );
  for (const h of app.stageHistory) {
    const key = `${h.from ?? "null"}|${h.to}|${h.at}|${h.note ?? ""}`;
    if (existingKeys.has(key)) continue;
    const { error } = await sb.from("application_stage_changes").insert({
      application_id: app.id,
      from_stage: h.from,
      to_stage: h.to,
      by: h.by === "system" ? null : h.by,
      note: h.note ?? null,
      at: h.at,
    });
    if (error) throwFromPostgrest(error, "insert application_stage_changes");
  }

  // Notes: upsert by id.
  for (const note of app.notes) {
    const { error } = await sb.from("application_notes").upsert(
      {
        id: note.id,
        application_id: app.id,
        author_id: note.authorId || null,
        body: note.body,
        at: note.at,
      },
      { onConflict: "id" },
    );
    if (error) throwFromPostgrest(error, "upsert application_notes");
  }

  // Documents: upsert by id.
  for (const doc of app.documents) {
    const { error } = await sb.from("application_documents").upsert(
      {
        id: doc.id,
        application_id: app.id,
        org_id: app.orgId,
        kind: doc.kind,
        file_name: doc.fileName,
        mime_type: doc.mimeType,
        size_bytes: doc.sizeBytes,
        storage_key: doc.storageKey,
        uploaded_at: doc.uploadedAt,
      },
      { onConflict: "id" },
    );
    if (error) throwFromPostgrest(error, "upsert application_documents");
  }
}

async function hydrateInterview(sb: SupabaseClient, row: Record<string, unknown>): Promise<Interview> {
  const { data, error } = await sb
    .from("interview_feedback")
    .select("id, author_id, recommendation, notes, at")
    .eq("interview_id", String(row.id))
    .order("at", { ascending: true });
  if (error) throwFromPostgrest(error, "list interview_feedback");
  const feedback: InterviewFeedback[] = (data ?? []).map((f) => ({
    id: String(f.id),
    authorId: String(f.author_id ?? ""),
    recommendation: f.recommendation as InterviewFeedback["recommendation"],
    notes: String(f.notes ?? ""),
    at: String(f.at),
  }));
  return mapInterviewRow(row, feedback);
}

async function hydrateTalentPool(sb: SupabaseClient, row: Record<string, unknown>): Promise<TalentPool> {
  const { data, error } = await sb.from("talent_pool_members").select("candidate_id").eq("pool_id", String(row.id));
  if (error) throwFromPostgrest(error, "list talent_pool_members");
  return mapTalentPoolRow(
    row,
    (data ?? []).map((m) => String(m.candidate_id)),
  );
}

export function createSupabaseHiringRepo(): HiringRepo {
  return {
    async getJob(orgId, jobId) {
      const sb = await client();
      const { data, error } = await sb.from("jobs").select("*").eq("id", jobId).eq("org_id", orgId).maybeSingle();
      if (error) throwFromPostgrest(error, "get job");
      return data ? mapJobRow(data as Record<string, unknown>) : null;
    },
    async getJobById(jobId) {
      const sb = await client();
      const { data, error } = await sb.from("jobs").select("*").eq("id", jobId).maybeSingle();
      if (error) throwFromPostgrest(error, "get job by id");
      return data ? mapJobRow(data as Record<string, unknown>) : null;
    },
    async getJobBySlug(slug) {
      const sb = await client();
      const { data, error } = await sb.from("jobs").select("*").eq("slug", slug).maybeSingle();
      if (error) throwFromPostgrest(error, "get job by slug");
      return data ? mapJobRow(data as Record<string, unknown>) : null;
    },
    async listJobs(orgId, opts) {
      const sb = await client();
      let q = sb.from("jobs").select("*").eq("org_id", orgId);
      if (opts?.status) {
        if (Array.isArray(opts.status)) q = q.in("status", opts.status);
        else q = q.eq("status", opts.status);
      }
      if (opts?.marketplaceVisible !== undefined) q = q.eq("marketplace_visible", opts.marketplaceVisible);
      const { data, error } = await q;
      if (error) throwFromPostgrest(error, "list jobs");
      return (data ?? []).map((r) => mapJobRow(r as Record<string, unknown>));
    },
    async upsertJob(job) {
      const sb = await client();
      const { data, error } = await sb.from("jobs").upsert(jobToRow(job), { onConflict: "id" }).select("*").single();
      if (error) throwFromPostgrest(error, "upsert job");
      return mapJobRow(data as Record<string, unknown>);
    },

    async getCandidate(candidateId) {
      const sb = await client();
      const { data, error } = await sb.from("candidates").select("*").eq("id", candidateId).maybeSingle();
      if (error) throwFromPostgrest(error, "get candidate");
      return data ? mapCandidateRow(data as Record<string, unknown>) : null;
    },
    async getCandidateByUserId(userId) {
      const sb = await client();
      const { data, error } = await sb.from("candidates").select("*").eq("user_id", userId).maybeSingle();
      if (error) throwFromPostgrest(error, "get candidate by user");
      return data ? mapCandidateRow(data as Record<string, unknown>) : null;
    },
    async getCandidateByEmail(email) {
      const sb = await client();
      const { data, error } = await sb.from("candidates").select("*").eq("email", email.toLowerCase()).maybeSingle();
      if (error) throwFromPostgrest(error, "get candidate by email");
      return data ? mapCandidateRow(data as Record<string, unknown>) : null;
    },
    async upsertCandidate(candidate) {
      const sb = await client();
      const { data, error } = await sb.from("candidates").upsert(candidateToRow(candidate), { onConflict: "id" }).select("*").single();
      if (error) throwFromPostgrest(error, "upsert candidate");
      return mapCandidateRow(data as Record<string, unknown>);
    },
    async listDiscoverableCandidates(opts) {
      const sb = await client();
      const { data, error } = await sb
        .from("candidates")
        .select("*")
        .eq("marketplace_discoverable", true)
        .eq("marketplace_paused", false)
        .eq("applicant_only", false)
        .limit(opts.limit ?? 500);
      if (error) throwFromPostgrest(error, "list discoverable candidates");
      return (data ?? [])
        .map((r) => mapCandidateRow(r as Record<string, unknown>))
        .filter((c) => !c.marketplace.hiddenOrgIds.includes(opts.viewerOrgId));
    },

    async getApplication(orgId, applicationId) {
      const sb = await client();
      const { data, error } = await sb.from("applications").select("*").eq("id", applicationId).eq("org_id", orgId).maybeSingle();
      if (error) throwFromPostgrest(error, "get application");
      return data ? hydrateApplication(sb, data as Record<string, unknown>) : null;
    },
    async getApplicationById(applicationId) {
      const sb = await client();
      const { data, error } = await sb.from("applications").select("*").eq("id", applicationId).maybeSingle();
      if (error) throwFromPostgrest(error, "get application by id");
      return data ? hydrateApplication(sb, data as Record<string, unknown>) : null;
    },
    async listApplications(orgId, opts) {
      const sb = await client();
      let q = sb.from("applications").select("*").eq("org_id", orgId);
      if (opts?.jobId) q = q.eq("job_id", opts.jobId);
      if (opts?.candidateId) q = q.eq("candidate_id", opts.candidateId);
      if (opts?.stage) {
        if (Array.isArray(opts.stage)) q = q.in("stage", opts.stage);
        else q = q.eq("stage", opts.stage);
      }
      const { data, error } = await q;
      if (error) throwFromPostgrest(error, "list applications");
      return Promise.all((data ?? []).map((r) => hydrateApplication(sb, r as Record<string, unknown>)));
    },
    async insertApplication(application) {
      const sb = await client();
      const { data: existing } = await sb
        .from("applications")
        .select("*")
        .eq("job_id", application.jobId)
        .eq("candidate_id", application.candidateId)
        .maybeSingle();
      if (existing) {
        return { application: await hydrateApplication(sb, existing as Record<string, unknown>), created: false };
      }
      const { data, error } = await sb.from("applications").insert(applicationCoreToRow(application)).select("*").single();
      if (error) {
        if (error.code === "23505") {
          const { data: again } = await sb
            .from("applications")
            .select("*")
            .eq("job_id", application.jobId)
            .eq("candidate_id", application.candidateId)
            .maybeSingle();
          if (again) return { application: await hydrateApplication(sb, again as Record<string, unknown>), created: false };
        }
        throwFromPostgrest(error, "insert application");
      }
      await syncApplicationChildren(sb, application);
      return { application: await hydrateApplication(sb, data as Record<string, unknown>), created: true };
    },
    async upsertApplication(application) {
      const sb = await client();
      const { data, error } = await sb
        .from("applications")
        .upsert(applicationCoreToRow(application), { onConflict: "id" })
        .select("*")
        .single();
      if (error) throwFromPostgrest(error, "upsert application");
      await syncApplicationChildren(sb, application);
      return hydrateApplication(sb, data as Record<string, unknown>);
    },

    async listClarifications(orgId, opts) {
      const sb = await client();
      let q = sb.from("clarification_requests").select("*").eq("org_id", orgId);
      if (opts?.applicationId) q = q.eq("application_id", opts.applicationId);
      if (opts?.candidateId) q = q.eq("candidate_id", opts.candidateId);
      if (opts?.status) {
        if (Array.isArray(opts.status)) q = q.in("status", opts.status);
        else q = q.eq("status", opts.status);
      }
      const { data, error } = await q;
      if (error) throwFromPostgrest(error, "list clarifications");
      return (data ?? []).map((r) => mapClarificationRow(r as Record<string, unknown>));
    },
    async getClarification(orgId, id) {
      const sb = await client();
      const { data, error } = await sb.from("clarification_requests").select("*").eq("id", id).eq("org_id", orgId).maybeSingle();
      if (error) throwFromPostgrest(error, "get clarification");
      return data ? mapClarificationRow(data as Record<string, unknown>) : null;
    },
    async getClarificationById(id) {
      const sb = await client();
      const { data, error } = await sb.from("clarification_requests").select("*").eq("id", id).maybeSingle();
      if (error) throwFromPostgrest(error, "get clarification by id");
      return data ? mapClarificationRow(data as Record<string, unknown>) : null;
    },
    async insertClarification(request) {
      const sb = await client();
      const { data: existing } = await sb
        .from("clarification_requests")
        .select("*")
        .eq("application_id", request.applicationId)
        .eq("requirement_id", request.requirementId)
        .eq("attribute", request.attribute)
        .eq("status", "pending")
        .maybeSingle();
      if (existing) return { request: mapClarificationRow(existing as Record<string, unknown>), created: false };
      const { data, error } = await sb.from("clarification_requests").insert(clarificationToRow(request)).select("*").single();
      if (error) {
        if (error.code === "23505") {
          const { data: again } = await sb
            .from("clarification_requests")
            .select("*")
            .eq("application_id", request.applicationId)
            .eq("requirement_id", request.requirementId)
            .eq("attribute", request.attribute)
            .eq("status", "pending")
            .maybeSingle();
          if (again) return { request: mapClarificationRow(again as Record<string, unknown>), created: false };
        }
        throwFromPostgrest(error, "insert clarification");
      }
      return { request: mapClarificationRow(data as Record<string, unknown>), created: true };
    },
    async upsertClarification(request) {
      const sb = await client();
      const { data, error } = await sb
        .from("clarification_requests")
        .upsert(clarificationToRow(request), { onConflict: "id" })
        .select("*")
        .single();
      if (error) throwFromPostgrest(error, "upsert clarification");
      return mapClarificationRow(data as Record<string, unknown>);
    },

    async listInterviews(orgId, opts) {
      const sb = await client();
      let q = sb.from("interviews").select("*").eq("org_id", orgId);
      if (opts?.applicationId) q = q.eq("application_id", opts.applicationId);
      if (opts?.candidateId) q = q.eq("candidate_id", opts.candidateId);
      if (opts?.status) {
        if (Array.isArray(opts.status)) q = q.in("status", opts.status);
        else q = q.eq("status", opts.status);
      }
      const { data, error } = await q;
      if (error) throwFromPostgrest(error, "list interviews");
      return Promise.all((data ?? []).map((r) => hydrateInterview(sb, r as Record<string, unknown>)));
    },
    async getInterview(orgId, id) {
      const sb = await client();
      const { data, error } = await sb.from("interviews").select("*").eq("id", id).eq("org_id", orgId).maybeSingle();
      if (error) throwFromPostgrest(error, "get interview");
      return data ? hydrateInterview(sb, data as Record<string, unknown>) : null;
    },
    async getInterviewById(id) {
      const sb = await client();
      const { data, error } = await sb.from("interviews").select("*").eq("id", id).maybeSingle();
      if (error) throwFromPostgrest(error, "get interview by id");
      return data ? hydrateInterview(sb, data as Record<string, unknown>) : null;
    },
    async insertInterview(interview) {
      const sb = await client();
      const { data, error } = await sb.from("interviews").insert(interviewToRow(interview)).select("*").single();
      if (error) throwFromPostgrest(error, "insert interview");
      return hydrateInterview(sb, data as Record<string, unknown>);
    },
    async upsertInterview(interview) {
      const sb = await client();
      const { data, error } = await sb.from("interviews").upsert(interviewToRow(interview), { onConflict: "id" }).select("*").single();
      if (error) throwFromPostgrest(error, "upsert interview");
      const { data: existingFb, error: listFbErr } = await sb.from("interview_feedback").select("id").eq("interview_id", interview.id);
      if (listFbErr) throwFromPostgrest(listFbErr, "list interview_feedback");
      const keep = new Set(interview.feedback.map((f) => f.id));
      for (const row of existingFb ?? []) {
        if (keep.has(String(row.id))) continue;
        const { error: delErr } = await sb.from("interview_feedback").delete().eq("id", String(row.id));
        if (delErr) throwFromPostgrest(delErr, "delete interview_feedback");
      }
      for (const f of interview.feedback) {
        const { error: fErr } = await sb.from("interview_feedback").upsert(
          {
            id: f.id,
            interview_id: interview.id,
            author_id: f.authorId || null,
            recommendation: f.recommendation,
            notes: f.notes,
            at: f.at,
          },
          { onConflict: "id" },
        );
        if (fErr) throwFromPostgrest(fErr, "upsert interview_feedback");
      }
      return hydrateInterview(sb, data as Record<string, unknown>);
    },
    async appendInterviewFeedback(interviewId, feedback) {
      const sb = await client();
      const { error } = await sb.from("interview_feedback").upsert(
        {
          id: feedback.id,
          interview_id: interviewId,
          author_id: feedback.authorId || null,
          recommendation: feedback.recommendation,
          notes: feedback.notes,
          at: feedback.at,
        },
        { onConflict: "id" },
      );
      if (error) throwFromPostgrest(error, "append interview_feedback");
      const { data, error: iErr } = await sb.from("interviews").select("*").eq("id", interviewId).single();
      if (iErr) throwFromPostgrest(iErr, "reload interview after feedback");
      await sb.from("interviews").update({ updated_at: feedback.at }).eq("id", interviewId);
      return hydrateInterview(sb, data as Record<string, unknown>);
    },

    async listTalentPools(orgId) {
      const sb = await client();
      const { data, error } = await sb.from("talent_pools").select("*").eq("org_id", orgId);
      if (error) throwFromPostgrest(error, "list talent pools");
      return Promise.all((data ?? []).map((r) => hydrateTalentPool(sb, r as Record<string, unknown>)));
    },
    async getTalentPool(orgId, poolId) {
      const sb = await client();
      const { data, error } = await sb.from("talent_pools").select("*").eq("id", poolId).eq("org_id", orgId).maybeSingle();
      if (error) throwFromPostgrest(error, "get talent pool");
      return data ? hydrateTalentPool(sb, data as Record<string, unknown>) : null;
    },
    async upsertTalentPool(pool) {
      const sb = await client();
      const { data, error } = await sb
        .from("talent_pools")
        .upsert(
          {
            id: pool.id,
            org_id: pool.orgId,
            name: pool.name,
            description: pool.description,
            created_by: pool.createdBy || null,
            created_at: pool.createdAt,
          },
          { onConflict: "id" },
        )
        .select("*")
        .single();
      if (error) throwFromPostgrest(error, "upsert talent pool");
      const { data: members } = await sb.from("talent_pool_members").select("candidate_id").eq("pool_id", pool.id);
      const existing = new Set((members ?? []).map((m) => String(m.candidate_id)));
      for (const candidateId of pool.candidateIds) {
        if (existing.has(candidateId)) continue;
        const { error: mErr } = await sb.from("talent_pool_members").insert({ pool_id: pool.id, candidate_id: candidateId });
        if (mErr && mErr.code !== "23505") throwFromPostgrest(mErr, "insert talent_pool_members");
      }
      for (const candidateId of existing) {
        if (pool.candidateIds.includes(candidateId)) continue;
        const { error: dErr } = await sb.from("talent_pool_members").delete().eq("pool_id", pool.id).eq("candidate_id", candidateId);
        if (dErr) throwFromPostgrest(dErr, "delete talent_pool_members");
      }
      return hydrateTalentPool(sb, data as Record<string, unknown>);
    },

    async listInvitations(opts) {
      const sb = await client();
      let q = sb.from("candidate_invitations").select("*");
      if (opts.orgId) q = q.eq("org_id", opts.orgId);
      if (opts.candidateId) q = q.eq("candidate_id", opts.candidateId);
      const { data, error } = await q;
      if (error) throwFromPostgrest(error, "list invitations");
      return (data ?? []).map((r) => mapInvitationRow(r as Record<string, unknown>));
    },
    async getInvitation(id) {
      const sb = await client();
      const { data, error } = await sb.from("candidate_invitations").select("*").eq("id", id).maybeSingle();
      if (error) throwFromPostgrest(error, "get invitation");
      return data ? mapInvitationRow(data as Record<string, unknown>) : null;
    },
    async insertInvitation(invitation) {
      const sb = await client();
      const { data: existing } = await sb
        .from("candidate_invitations")
        .select("*")
        .eq("job_id", invitation.jobId)
        .eq("candidate_id", invitation.candidateId)
        .maybeSingle();
      if (existing) return { invitation: mapInvitationRow(existing as Record<string, unknown>), created: false };
      const { data, error } = await sb.from("candidate_invitations").insert(invitationToRow(invitation)).select("*").single();
      if (error) {
        if (error.code === "23505") {
          const { data: again } = await sb
            .from("candidate_invitations")
            .select("*")
            .eq("job_id", invitation.jobId)
            .eq("candidate_id", invitation.candidateId)
            .maybeSingle();
          if (again) return { invitation: mapInvitationRow(again as Record<string, unknown>), created: false };
        }
        throwFromPostgrest(error, "insert invitation");
      }
      return { invitation: mapInvitationRow(data as Record<string, unknown>), created: true };
    },
    async upsertInvitation(invitation) {
      const sb = await client();
      const { data, error } = await sb
        .from("candidate_invitations")
        .upsert(invitationToRow(invitation), { onConflict: "id" })
        .select("*")
        .single();
      if (error) throwFromPostgrest(error, "upsert invitation");
      return mapInvitationRow(data as Record<string, unknown>);
    },

    async abnHeldByVerifiedOrganisation(abn, exceptOrgId) {
      // Signup runs signed out. The anon role cannot read organisations, so this
      // existence check uses the service role and returns only a boolean.
      const sb = serviceClient();
      let q = sb
        .from("organisations")
        .select("id")
        .eq("abn", abn)
        .eq("verification_status", "business_verified")
        .limit(2);
      if (exceptOrgId) q = q.neq("id", exceptOrgId);
      const { data, error } = await q;
      if (error) throwFromPostgrest(error, "check ABN exclusivity");
      return (data?.length ?? 0) > 0;
    },
  };
}
