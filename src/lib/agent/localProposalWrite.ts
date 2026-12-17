import "server-only";

import type { Prisma, PrismaClient } from "@prisma/client";
import type { LanguageModel, UIMessageStreamWriter } from "ai";
import prisma from "@/lib/db";
import { APP_CONSTANTS } from "@/lib/constants";
import { hashCanonical } from "@/lib/career/hash";
import { createAgentOpportunityInTransaction } from "@/lib/career/createAgentOpportunity";
import { assertLegacyCareerWriteAllowed } from "@/lib/career/writeGuard";
import {
  MATCH_ANALYSIS_TYPE,
  RESUME_VERSION_STATUS,
} from "@/lib/career/identities";
import { isFreshNativeFullSurface } from "@/lib/career/freshSurfacePolicy";
import { resolveCareerRuntimeMode } from "@/lib/career/runtimeMode";
import { runFastScreening } from "@/lib/career/fastScreening";
import {
  FAST_SCREENING_ERROR_CODES,
  type FastScreeningSource,
} from "@/lib/career/fastScreeningContract";
import { MatchAnalysisService } from "@/lib/career/matchAnalysisService";
import { listAbResumeChoices } from "@/lib/career/resumeReadDispatch";
import { createJobFromNames, renderJobDescription } from "@/lib/jobs/createJobFromNames";
import { updateAgentJob } from "@/lib/jobs/updateAgentJob";
import { updateAgentLegacyApplicationStatus } from "@/lib/jobs/updateAgentApplicationStatus";
import { updateAgentOpportunityInTransaction } from "@/lib/career/updateAgentOpportunity";
import { updateAgentApplicationStatusInTransaction } from "@/lib/career/updateAgentApplicationStatus";
import { saveMatchInTransaction } from "@/lib/jobs/generatedResults";
import { JobResolutionError } from "@/lib/jobs/resolve";
import { CareerRuntimeError } from "@/lib/career/errors";
import { applyTodayPlanWriteInTx } from "@/lib/todayPlan/service";
import {
  executeQuestionsWrite,
  validateQuestionsWriteInput,
} from "@/lib/agent/questionWrite";
import {
  executeDeckWrite,
  validateDeckWriteInput,
  type AgentDeckWriteResult,
} from "@/lib/agent/deckWrite";
import { getUserTimeZone } from "@/lib/userSettings/timeZone.server";
import type { ExecuteAIConnectionTextDeps } from "@/lib/ai/execution";
import { createAccountRuntimeLanguageModel } from "./accountLanguageModel";
import { selectAbResume } from "./resumeLookup";
import { mapAgentInput as mapTodayPlanAgentInput } from "./tools/todayPlan";
import { buildReviewResumeTool } from "./tools/reviewResume";
import { buildMatchJobTool } from "./tools/matchJob";
import {
  AgentAddJobParseSchema,
  AgentAddJobSchema,
  AgentAutomationWriteSchema,
  AgentCanonicalMatchJobSchema,
  AgentInterviewWriteSchema,
  AgentJobNoteWriteSchema,
  AgentMatchJobSchema,
  AgentReminderWriteSchema,
  AgentResumeVariantWriteSchema,
  AgentSaveContactSchema,
  AgentTaskWriteSchema,
  AgentTodayPlanSchema,
  AgentUpdateApplicationProfileSchema,
  AgentUpdateApplicationStatusParseSchema,
  AgentUpdateApplicationStatusSchema,
  AgentUpdateJobParseSchema,
  AgentUpdateJobSchema,
} from "@/models/agent.schema";
import {
  executeAutomationWrite,
  executeJobNoteWrite,
  executeReminderWrite,
  executeResumeVariantWrite,
  executeSaveContact,
  executeTaskWrite,
  executeUpdateApplicationProfile,
} from "@/lib/agent/businessP1P2";
import type {
  AgentAddJobResult,
  AgentCanonicalMatchJobResult,
  AgentMatchJobResult,
  AgentQuestionsWriteResult,
  AgentReviewResumeResult,
  AgentTodayPlanWriteResult,
  AgentUpdateApplicationStatusResult,
  AgentUpdateJobResult,
} from "@/models/agent.model";
import { log } from "@/lib/telemetry";
import {
  previewTaskWrite,
  previewUpdateApplicationProfileWrite,
  previewUpdateApplicationStatusWrite,
  previewUpdateJobWrite,
} from "./writeDiffPreview.server";
import { stripFieldEvidence } from "./beforeWriteVerify";
import type { AgentConversationContextV1 } from "./conversationContext";

/**
 * Local business write tools that can cross the durable AgentOperationProposal
 * boundary (e.g. from the Codex native MCP bridge when user approval is needed).
 *
 * Unlike Notion/Feishu detached writes, these mutate Vocatrya's own SQLite
 * tables, so they carry no external workspace/app binding — instead their
 * materialJson pins the runtime mode/context active at proposal time.
 */
export const LOCAL_PROPOSAL_WRITE_TOOLS = [
  "add_job",
  "questions_write",
  "update_job",
  "update_application_status",
  "today_plan",
  "match_job",
  "interview_write",
  "task_write",
  "job_note_write",
  "reminder_write",
  "save_contact",
  "update_application_profile",
  "resume_variant_write",
  "automation_write",
  "deck_write",
] as const;

export type LocalProposalWriteToolName =
  (typeof LOCAL_PROPOSAL_WRITE_TOOLS)[number];

const LOCAL_PROPOSAL_WRITE_SET = new Set<string>(LOCAL_PROPOSAL_WRITE_TOOLS);

export function isLocalProposalWriteTool(
  name: string,
): name is LocalProposalWriteToolName {
  return LOCAL_PROPOSAL_WRITE_SET.has(name);
}

export function localProposalInputHash(input: Record<string, unknown>): string {
  return hashCanonical(input);
}

export type LocalProposalMaterial = {
  canonicalJobs?: boolean;
  freshNativeFull?: boolean;
  pageJobId?: string | null;
  connectionId?: string | null;
  model?: string | null;
  provider?: string | null;
  /** AWR-S1: proposal-frozen original-value version basis for writes that
   * verify waiting-period drift at execution time (questions_write today). */
  awgOriginalVersions?: Record<string, { hash: string; length: number } | null>;
};

export function validateLocalProposalInput(
  toolName: LocalProposalWriteToolName,
  rawInput: unknown,
  material: LocalProposalMaterial = {},
):
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; error: string } {
  // fieldEvidence is a verification-side aid only. Proposals, hashes, edit
  // commits, and every business executor see the same stripped write input.
  const raw = stripFieldEvidence(rawInput);
  switch (toolName) {
    case "add_job": {
      const canonical = material.canonicalJobs === true;
      if (!canonical && raw && typeof raw === "object" && "deadlineOn" in raw) {
        return {
          ok: false,
          error:
            "deadlineOn is not supported in this mode. Only an explicitly supplied dueDate instant with an offset is supported.",
        };
      }
      if (
        raw &&
        typeof raw === "object" &&
        !Array.isArray(raw) &&
        (("jobDescriptionStart" in raw && (raw as Record<string, unknown>).jobDescriptionStart) ||
          ("jobDescriptionEnd" in raw && (raw as Record<string, unknown>).jobDescriptionEnd)) &&
        !(raw as Record<string, unknown>).jobDescription
      ) {
        return {
          ok: false,
          error:
            "jobDescriptionStart/jobDescriptionEnd anchors are not supported on this path; pass jobDescription verbatim directly.",
        };
      }
      const sanitizedRaw =
        raw && typeof raw === "object" && !Array.isArray(raw)
          ? (() => {
              const { jobDescriptionStart: _s, jobDescriptionEnd: _e, ...rest } =
                raw as Record<string, unknown>;
              return rest;
            })()
          : raw;
      // Validate full parse rules (including date formats & mutual exclusion)
      // while returning the pre-transform JSON-safe object so inputHash stays
      // identical before and after JSON serialization.
      const fullParsed = AgentAddJobParseSchema.safeParse(sanitizedRaw ?? {});
      if (!fullParsed.success) {
        return {
          ok: false,
          error: fullParsed.error.issues
            .map((i) => `${i.path.join(".") || "input"}: ${i.message}`)
            .join("; "),
        };
      }
      const jsonParsed = (
        canonical
          ? AgentAddJobSchema
          : AgentAddJobSchema.omit({ deadlineOn: true })
      ).safeParse(sanitizedRaw ?? {});
      if (!jsonParsed.success) {
        return {
          ok: false,
          error: jsonParsed.error.issues
            .map((i) => `${i.path.join(".") || "input"}: ${i.message}`)
            .join("; "),
        };
      }
      if (!canonical && !fullParsed.data.jobDescription) {
        return {
          ok: false,
          error:
            "No job description was supplied. Provide jobDescription verbatim before adding the job.",
        };
      }
      if (
        canonical &&
        (!fullParsed.data.company?.trim() || !fullParsed.data.jobTitle?.trim())
      ) {
        return {
          ok: false,
          error: "company and jobTitle are required to add a job.",
        };
      }
      return { ok: true, data: jsonParsed.data as Record<string, unknown> };
    }
    case "questions_write": {
      const validated = validateQuestionsWriteInput(raw ?? {});
      if (!validated.ok) return { ok: false, error: validated.error };
      return { ok: true, data: validated.data as Record<string, unknown> };
    }
    case "deck_write": {
      const validated = validateDeckWriteInput(raw ?? {});
      if (!validated.ok) return { ok: false, error: validated.error };
      return { ok: true, data: validated.data as Record<string, unknown> };
    }
    case "update_job": {
      const canonical = material.canonicalJobs === true;
      if (!canonical && raw && typeof raw === "object" && "deadlineOn" in raw) {
        return {
          ok: false,
          error:
            "deadlineOn is not supported in this mode. Pass dueDate only when the user gave an exact instant.",
        };
      }
      const fullParsed = AgentUpdateJobParseSchema.safeParse(raw ?? {});
      if (!fullParsed.success) {
        return {
          ok: false,
          error: fullParsed.error.issues
            .map((i) => `${i.path.join(".") || "input"}: ${i.message}`)
            .join("; "),
        };
      }
      const jsonParsed = (
        canonical ? AgentUpdateJobSchema : AgentUpdateJobSchema.omit({ deadlineOn: true })
      ).safeParse(raw ?? {});
      if (!jsonParsed.success) {
        return {
          ok: false,
          error: jsonParsed.error.issues
            .map((i) => `${i.path.join(".") || "input"}: ${i.message}`)
            .join("; "),
        };
      }
      return { ok: true, data: jsonParsed.data as Record<string, unknown> };
    }
    case "update_application_status": {
      const fullParsed = AgentUpdateApplicationStatusParseSchema.safeParse(raw ?? {});
      if (!fullParsed.success) {
        return {
          ok: false,
          error: fullParsed.error.issues
            .map((i) => `${i.path.join(".") || "input"}: ${i.message}`)
            .join("; "),
        };
      }
      const jsonParsed = AgentUpdateApplicationStatusSchema.safeParse(raw ?? {});
      if (!jsonParsed.success) {
        return {
          ok: false,
          error: jsonParsed.error.issues
            .map((i) => `${i.path.join(".") || "input"}: ${i.message}`)
            .join("; "),
        };
      }
      return { ok: true, data: jsonParsed.data as Record<string, unknown> };
    }
    case "today_plan": {
      const parsed = AgentTodayPlanSchema.safeParse(raw ?? {});
      if (!parsed.success) {
        return {
          ok: false,
          error: parsed.error.issues
            .map((i) => `${i.path.join(".") || "input"}: ${i.message}`)
            .join("; "),
        };
      }
      const mapped = mapTodayPlanAgentInput(parsed.data);
      if ("error" in mapped) {
        return { ok: false, error: mapped.error };
      }
      return { ok: true, data: parsed.data as Record<string, unknown> };
    }
    case "match_job": {
      const schema = material.freshNativeFull
        ? AgentCanonicalMatchJobSchema
        : AgentMatchJobSchema;
      const parsed = schema.safeParse(raw ?? {});
      if (!parsed.success) {
        return {
          ok: false,
          error: parsed.error.issues
            .map((i) => `${i.path.join(".") || "input"}: ${i.message}`)
            .join("; "),
        };
      }
      return { ok: true, data: parsed.data as Record<string, unknown> };
    }
    case "interview_write": {
      const parsed = AgentInterviewWriteSchema.safeParse(raw ?? {});
      if (!parsed.success) {
        return {
          ok: false,
          error: parsed.error.issues
            .map((i) => `${i.path.join(".") || "input"}: ${i.message}`)
            .join("; "),
        };
      }
      const data = parsed.data;
      const text = (v: unknown) => typeof v === "string" && v.trim().length > 0;
      switch (data.action) {
        case "upsert_round":
          if (!text(data.stepId) && !text(data.jobId) && !text(material.pageJobId)) {
            return { ok: false, error: "upsert_round needs a stepId to update or a jobId to create" };
          }
          if (!text(data.stepId) && !text(data.label)) {
            return { ok: false, error: "upsert_round needs a label to create a new round" };
          }
          break;
        case "save_prep":
          if (!text(data.stepId)) return { ok: false, error: "save_prep needs a stepId" };
          if (!Array.isArray(data.prepPoints)) {
            return { ok: false, error: "save_prep needs prepPoints (an empty array clears them)" };
          }
          break;
        case "save_reflection":
          if (!text(data.stepId)) return { ok: false, error: "save_reflection needs a stepId" };
          if (
            data.reflectionText === undefined &&
            data.reflectionItems === undefined &&
            data.reflectionCompleted === undefined
          ) {
            return { ok: false, error: "save_reflection needs reflectionText, reflectionItems, or reflectionCompleted" };
          }
          break;
      }
      return { ok: true, data: data as Record<string, unknown> };
    }
    case "task_write":
    case "job_note_write":
    case "reminder_write":
    case "save_contact":
    case "update_application_profile":
    case "resume_variant_write":
    case "automation_write": {
      const schema =
        toolName === "task_write" ? AgentTaskWriteSchema
          : toolName === "job_note_write" ? AgentJobNoteWriteSchema
            : toolName === "reminder_write" ? AgentReminderWriteSchema
              : toolName === "save_contact" ? AgentSaveContactSchema
                : toolName === "update_application_profile" ? AgentUpdateApplicationProfileSchema
                  : toolName === "resume_variant_write" ? AgentResumeVariantWriteSchema
                    : AgentAutomationWriteSchema;
      const parsed = schema.safeParse(raw ?? {});
      if (!parsed.success) {
        return {
          ok: false,
          error: parsed.error.issues
            .map((i) => `${i.path.join(".") || "input"}: ${i.message}`)
            .join("; "),
        };
      }
      return { ok: true, data: parsed.data as Record<string, unknown> };
    }
  }
}

export function localProposalSummaryOf(
  toolName: string,
  input: Record<string, unknown>,
): { target?: string; content?: string } {
  switch (toolName) {
    case "add_job": {
      const company =
        typeof input.company === "string" ? input.company.trim() : "";
      const title =
        typeof input.jobTitle === "string" ? input.jobTitle.trim() : "";
      const target = [company, title].filter(Boolean).join(" · ") || undefined;
      const meta = [input.location, input.salaryRange]
        .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
        .join(" · ");
      return { target, content: meta || undefined };
    }
    case "questions_write": {
      if (input.action === "update") {
        const fields = ["question", "answer", "tags"].filter(
          (field) => input[field] !== undefined,
        );
        return {
          target:
            typeof input.questionId === "string" && input.questionId.trim()
              ? `update question ${input.questionId}`
              : "update question",
          content: fields.length > 0 ? `fields: ${fields.join(", ")}` : undefined,
        };
      }
      const items = Array.isArray(input.items) ? input.items : [];
      const questions = items
        .map((item) =>
          item && typeof item === "object" && typeof (item as { question?: unknown }).question === "string"
            ? ((item as { question: string }).question.trim())
            : "",
        )
        .filter(Boolean)
        .slice(0, 4);
      return {
        target: `create ${items.length} question${items.length === 1 ? "" : "s"}`,
        content: questions.length > 0 ? questions.join(" / ").slice(0, 200) : undefined,
      };
    }
    case "deck_write": {
      if (input.action === "create") {
        const slides = Array.isArray(input.slides) ? input.slides.length : 0;
        return {
          target: typeof input.title === "string" && input.title.trim()
            ? input.title.trim().slice(0, 160)
            : "create deck",
          content: [
            typeof input.category === "string" ? input.category : "",
            slides > 0 ? `${slides} slide${slides === 1 ? "" : "s"}` : "",
          ].filter(Boolean).join(" · ") || undefined,
        };
      }
      const fields = ["title", "category", "themeId", "slides", "slide"].filter(
        (field) => input[field] !== undefined,
      );
      return {
        target: typeof input.deckId === "string" && input.deckId.trim()
          ? `update deck ${input.deckId}`
          : "update deck",
        content: fields.length > 0 ? `fields: ${fields.join(", ")}` : undefined,
      };
    }
    case "update_job": {
      const fields = [
        "company",
        "jobTitle",
        "jobDescription",
        "location",
        "source",
        "jobType",
        "workplaceType",
        "jobUrl",
        "salaryRange",
        "dueDate",
        "deadlineOn",
      ].filter((field) => input[field] !== undefined);
      const company = typeof input.company === "string" ? input.company.trim() : "";
      const title = typeof input.jobTitle === "string" ? input.jobTitle.trim() : "";
      return {
        target: [company, title].filter(Boolean).join(" · ") || undefined,
        content: fields.length > 0 ? `fields: ${fields.join(", ")}`.slice(0, 200) : undefined,
      };
    }
    case "update_application_status": {
      const status = typeof input.status === "string" ? input.status : undefined;
      const step = input.step && typeof input.step === "object"
        ? (input.step as { label?: unknown }).label
        : undefined;
      return {
        target: status,
        content: typeof step === "string" && step.trim() ? step.trim().slice(0, 200) : undefined,
      };
    }
    case "today_plan": {
      const target = input.target === "tomorrow" ? "tomorrow" : "today";
      const items = Array.isArray(input.items)
        ? input.items
            .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
            .slice(0, 6)
        : [];
      return {
        target,
        content: items.length > 0 ? items.join(" / ").slice(0, 200) : undefined,
      };
    }
    case "match_job": {
      const resumeTitle =
        typeof input.resumeTitle === "string" && input.resumeTitle.trim()
          ? input.resumeTitle.trim()
          : undefined;
      return { target: resumeTitle ?? "career-profile" };
    }
    case "interview_write": {
      const label =
        typeof input.label === "string" && input.label.trim()
          ? input.label.trim()
          : undefined;
      const target =
        input.action === "upsert_round"
          ? (label ?? "interview round")
          : input.action === "save_prep"
            ? "interview prep"
            : "interview reflection";
      const parts: string[] = [];
      if (typeof input.scheduledDate === "string") {
        parts.push(input.scheduledDate);
      }
      if (typeof input.status === "string") parts.push(input.status);
      if (Array.isArray(input.prepPoints) && input.prepPoints.length > 0) {
        parts.push(
          input.prepPoints
            .filter((v): v is string => typeof v === "string")
            .slice(0, 4)
            .join(" / "),
        );
      }
      if (typeof input.reflectionText === "string" && input.reflectionText.trim()) {
        parts.push(input.reflectionText.trim().slice(0, 120));
      }
      return { target, content: parts.join(" · ").slice(0, 200) || undefined };
    }
    case "task_write":
      return {
        target: typeof input.title === "string" ? input.title.slice(0, 160) : input.action === "create" ? "task" : `task ${String(input.taskId ?? "")}`,
        content: `action: ${String(input.action)}`,
      };
    case "job_note_write":
      return {
        target: input.action === "update" ? "update job note" : "add job note",
        content: typeof input.content === "string" ? input.content.slice(0, 200) : undefined,
      };
    case "reminder_write":
      return {
        target: typeof input.title === "string" ? input.title.slice(0, 160) : `reminder ${String(input.reminderId ?? "")}`,
        content: typeof input.remindAt === "string" ? input.remindAt : `action: ${String(input.action)}`,
      };
    case "save_contact":
      return {
        target: typeof input.name === "string" ? input.name.slice(0, 160) : `contact ${String(input.contactId ?? "")}`,
        content: typeof input.companyName === "string" ? input.companyName.slice(0, 200) : undefined,
      };
    case "update_application_profile":
      return {
        target: String(input.section ?? "application profile"),
        content: typeof input.title === "string" ? input.title.slice(0, 200) : undefined,
      };
    case "resume_variant_write":
      return {
        target: typeof input.name === "string" ? input.name.slice(0, 160) : `variant ${String(input.variantId ?? "")}`,
        content: `action: ${String(input.action)}`,
      };
    case "automation_write":
      return {
        target: typeof input.name === "string" ? input.name.slice(0, 160) : `automation ${String(input.automationId ?? "")}`,
        content: `action: ${String(input.action)}`,
      };
    default:
      return {};
  }
}

const NOOP_WRITER: UIMessageStreamWriter = {
  write: () => {},
  merge: () => {},
  onError: () => {},
};

/**
 * Shared direct / approved executor for `add_job`. Runs inside the supplied
 * PrismaClient transaction so isolated test DBs work without global state.
 */
export async function executeAddJobWrite(input: {
  userId: string;
  rawInput: unknown;
  canonicalJobs: boolean;
  toolCallId?: string;
  db?: PrismaClient;
}): Promise<AgentAddJobResult> {
  const db = input.db ?? prisma;
  const canonical = input.canonicalJobs === true;
  if (
    !canonical &&
    input.rawInput &&
    typeof input.rawInput === "object" &&
    "deadlineOn" in input.rawInput
  ) {
    return {
      created: false,
      resolutions: [],
      validationError:
        "deadlineOn is not supported in this mode. Only an explicitly supplied dueDate instant with an offset is supported.",
    };
  }
  const parsed = AgentAddJobParseSchema.safeParse(input.rawInput ?? {});
  if (!parsed.success) {
    return {
      created: false,
      resolutions: [],
      validationError: parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`)
        .join("; "),
    };
  }
  const data = parsed.data;
  const jobDescription = data.jobDescription;
  if (!canonical && !jobDescription) {
    return {
      created: false,
      resolutions: [],
      validationError:
        "No job description was supplied. Provide jobDescription verbatim before adding the job.",
    };
  }
  const renderedDescription = canonical
    ? undefined
    : renderJobDescription(jobDescription as string);
  try {
    return await db.$transaction(async (tx: Prisma.TransactionClient) => {
      if (canonical) {
        const result = await createAgentOpportunityInTransaction(
          tx,
          {
            company: data.company,
            jobTitle: data.jobTitle,
            jobDescription,
            location: data.location,
            source: data.source,
            jobType: data.jobType,
            workplaceType: data.workplaceType,
            dueDate: data.dueDate,
            deadlineOn: data.deadlineOn,
            jobUrl: data.jobUrl,
            salaryRange: data.salaryRange,
            toolCallId: input.toolCallId,
          },
          input.userId,
        );
        return {
          created: true,
          jobId: result.jobOpportunityId,
          jobOpportunityId: result.jobOpportunityId,
          company: result.company,
          title: result.title,
          resolutions: result.resolutions,
          descriptionSource: jobDescription ? ("model" as const) : undefined,
          descriptionChars: jobDescription ? jobDescription.length : undefined,
        };
      }
      const result = await createJobFromNames(
        {
          ...data,
          jobDescription: jobDescription as string,
          createdVia: APP_CONSTANTS.AGENT_CHAT_CREATED_VIA,
        },
        input.userId,
        tx,
        renderedDescription,
      );
      return {
        created: result.created,
        jobId: result.jobId,
        duplicateOf: result.duplicateOf,
        resolutions: result.resolutions,
        descriptionSource: "model" as const,
        descriptionChars: (jobDescription as string).length,
        descriptionCompleteness: result.descriptionCompleteness,
      };
    });
  } catch (error) {
    log.error("[native-mcp] add_job write failed", {
      error:
        error instanceof JobResolutionError
          ? error.message
          : error instanceof Error
            ? error.name
            : "error",
    });
    if (error instanceof JobResolutionError) {
      return { created: false, resolutions: [], validationError: error.message };
    }
    return {
      created: false,
      resolutions: [],
      validationError: "Saving the job failed. Try again, or add it from the Jobs page.",
    };
  }
}

/**
 * Shared approved executor for `questions_write`. Batch create intentionally
 * reports per-item outcomes rather than forcing the whole batch into one
 * all-or-nothing transaction; the in-app path still checkpoints receipt and
 * write atomically around this executor.
 */
export async function executeQuestionsWriteOperation(input: {
  userId: string;
  rawInput: unknown;
  db?: PrismaClient;
  /** Proposal-frozen original-value versions from the durable material, when
   * the freeze captured them. */
  expectedOriginals?: Record<string, { hash: string; length: number } | null> | null;
}): Promise<AgentQuestionsWriteResult> {
  return executeQuestionsWrite({
    userId: input.userId,
    rawInput: input.rawInput,
    ...(input.db ? { db: input.db } : {}),
    expectedOriginals: input.expectedOriginals ?? null,
  });
}

/**
 * Shared approved executor for `deck_write` (DECK-STUDIO-S3). The durable
 * proposal material carries the freeze-time original-value versions; the
 * executor re-verifies them against the live row so a canvas edit during the
 * approval wait settles as a truthful stale-write conflict, never an
 * overwrite. Archive isolation is physical at the query layer — an archived
 * deck reads exactly like a missing one.
 */
export async function executeDeckWriteOperation(input: {
  userId: string;
  rawInput: unknown;
  db?: PrismaClient;
  /** Proposal-frozen original-value versions from the durable material, when
   * the freeze captured them. */
  expectedOriginals?: Record<string, { hash: string; length: number } | null> | null;
}): Promise<AgentDeckWriteResult> {
  return executeDeckWrite({
    userId: input.userId,
    rawInput: input.rawInput,
    ...(input.db ? { db: input.db } : {}),
    expectedOriginals: input.expectedOriginals ?? null,
  });
}

/** Shared approved executor for `update_job`. */
export async function executeUpdateJobWrite(input: {
  userId: string;
  pageJobId?: string | null;
  rawInput: unknown;
  canonicalJobs: boolean;
  db?: PrismaClient;
  observedEntityState?: AgentConversationContextV1["observedEntityState"];
}): Promise<AgentUpdateJobResult> {
  const db = input.db ?? prisma;
  const canonical = input.canonicalJobs === true;
  if (!canonical && input.rawInput && typeof input.rawInput === "object" && "deadlineOn" in input.rawInput) {
    return { updated: false, validationError: "deadlineOn is not supported in this mode." };
  }
  const rawInput = (input.rawInput ?? {}) as Record<string, unknown>;
  const writePreview = await previewUpdateJobWrite({
    userId: input.userId,
    pageJobId: input.pageJobId,
    rawInput,
    canonicalJobs: canonical,
    db,
    observedEntityState: input.observedEntityState,
  });
  const previewJobId = typeof rawInput.jobId === "string" && rawInput.jobId.trim() ? rawInput.jobId.trim() : input.pageJobId ?? undefined;
  if (writePreview.noChanges) {
    return {
      updated: true,
      ...(previewJobId ? { jobId: previewJobId, ...(canonical ? { jobOpportunityId: previewJobId } : {}) } : {}),
      changedFields: [],
      noChanges: true,
      fieldDiffs: [],
    };
  }
  const parsed = AgentUpdateJobParseSchema.safeParse(writePreview.input);
  if (!parsed.success) {
    return {
      updated: false,
      validationError: parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`)
        .join("; "),
    };
  }
  const data = parsed.data;
  const jobId = data.jobId?.trim() || input.pageJobId || undefined;
  if (!jobId) {
    return { updated: false, validationError: "No job was specified, and no job is open on the current page." };
  }
  try {
    return await db.$transaction(async (tx) => {
      const outcome = canonical
        ? await updateAgentOpportunityInTransaction(tx, jobId, data, input.userId)
        : await updateAgentJob(jobId, data, input.userId, tx);
      const id = "jobOpportunityId" in outcome ? outcome.jobOpportunityId : outcome.jobId;
      if (outcome.kind === "not_found") {
        return { updated: false, jobId: id, validationError: "That job is not available to this assistant." };
      }
      if (outcome.kind === "archived") {
        return { updated: false, jobId: id, archived: true, validationError: "That job is archived and cannot be updated." };
      }
      return {
        updated: true,
        jobId: id,
        ...(canonical ? { jobOpportunityId: id } : {}),
        ...("company" in outcome ? { company: outcome.company, title: outcome.title } : {}),
        changedFields: outcome.kind === "updated" ? outcome.changedFields : [],
        noChanges: outcome.kind === "unchanged",
        fieldDiffs: writePreview.fieldDiffs,
        resolutions: outcome.kind === "updated" ? outcome.resolutions : [],
      };
    });
  } catch (error) {
    if (error instanceof JobResolutionError) return { updated: false, validationError: error.message };
    if (error instanceof CareerRuntimeError && error.code === "OPPORTUNITY_ARCHIVED") {
      return { updated: false, jobId, archived: true, validationError: "That job is archived and cannot be updated." };
    }
    log.error("[native-mcp] update_job write failed", { error: error instanceof Error ? error.name : "error" });
    return { updated: false, validationError: "Updating the job failed. Try again, or edit it from the Jobs page." };
  }
}

/** Shared approved executor for `update_application_status`. */
export async function executeUpdateApplicationStatusWrite(input: {
  userId: string;
  pageJobId?: string | null;
  rawInput: unknown;
  canonicalJobs: boolean;
  db?: PrismaClient;
  observedEntityState?: AgentConversationContextV1["observedEntityState"];
}): Promise<AgentUpdateApplicationStatusResult> {
  const db = input.db ?? prisma;
  const rawInput = (input.rawInput ?? {}) as Record<string, unknown>;
  const writePreview = await previewUpdateApplicationStatusWrite({
    userId: input.userId,
    pageJobId: input.pageJobId,
    rawInput,
    canonicalJobs: input.canonicalJobs === true,
    db,
    observedEntityState: input.observedEntityState,
  });
  const previewJobId = typeof rawInput.jobId === "string" && rawInput.jobId.trim() ? rawInput.jobId.trim() : input.pageJobId ?? undefined;
  if (writePreview.noChanges) {
    return {
      updated: true,
      ...(previewJobId ? { jobId: previewJobId } : {}),
      noChanges: true,
      changedFields: [],
      replayed: true,
      fieldDiffs: [],
    };
  }
  const parsed = AgentUpdateApplicationStatusParseSchema.safeParse(writePreview.input);
  if (!parsed.success) {
    return {
      updated: false,
      validationError: parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`)
        .join("; "),
    };
  }
  const data = parsed.data;
  const jobId = data.jobId?.trim() || input.pageJobId || undefined;
  if (!jobId) {
    return { updated: false, validationError: "No job was specified, and no job is open on the current page." };
  }
  try {
    return await db.$transaction(async (tx) => {
      const outcome = input.canonicalJobs
        ? await updateAgentApplicationStatusInTransaction(tx, jobId, data, input.userId)
        : await updateAgentLegacyApplicationStatus(jobId, data, input.userId, tx);
      const id = "jobOpportunityId" in outcome ? outcome.jobOpportunityId : outcome.jobId;
      if (outcome.kind === "not_found") {
        return { updated: false, jobId: id, validationError: "That job is not available to this assistant." };
      }
      if (outcome.kind === "archived") {
        return { updated: false, jobId: id, archived: true, validationError: "That job is archived and cannot be updated." };
      }
      if (outcome.kind === "unavailable") {
        return { updated: false, jobId: id, unavailable: outcome.reason, validationError: outcome.reason };
      }
      const noChanges = outcome.kind === "unchanged";
      const step = "step" in outcome ? outcome.step : undefined;
      return {
        updated: true,
        jobId: id,
        status: outcome.status,
        appliedDate: outcome.appliedDate ?? undefined,
        stepId: step?.id,
        stepLabel: step?.label,
        stepResult: step?.result ?? null,
        stepCreated: step?.created,
        noChanges,
        replayed: noChanges,
        fieldDiffs: writePreview.fieldDiffs,
      };
    });
  } catch (error) {
    if (error instanceof CareerRuntimeError && error.code === "OPPORTUNITY_ARCHIVED") {
      return { updated: false, jobId, archived: true, validationError: "That job is archived and cannot be updated." };
    }
    log.error("[native-mcp] update_application_status write failed", { error: error instanceof Error ? error.name : "error" });
    return { updated: false, validationError: "Updating the application progress failed. Try again, or edit it from the Jobs page." };
  }
}

/** Shared direct / approved executor for `today_plan`. */
export async function executeTodayPlanWrite(input: {
  userId: string;
  conversationId: string;
  rawInput: unknown;
  operationKey: string;
  db?: PrismaClient;
}): Promise<AgentTodayPlanWriteResult> {
  const db = input.db ?? prisma;
  const parsed = AgentTodayPlanSchema.safeParse(input.rawInput ?? {});
  if (!parsed.success) {
    return {
      status: "failed",
      action: "add",
      message: parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`)
        .join("; "),
    };
  }
  const mapped = mapTodayPlanAgentInput(parsed.data);
  if ("error" in mapped) {
    return {
      status: "failed",
      action:
        parsed.data.action === "complete" || parsed.data.action === "uncomplete"
          ? "toggle"
          : parsed.data.action,
      message: mapped.error,
    };
  }
  const timeZone = await getUserTimeZone(input.userId).catch(() => "UTC");
  return db.$transaction((tx) =>
    applyTodayPlanWriteInTx(
      tx,
      { userId: input.userId, conversationId: input.conversationId, timeZone },
      { operationKey: input.operationKey, input: mapped.input },
    ),
  );
}

/** Shared direct executor for `review_resume` (no cookie/NextAuth dependency). */
export async function executeReviewResumeWrite(input: {
  userId: string;
  pageResumeId?: string | null;
  rawInput: unknown;
  connectionId?: string | null;
  modelName?: string | null;
  provider?: string | null;
  model?: LanguageModel;
  toolCallId: string;
  abortSignal?: AbortSignal;
  db?: PrismaClient;
}): Promise<AgentReviewResumeResult> {
  const db = input.db ?? prisma;
  const model =
    input.model ??
    (input.connectionId && input.modelName
      ? createAccountRuntimeLanguageModel({
          userId: input.userId,
          connectionId: input.connectionId,
          modelName: input.modelName,
          timeoutMs: APP_CONSTANTS.AI_RESUME_REVIEW_TIMEOUT_MS,
        })
      : null);
  if (!model) {
    return {
      status: "unavailable",
      reason: "No AI connection is bound for resume review.",
    };
  }
  const reviewTool = buildReviewResumeTool({
    userId: input.userId,
    pageResumeId: input.pageResumeId ?? undefined,
    model,
    provider: input.provider ?? "OPENAI",
    modelName: input.modelName ?? "codex",
    writer: NOOP_WRITER,
    guard: { running: false },
    saveReview: async (resumeId, reviewData) => {
      try {
        await assertLegacyCareerWriteAllowed(db);
        const updated = await db.resume.updateMany({
          where: { id: resumeId, profile: { userId: input.userId } },
          data: { reviewData },
        });
        if (updated.count !== 1) {
          return { success: false, message: "Resume not found." };
        }
        return { success: true };
      } catch {
        return { success: false, message: "Failed to save review result." };
      }
    },
  });
  return (await reviewTool.execute!(
    (input.rawInput ?? {}) as { resumeTitle?: string },
    {
      toolCallId: input.toolCallId,
      messages: [],
      abortSignal: input.abortSignal,
    },
  )) as AgentReviewResumeResult;
}

const SUBMITTABLE_VERSION_STATUSES = [
  RESUME_VERSION_STATUS.DRAFT,
  RESUME_VERSION_STATUS.FROZEN,
  RESUME_VERSION_STATUS.SUBMITTED,
];

const UNAVAILABLE_CODES = new Set<string>([
  FAST_SCREENING_ERROR_CODES.NOT_CONFIGURED,
  "ASSIGNED_CONNECTION_UNAVAILABLE",
  "REAUTH_REQUIRED",
  "CONNECTION_DISCONNECTED",
  "CONNECTION_ERROR",
  "RUNTIME_NOT_AVAILABLE",
  "UNSUPPORTED_PROVIDER_RUNTIME_COMBINATION",
  "MODEL_UNAVAILABLE",
]);

/** Approved executor for canonical `match_job` (fresh-native/full). */
export async function executeCanonicalMatchJobWrite(input: {
  userId: string;
  pageJobId?: string | null;
  resumeTitle?: string;
  operationKey: string;
  db?: PrismaClient;
  env?: NodeJS.ProcessEnv;
  execDeps?: ExecuteAIConnectionTextDeps;
  signal?: AbortSignal;
}): Promise<AgentCanonicalMatchJobResult> {
  const db = input.db ?? prisma;
  const runtime = await resolveCareerRuntimeMode(db, { env: input.env });
  if (!isFreshNativeFullSurface(runtime)) {
    return {
      status: "unavailable",
      code: "MATCH_UNAVAILABLE",
      reason: "Match analysis is not available on this installation.",
    };
  }
  const jobId = input.pageJobId;
  if (!jobId) return { status: "no_job" };
  const opportunity = await db.jobOpportunity.findFirst({
    where: { id: jobId, userId: input.userId },
    select: {
      id: true,
      title: true,
      archivedAt: true,
      company: { select: { label: true } },
    },
  });
  if (!opportunity) return { status: "no_job" };
  if (opportunity.archivedAt !== null) {
    return {
      status: "unavailable",
      code: "OPPORTUNITY_ARCHIVED",
      reason: "This job is archived. Restore it to run a match analysis.",
    };
  }

  let source: FastScreeningSource = { kind: "career-profile" };
  let info: Extract<AgentCanonicalMatchJobResult, { status: "ok" }>["source"] = {
    kind: "career-profile",
  };
  const wanted = input.resumeTitle?.trim();
  if (wanted) {
    const titles = await listAbResumeChoices(db, input.userId);
    if (titles.length === 0) return { status: "no_resumes" };
    const selected = selectAbResume(titles, { title: wanted });
    if (selected.status !== "ok") {
      return selected.status === "no_resumes"
        ? { status: "no_resumes" }
        : { status: "needs_selection", resumes: selected.resumes };
    }
    const variant = await db.resumeVariant.findFirst({
      where: { id: selected.id, userId: input.userId, archivedAt: null },
      select: { id: true, name: true, currentVersionId: true },
    });
    if (!variant) return { status: "needs_selection", resumes: titles };
    const submittable = await db.resumeVariantVersion.findMany({
      where: {
        resumeVariantId: variant.id,
        status: { in: SUBMITTABLE_VERSION_STATUSES },
      },
      orderBy: [{ versionNumber: "desc" }, { id: "asc" }],
      select: { id: true, versionNumber: true },
    });
    const version =
      submittable.find((row) => row.id === variant.currentVersionId) ??
      submittable[0];
    if (!version) {
      return {
        status: "unavailable",
        code: "VERSION_NOT_SUBMITTABLE",
        reason: `No submittable version exists for resume "${variant.name}".`,
      };
    }
    source = { kind: "resume-version", versionId: version.id };
    info = {
      kind: "resume-version",
      variantId: variant.id,
      resumeTitle: variant.name,
      versionId: version.id,
      versionNumber: version.versionNumber,
    };
  }

  const outcome = await runFastScreening(
    db,
    input.userId,
    { jobOpportunityId: opportunity.id, source },
    input.execDeps ?? {},
    input.env,
    { executionKey: input.operationKey, signal: input.signal },
  );
  if (outcome.kind === "failed") {
    if (UNAVAILABLE_CODES.has(outcome.code)) {
      return {
        status: "unavailable",
        code: outcome.code,
        reason: "Match analysis is not available in the current AI setup.",
      };
    }
    return {
      status: "failed",
      code: outcome.code,
      detail: outcome.detail ?? null,
    };
  }
  const analysis = outcome.analysis;
  const detail = analysis.fastScreeningDetail;
  const service = new MatchAnalysisService(db, input.userId, input.env);
  const historyCount = (
    await service.listAnalysesForOpportunity(opportunity.id, {
      analysisType: MATCH_ANALYSIS_TYPE.FAST_SCREENING,
    })
  ).length;
  return {
    status: "ok",
    analysisId: analysis.id,
    jobId: opportunity.id,
    jobTitle: opportunity.title,
    company: opportunity.company.label,
    source: info,
    verdict: detail?.verdict ?? "BORDERLINE",
    reasons: detail?.reasons ?? null,
    hardRequirements: detail?.hardRequirements ?? null,
    coreMatch: detail?.coreMatch ?? null,
    preferenceMatch: detail?.preferenceMatch ?? null,
    provider: analysis.provider,
    model: analysis.model,
    completedAt: analysis.completedAt?.toISOString() ?? null,
    saved: true,
    historyCount,
  };
}

/** Shared direct / approved executor for legacy `match_job` (no cookie dependency). */
export async function executeLegacyMatchJobWrite(input: {
  userId: string;
  pageJobId?: string | null;
  rawInput: unknown;
  connectionId?: string | null;
  modelName?: string | null;
  provider?: string | null;
  model?: LanguageModel;
  toolCallId: string;
  abortSignal?: AbortSignal;
  db?: PrismaClient;
}): Promise<AgentMatchJobResult> {
  const db = input.db ?? prisma;
  const model =
    input.model ??
    (input.connectionId && input.modelName
      ? createAccountRuntimeLanguageModel({
          userId: input.userId,
          connectionId: input.connectionId,
          modelName: input.modelName,
          timeoutMs: APP_CONSTANTS.AI_JOB_MATCH_TIMEOUT_MS,
        })
      : null);
  if (!model) {
    return {
      status: "generation_failed",
      jobTitle: "this job",
      reason: "No AI connection is bound for job match analysis.",
    };
  }
  const matchTool = buildMatchJobTool({
    userId: input.userId,
    pageJobId: input.pageJobId ?? undefined,
    model,
    provider: input.provider ?? "OPENAI",
    modelName: input.modelName ?? "codex",
    writer: NOOP_WRITER,
    guard: { running: false },
    saveMatch: async (jobId, matchScore, matchData) => {
      try {
        await db.$transaction((tx) =>
          saveMatchInTransaction(tx, input.userId, jobId, matchScore, matchData),
        );
        return { success: true };
      } catch {
        return { success: false, message: "Failed to save match result." };
      }
    },
  });
  return (await matchTool.execute!(
    (input.rawInput ?? {}) as { resumeTitle?: string },
    {
      toolCallId: input.toolCallId,
      messages: [],
      abortSignal: input.abortSignal,
    },
  )) as AgentMatchJobResult;
}

/** Shared approved executor for the aggregated P1/P2 business writes. */
export async function executeP1P2WriteOperation(input: {
  toolName: LocalProposalWriteToolName;
  userId: string;
  rawInput: unknown;
  pageJobId?: string | null;
  db?: PrismaClient;
  observedEntityState?: AgentConversationContextV1["observedEntityState"];
}): Promise<Record<string, unknown>> {
  const requestedInput = (input.rawInput ?? {}) as Record<string, unknown>;
  const writePreview = input.toolName === "task_write"
    ? await previewTaskWrite({ userId: input.userId, rawInput: requestedInput, db: input.db, observedEntityState: input.observedEntityState })
    : input.toolName === "update_application_profile"
      ? await previewUpdateApplicationProfileWrite({ userId: input.userId, rawInput: requestedInput, db: input.db, observedEntityState: input.observedEntityState })
      : null;
  if (writePreview?.noChanges) {
    return {
      status: "ok",
      action: requestedInput.action,
      section: requestedInput.section,
      saved: true,
      updated: true,
      noChanges: true,
      changedFields: [],
      fieldDiffs: [],
    };
  }
  const rawInput = writePreview?.input ?? requestedInput;
  const args = {
    userId: input.userId,
    rawInput,
    pageJobId: input.pageJobId,
    ...(input.db ? { db: input.db } : {}),
  };
  const result = input.toolName === "task_write"
    ? await executeTaskWrite(args)
    : input.toolName === "job_note_write"
      ? await executeJobNoteWrite(args)
      : input.toolName === "reminder_write"
        ? await executeReminderWrite(args)
        : input.toolName === "save_contact"
          ? await executeSaveContact(args)
          : input.toolName === "update_application_profile"
            ? await executeUpdateApplicationProfile(args)
            : input.toolName === "resume_variant_write"
              ? await executeResumeVariantWrite(args)
              : input.toolName === "automation_write"
                ? await executeAutomationWrite(args)
                : null;
  if (!result) return { status: "failed", saved: false, message: `Unsupported local write tool: ${input.toolName}` };
  return writePreview
    ? { ...(result as Record<string, unknown>), fieldDiffs: writePreview.fieldDiffs }
    : result as Record<string, unknown>;
}
