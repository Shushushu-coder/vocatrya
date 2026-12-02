import type { PrismaClient } from "@prisma/client";
import prisma from "@/lib/db";
import { resolveJobsReadFamily } from "@/lib/career/jobsReadDispatch";
import { PROCESS_STEP_CATEGORY } from "@/lib/career/identities";
import type {
  AgentInterviewRound,
  AgentListInterviewsResult,
} from "@/models/agent.model";

// Rounds only exist on the canonical (A+B) side: legacy Job rows have no
// process-step storage, so a non-AB family answers "unavailable" honestly
// rather than listing an empty canonical table the mode never writes.
const INTERVIEWS_UNAVAILABLE =
  "Interview records are only tracked in the new job-application mode.";

const MAX_REFLECTION_CHARS = 1500;
const MAX_ITEM_CHARS = 200;
const MAX_ITEMS = 8;
const MAX_NOTES_CHARS = 400;

export const AGENT_INTERVIEW_LIST_CAP = 20;

function truncate(value: string | null, max: number): string | null {
  if (!value) return null;
  const flat = value.replace(/\s+/g, " ").trim();
  if (!flat) return null;
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

// ApplicationInterviewDetail.structuredData is a JSON string column. Corrupt
// legacy content reads as absent rather than breaking the whole interview list.
function structuredDataObject(value: unknown): Record<string, unknown> | null {
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value) as unknown;
      return structuredDataObject(parsed);
    } catch {
      return null;
    }
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

// Prep points live under the reserved "prep" key of the detail's
// structuredData JSON bag — additive namespacing keeps any other key intact.
function readPrepPoints(structuredData: unknown): string[] | null {
  const object = structuredDataObject(structuredData);
  if (!object || !("prep" in object)) return null;
  const prep = object.prep;
  if (typeof prep !== "object" || prep === null) return null;
  const points = (prep as { points?: unknown }).points;
  if (!Array.isArray(points)) return null;
  const cleaned = points.filter(
    (p): p is string => typeof p === "string" && p.trim().length > 0,
  );
  return cleaned.length > 0 ? cleaned : null;
}

type StepRow = {
  id: string;
  applicationAttemptId: string;
  label: string;
  status: string;
  scheduledAt: Date | null;
  scheduledAtPrecision: string | null;
  scheduledAtZone: string | null;
  completedAt: Date | null;
  result: string | null;
  notes: string | null;
  interviewDetail: {
    interviewFormat: string | null;
    structuredData: unknown;
    reflectionText: string | null;
    reflectionCompletedAt: Date | null;
    reflectionItems: {
      questionText: string;
      answerNotes: string | null;
    }[];
  } | null;
};

function toRound(
  step: StepRow,
  job: { id: string; title: string | null; company: string | null },
): AgentInterviewRound {
  const detail = step.interviewDetail;
  const reflectionText = detail?.reflectionText ?? null;
  return {
    stepId: step.id,
    attemptId: step.applicationAttemptId,
    jobId: job.id,
    jobTitle: job.title,
    company: job.company,
    label: step.label,
    status: step.status,
    scheduledAt: step.scheduledAt ? step.scheduledAt.toISOString() : null,
    scheduledAtPrecision: step.scheduledAt ? step.scheduledAtPrecision : null,
    scheduledAtZone: step.scheduledAt ? step.scheduledAtZone : null,
    completedAt: step.completedAt ? step.completedAt.toISOString() : null,
    result: step.result,
    notes: truncate(step.notes, MAX_NOTES_CHARS),
    format: detail?.interviewFormat ?? null,
    prepPoints: readPrepPoints(detail?.structuredData),
    reflectionCompletedAt: detail?.reflectionCompletedAt
      ? detail.reflectionCompletedAt.toISOString()
      : null,
    reflectionItemCount: detail?.reflectionItems.length ?? 0,
    reflectionText: truncate(reflectionText, MAX_REFLECTION_CHARS),
    reflectionTruncated:
      typeof reflectionText === "string" &&
      reflectionText.length > MAX_REFLECTION_CHARS,
    reflectionItems: (detail?.reflectionItems ?? [])
      .slice(0, MAX_ITEMS)
      .map((item) => ({
        questionText: truncate(item.questionText, MAX_ITEM_CHARS) ?? "",
        answerNotes: truncate(item.answerNotes, MAX_ITEM_CHARS),
      })),
  };
}

const STEP_SELECT = {
  id: true,
  applicationAttemptId: true,
  label: true,
  status: true,
  scheduledAt: true,
  scheduledAtPrecision: true,
  scheduledAtZone: true,
  completedAt: true,
  result: true,
  notes: true,
  interviewDetail: {
    select: {
      interviewFormat: true,
      structuredData: true,
      reflectionText: true,
      reflectionCompletedAt: true,
      reflectionItems: {
        orderBy: { sortOrder: "asc" as const },
        select: { questionText: true, answerNotes: true },
      },
    },
  },
} as const;

export async function listInterviewsForAgent(
  userId: string,
  options: { jobId?: string; limit?: number } = {},
  db?: PrismaClient,
): Promise<AgentListInterviewsResult> {
  const database = db ?? prisma;
  const { family } = await resolveJobsReadFamily(database);
  if (family !== "ab") {
    return { status: "unavailable", reason: INTERVIEWS_UNAVAILABLE };
  }

  const limit = Math.min(
    Math.max(Math.floor(options.limit ?? 10), 1),
    AGENT_INTERVIEW_LIST_CAP,
  );

  if (options.jobId) {
    // Archive boundary (D6): an archived job reads as absent to the agent —
    // the same nonexistence list_jobs applies.
    const opportunity = await database.jobOpportunity.findFirst({
      where: { id: options.jobId, userId, archivedAt: null },
      select: {
        id: true,
        title: true,
        company: { select: { label: true } },
      },
    });
    if (!opportunity) return { status: "no_job" };
    const steps = await database.applicationProcessStep.findMany({
      where: {
        category: PROCESS_STEP_CATEGORY.INTERVIEW,
        applicationAttempt: {
          userId,
          jobOpportunityId: opportunity.id,
          archivedAt: null,
        },
      },
      orderBy: [{ scheduledAt: "asc" }, { createdAt: "asc" }],
      take: limit,
      select: STEP_SELECT,
    });
    const job = {
      id: opportunity.id,
      title: opportunity.title ?? null,
      company: opportunity.company?.label ?? null,
    };
    const total = await database.applicationProcessStep.count({
      where: {
        category: PROCESS_STEP_CATEGORY.INTERVIEW,
        applicationAttempt: {
          userId,
          jobOpportunityId: opportunity.id,
          archivedAt: null,
        },
      },
    });
    return {
      status: "ok",
      jobId: opportunity.id,
      jobTitle: job.title,
      company: job.company,
      interviews: steps.map((step) => toRound(step as StepRow, job)),
      total,
      truncated: total > steps.length,
    };
  }

  const unscopedWhere = {
    category: PROCESS_STEP_CATEGORY.INTERVIEW,
    applicationAttempt: {
      userId,
      archivedAt: null,
      jobOpportunity: { archivedAt: null },
    },
  } as const;
  const steps = await database.applicationProcessStep.findMany({
    where: unscopedWhere,
    orderBy: [{ scheduledAt: "desc" }, { createdAt: "desc" }],
    take: limit,
    select: {
      ...STEP_SELECT,
      applicationAttempt: {
        select: {
          jobOpportunity: {
            select: {
              id: true,
              title: true,
              company: { select: { label: true } },
            },
          },
        },
      },
    },
  });
  const total = await database.applicationProcessStep.count({
    where: unscopedWhere,
  });
  return {
    status: "ok",
    jobId: null,
    interviews: steps.map((step) => {
      const opportunity = step.applicationAttempt.jobOpportunity;
      return toRound(step as StepRow, {
        id: opportunity.id,
        title: opportunity.title ?? null,
        company: opportunity.company?.label ?? null,
      });
    }),
    total,
    truncated: total > steps.length,
  };
}
