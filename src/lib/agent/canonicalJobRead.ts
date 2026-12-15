import prisma from "@/lib/db";
import { APP_CONSTANTS } from "@/lib/constants";
import { getJob, listJobs, resolveJobsReadFamily } from "@/lib/career/jobsReadDispatch";
import { MATCH_ANALYSIS_STATUS, MATCH_ANALYSIS_TYPE } from "@/lib/career/identities";
import { isArchivedCanonicalJobView } from "@/lib/career/uiStatus";
import { CAREER_JOBS_UNAVAILABLE_MESSAGE } from "@/lib/career/userMessages";
import { AGENT_LIST_JOBS_STATUS_VALUES } from "@/models/agent.schema";
import type {
  AgentGetJobDetail,
  AgentGetJobResult,
  AgentJobLatestMatch,
  AgentJobSummary,
  AgentListJobsResult,
} from "@/models/agent.model";
import { jobDeadlinePrecision } from "@/lib/jobs/deadlineTime";

export const AGENT_JOB_LIST_CAP = 40;
export const AGENT_JOB_BATCH_MAX = 5;
export const AGENT_JOB_BATCH_DESCRIPTION_MAX_CHARS = 2_400;
const AGENT_JOB_MATCH_SUMMARY_MAX_CHARS = 220;

const ALLOWED_AGENT_JOB_STATUSES = new Set<string>(AGENT_LIST_JOBS_STATUS_VALUES);

export type AgentListJobsOptions = {
  query?: string;
  status?: string;
  limit?: number;
  offset?: number;
};

export type AgentGetJobOptions = {
  includeDescription?: boolean;
};

type JobLabel = { label?: string | null } | null | undefined;

type CanonicalJobRow = {
  id: string;
  JobTitle?: JobLabel;
  Company?: JobLabel;
  Location?: JobLabel;
  Status?: { label?: string | null; value?: string | null } | null;
  JobSource?: JobLabel;
  abCompat?: { uiStatus?: string | null } | null;
  salaryRange?: string | null;
  workplaceType?: string | null;
  jobType?: string | null;
  matchScore?: number | null;
  matchData?: string | null;
  createdAt?: Date | string | null;
  updatedAt?: Date | string | null;
  appliedDate?: Date | string | null;
  dueDate?: Date | string | null;
  deadlineOn?: string | null;
  deadlinePrecision?: string | null;
  description?: string | null;
  jobUrl?: string | null;
  // DEFECT-JOB-READ-PROJECTION: canonical jobs without a matching Legacy
  // lookup row (Location/JobSource table) carry their text directly on the
  // opportunity row. The fallback fields below ensure get_job/list_jobs
  // expose the real values and CAS watermarks match previewUpdateJobWrite.
  locationText?: string | null;
  sourceLabel?: string | null;
};

function labelOf(value: JobLabel): string | null {
  const text = value?.label?.trim();
  return text ? text : null;
}

function trimOrNull(value: string | null | undefined): string | null {
  const text = typeof value === "string" ? value.trim() : "";
  return text ? text : null;
}

function isoOf(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function truncateText(value: string | null | undefined, max: number): string | null {
  const flat = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  if (!flat) return null;
  return flat.length > max ? `${flat.slice(0, Math.max(1, max - 1)).trimEnd()}…` : flat;
}

function summarizeFastReasons(raw: string | null | undefined, max: number): string | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      const joined = parsed
        .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
        .slice(0, 3)
        .map((item) => item.trim())
        .join("; ");
      return truncateText(joined, max);
    }
  } catch {
    // Plain text reasons — fall through to bounded string.
  }
  return truncateText(trimmed, max);
}

function legacyMatchOf(job: CanonicalJobRow): AgentJobLatestMatch | null {
  if (typeof job.matchScore !== "number" || !Number.isFinite(job.matchScore)) {
    return null;
  }
  if (typeof job.matchData === "string" && job.matchData.trim()) {
    try {
      if (JSON.parse(job.matchData).analyzed === false) {
        return null;
      }
    } catch {
      // Malformed legacy matchData — treat score as analyzed.
    }
  }
  return {
    analysisType: "legacy",
    score: job.matchScore,
  };
}

async function loadLatestMatchesForJobs(
  userId: string,
  rows: CanonicalJobRow[],
  options: { family: "ab" | "legacy"; includeSummary: boolean },
): Promise<Map<string, AgentJobLatestMatch>> {
  const map = new Map<string, AgentJobLatestMatch>();
  if (rows.length === 0) return map;

  if (options.family === "legacy") {
    for (const row of rows) {
      const legacy = legacyMatchOf(row);
      if (legacy) map.set(row.id, legacy);
    }
    return map;
  }

  const ids = [...new Set(rows.map((r) => r.id))];
  const analyses = await prisma.matchAnalysis.findMany({
    where: {
      userId,
      jobOpportunityId: { in: ids },
      status: MATCH_ANALYSIS_STATUS.COMPLETED,
    },
    orderBy: [{ completedAt: "desc" }, { createdAt: "desc" }],
    select: {
      jobOpportunityId: true,
      analysisType: true,
      isStale: true,
      completedAt: true,
      createdAt: true,
      fastScreeningDetail: {
        select: {
          verdict: true,
          reasons: true,
        },
      },
      deepMatchDetail: {
        select: {
          overallScore: true,
          overallSummary: true,
        },
      },
    },
  });

  for (const row of analyses) {
    if (map.has(row.jobOpportunityId)) continue;
    const analyzedAt = isoOf(row.completedAt ?? row.createdAt);
    if (row.analysisType === MATCH_ANALYSIS_TYPE.DEEP_MATCH && row.deepMatchDetail) {
      const summary = options.includeSummary
        ? truncateText(row.deepMatchDetail.overallSummary, AGENT_JOB_MATCH_SUMMARY_MAX_CHARS)
        : null;
      map.set(row.jobOpportunityId, {
        analysisType: "deep_match",
        score: row.deepMatchDetail.overallScore ?? null,
        ...(summary ? { summary } : {}),
        isStale: row.isStale,
        analyzedAt,
      });
    } else if (
      row.analysisType === MATCH_ANALYSIS_TYPE.FAST_SCREENING &&
      row.fastScreeningDetail
    ) {
      const summary = options.includeSummary
        ? summarizeFastReasons(
            row.fastScreeningDetail.reasons,
            AGENT_JOB_MATCH_SUMMARY_MAX_CHARS,
          )
        : null;
      map.set(row.jobOpportunityId, {
        analysisType: "fast_screening",
        verdict: row.fastScreeningDetail.verdict,
        ...(summary ? { summary } : {}),
        isStale: row.isStale,
        analyzedAt,
      });
    }
  }

  return map;
}

function summaryOf(
  job: CanonicalJobRow,
  latestMatch?: AgentJobLatestMatch | null,
): AgentJobSummary {
  return {
    id: job.id,
    title: labelOf(job.JobTitle),
    company: labelOf(job.Company),
    // Always return the lowercase code value so the CAS watermark written by
    // get_job/list_jobs matches the deriveUiStatus() baseline used by
    // previewUpdateApplicationStatusWrite on the canonical path (DEFECT-CAS-STATUS-CASING).
    status: job.Status?.value?.trim() || job.Status?.label?.trim() || null,
    // DEFECT-JOB-READ-PROJECTION: fall back to the canonical free-text field
    // when no Legacy Location lookup row exists so the watermark value is
    // non-null and consistent with previewUpdateJobWrite's row.locationText.
    location: labelOf(job.Location) ?? trimOrNull(job.locationText),
    salaryRange: trimOrNull(job.salaryRange),
    workplaceType: trimOrNull(job.workplaceType),
    jobType: trimOrNull(job.jobType),
    // dueDate is the instant-carrier compat projection; the precision-aware
    // deadline lives in deadlineOn + the normalized deadlinePrecision.
    deadlineOn: job.deadlineOn ?? null,
    deadlinePrecision: jobDeadlinePrecision(job),
    ...(latestMatch ? { latestMatch } : {}),
    createdAt: isoOf(job.createdAt),
    updatedAt: isoOf(job.updatedAt),
  };
}

function detailOf(
  job: CanonicalJobRow,
  latestMatch: AgentJobLatestMatch | null | undefined,
  options: { includeDescription: boolean; maxDescriptionChars: number },
): AgentGetJobDetail {
  const full = job.description ?? "";
  const jobDescription = options.includeDescription
    ? full.slice(0, options.maxDescriptionChars)
    : "";
  return {
    ...summaryOf(job, latestMatch),
    // DEFECT-JOB-READ-PROJECTION: fall back to the canonical free-text field
    // when no Legacy JobSource lookup row exists.
    source: labelOf(job.JobSource) ?? trimOrNull(job.sourceLabel),
    jobUrl: job.jobUrl?.trim() || null,
    appliedDate: isoOf(job.appliedDate),
    dueDate: isoOf(job.dueDate),
    jobDescription,
    descriptionChars: jobDescription.length,
    descriptionTruncated: options.includeDescription
      ? jobDescription.length < full.length
      : full.length > 0,
  };
}

export async function listJobsForAgent(
  userId: string,
  options?: AgentListJobsOptions,
): Promise<AgentListJobsResult> {
  const limit =
    typeof options?.limit === "number" && Number.isFinite(options.limit)
      ? Math.min(AGENT_JOB_LIST_CAP, Math.max(1, Math.trunc(options.limit)))
      : AGENT_JOB_LIST_CAP;
  const offset =
    typeof options?.offset === "number" && Number.isFinite(options.offset)
      ? Math.max(0, Math.trunc(options.offset))
      : 0;
  const query = options?.query?.trim().slice(0, 200) || undefined;
  const rawStatus = options?.status?.trim().toLowerCase() || undefined;

  const { family } = await resolveJobsReadFamily(prisma);
  if (family === "blocked") {
    return { status: "unavailable", reason: CAREER_JOBS_UNAVAILABLE_MESSAGE };
  }

  // Archived / dismissed / unknown statuses are never readable by AI.
  if (rawStatus && !ALLOWED_AGENT_JOB_STATUSES.has(rawStatus)) {
    return {
      status: "ok",
      jobs: [],
      total: 0,
      truncated: false,
      offset,
      hasMore: false,
    };
  }

  const listed = await listJobs(prisma, userId, {
    skip: offset,
    take: limit,
    search: query,
    filter: rawStatus,
  });
  if (listed.blocked) {
    return { status: "unavailable", reason: listed.message };
  }

  const rows = listed.data as CanonicalJobRow[];
  const latestMatches = await loadLatestMatchesForJobs(userId, rows, {
    family,
    includeSummary: false,
  });
  const jobs = rows.map((job) => summaryOf(job, latestMatches.get(job.id)));
  const hasMore = offset + jobs.length < listed.total;
  return {
    status: "ok",
    jobs,
    total: listed.total,
    truncated: hasMore,
    offset,
    hasMore,
  };
}

export async function getJobForAgent(
  userId: string,
  jobId?: string,
  options?: AgentGetJobOptions,
): Promise<AgentGetJobResult> {
  const { family } = await resolveJobsReadFamily(prisma);
  if (family === "blocked") {
    return {
      status: "unavailable",
      reason: CAREER_JOBS_UNAVAILABLE_MESSAGE,
    };
  }
  if (!jobId) {
    return { status: "no_job" };
  }

  const loaded = await getJob(prisma, userId, jobId);
  if (loaded.blocked) {
    return { status: "unavailable", reason: loaded.message };
  }
  if (!loaded.job) return { status: "no_job" };

  const job = loaded.job as CanonicalJobRow;
  // Archived canonical jobs do not exist for AI: no details, no description.
  if (isArchivedCanonicalJobView(job)) return { status: "no_job" };

  const latestMatches = await loadLatestMatchesForJobs(userId, [job], {
    family,
    includeSummary: true,
  });
  const includeDescription = options?.includeDescription !== false;
  return {
    status: "ok",
    job: detailOf(job, latestMatches.get(job.id), {
      includeDescription,
      maxDescriptionChars: APP_CONSTANTS.AGENT_CHAT_RESUME_MAX_CHARS,
    }),
  };
}

export async function getJobsForAgent(
  userId: string,
  jobIds: readonly string[],
  options?: AgentGetJobOptions,
): Promise<AgentGetJobResult> {
  const { family } = await resolveJobsReadFamily(prisma);
  if (family === "blocked") {
    return {
      status: "unavailable",
      reason: CAREER_JOBS_UNAVAILABLE_MESSAGE,
    };
  }

  const uniqueIds = [
    ...new Set(
      jobIds
        .map((id) => (typeof id === "string" ? id.trim() : ""))
        .filter((id) => id.length > 0),
    ),
  ].slice(0, AGENT_JOB_BATCH_MAX);

  if (uniqueIds.length === 0) {
    return { status: "no_job" };
  }

  const loadedRows = await Promise.all(
    uniqueIds.map(async (id) => ({ id, result: await getJob(prisma, userId, id) })),
  );

  const visibleJobs: CanonicalJobRow[] = [];
  const missingJobIds: string[] = [];

  for (const entry of loadedRows) {
    if (entry.result.blocked) {
      return { status: "unavailable", reason: entry.result.message };
    }
    const job = entry.result.job as CanonicalJobRow | null;
    if (!job || isArchivedCanonicalJobView(job)) {
      missingJobIds.push(entry.id);
      continue;
    }
    visibleJobs.push(job);
  }

  if (visibleJobs.length === 0) {
    return { status: "no_job" };
  }

  const latestMatches = await loadLatestMatchesForJobs(userId, visibleJobs, {
    family,
    includeSummary: true,
  });
  const includeDescription = options?.includeDescription !== false;
  const jobs = visibleJobs.map((job) =>
    detailOf(job, latestMatches.get(job.id), {
      includeDescription,
      maxDescriptionChars: AGENT_JOB_BATCH_DESCRIPTION_MAX_CHARS,
    }),
  );

  return {
    status: "ok_batch",
    jobs,
    ...(missingJobIds.length > 0 ? { missingJobIds } : {}),
  };
}
