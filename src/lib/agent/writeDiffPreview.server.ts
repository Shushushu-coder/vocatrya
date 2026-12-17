import "server-only";

import type { Prisma, PrismaClient } from "@prisma/client";
import MarkdownIt from "markdown-it";
import prisma from "@/lib/db";
import { canonicalizeEntityValue } from "@/lib/jobs/canonicalize";
import { resolveJobType, resolveWorkplaceType } from "@/lib/jobs/resolve";
import { normalizeJobUrl } from "@/lib/scraper/utils";
import { sha256Utf8 } from "@/lib/career/hash";
import { normalizeOptionalText } from "@/lib/career/opportunityService";
import { deriveUiStatus, pickLatestAttempt } from "@/lib/career/uiStatus";
import { PROCESS_STEP_STATUS, PROCESS_STEP_SOURCE } from "@/lib/career/identities";
import { parseScheduledAtInput } from "@/lib/datetime";
import { getUserTimeZone } from "@/lib/userSettings/timeZone.server";
import {
  APPLICATION_PROFILE_DETAIL_FIELDS,
  resolveApplicationMaterialTitle,
  sanitizeApplicationMaterialDetail,
  type DetailFieldKind,
} from "@/lib/career/careerMaterialInput";
import {
  diffQuestionUpdateInput,
  normalizeQuestionKey,
  questionAnswerRendersEmpty,
  questionWriteOriginalVersions,
  QUESTION_ANSWER_EMPTY_RENDER_ERROR,
  QUESTION_WRITE_TARGET_UNAVAILABLE_ERROR,
} from "@/lib/questions/questionWriteSemantics";
import {
  deckSlidesHash,
  deckWriteOriginalVersions,
  resolveDeckSlidesUpdate,
  serializeDeckSlidesOrError,
  validateDeckWriteInput,
} from "./deckWrite";
import type { AgentWriteDiffPreview, AgentWriteFieldDiff } from "./writeDiffs";
import { applyObservedEntityCas } from "./beforeWriteVerify";
import type { AgentConversationContextV1 } from "./conversationContext";

type Db = PrismaClient | Prisma.TransactionClient;
type Raw = Record<string, unknown>;

const md = new MarkdownIt({ html: false, linkify: false, breaks: true });
const PREVIEW_TTL_MS = 10 * 60 * 1000;
const PREVIEW_CACHE_MAX = 500;

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => canonical(item));
  if (value && typeof value === "object") {
    const source = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
      if (source[key] !== undefined) out[key] = canonical(source[key]);
    }
    return out;
  }
  return value;
}

export function stableInputKey(value: unknown): string {
  return JSON.stringify(canonical(value));
}

const previewCache = new Map<string, { inputKey: string; preview: AgentWriteDiffPreview; at: number }>();

function prunePreviewCache() {
  const now = Date.now();
  for (const [key, row] of previewCache) {
    if (now - row.at > PREVIEW_TTL_MS) previewCache.delete(key);
  }
  while (previewCache.size > PREVIEW_CACHE_MAX) {
    const oldest = previewCache.keys().next().value;
    if (!oldest) break;
    previewCache.delete(oldest);
  }
}

export function rememberWriteDiffPreview(toolCallId: string, input: unknown, preview: AgentWriteDiffPreview): void {
  previewCache.set(toolCallId, { inputKey: stableInputKey(input), preview, at: Date.now() });
  prunePreviewCache();
}

export function peekWriteDiffPreview(toolCallId: string, input?: unknown): AgentWriteDiffPreview | undefined {
  const row = previewCache.get(toolCallId);
  if (!row) return undefined;
  if (Date.now() - row.at > PREVIEW_TTL_MS) {
    previewCache.delete(toolCallId);
    return undefined;
  }
  if (input !== undefined && row.inputKey !== stableInputKey(input)) return undefined;
  return row.preview;
}

export function consumeWriteDiffPreview(toolCallId: string, input?: unknown): AgentWriteDiffPreview | undefined {
  const row = peekWriteDiffPreview(toolCallId, input);
  if (row) previewCache.delete(toolCallId);
  return row;
}

/**
 * Approval diffs must show complete before/after values (AWR-S1): clipping at
 * a display-sized length would silently hide exactly the part of an answer the
 * user is asked to approve. The cap stays only as a pathological-payload
 * bound; model outputs in a single tool call cannot realistically reach it.
 */
const DIFF_VALUE_CLIP = 32_000;

function clip(value: unknown): unknown {
  if (typeof value === "string" && value.length > DIFF_VALUE_CLIP) return `${value.slice(0, DIFF_VALUE_CLIP - 3)}...`;
  return value;
}

function diff(field: string, before: unknown, after: unknown): AgentWriteFieldDiff {
  return {
    field,
    before: clip(before),
    after: clip(after),
    ...(after === null ? { cleared: true } : {}),
  };
}

function blank(input: Raw): AgentWriteDiffPreview {
  return { input: { ...input }, changedFields: [], fieldDiffs: [], noChanges: false };
}

function finish(input: Raw, diffs: AgentWriteFieldDiff[]): AgentWriteDiffPreview {
  const changedFields = Array.from(new Set(diffs.map((row) => row.field.split(".")[0]!)));
  return { input, changedFields, fieldDiffs: diffs, noChanges: diffs.length === 0 };
}

function finishMutable(input: Raw, diffs: AgentWriteFieldDiff[], mutableKeys: readonly string[]): AgentWriteDiffPreview {
  const result = finish(input, diffs);
  result.noChanges = !mutableKeys.some((key) => input[key] !== undefined);
  return result;
}

const UPDATE_JOB_MUTABLE_KEYS = ["company", "jobTitle", "jobDescription", "location", "source", "jobType", "workplaceType", "dueDate", "deadlineOn", "jobUrl", "salaryRange"] as const;
const APPLICATION_STATUS_MUTABLE_KEYS = ["status", "appliedDate", "step"] as const;
const INTERVIEW_MUTABLE_KEYS = ["label", "scheduledDate", "scheduledHour", "scheduledMinute", "format", "status", "result", "notes"] as const;
const TASK_MUTABLE_KEYS = ["title", "description", "status", "priority", "percentComplete", "dueOn"] as const;
const PROFILE_MATERIAL_MUTABLE_KEYS = ["title", "startDate", "endDate", "isCurrent", "notes", "detailJson"] as const;

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function nullableText(value: unknown): string | null {
  return text(value) ?? null;
}

function sameTextLoose(left: string | null | undefined, right: string | null | undefined, stripLegalSuffix = false): boolean {
  return canonicalizeEntityValue(left ?? "", { stripLegalSuffix }) === canonicalizeEntityValue(right ?? "", { stripLegalSuffix });
}

function dateMs(value: unknown): number | null {
  if (value instanceof Date) return value.getTime();
  if (typeof value !== "string" || !value.trim()) return null;
  const time = new Date(value).getTime();
  return Number.isNaN(time) ? null : time;
}

function isoOfMs(value: number | null): string | null {
  return value === null ? null : new Date(value).toISOString();
}

function considerScalar(
  input: Raw,
  field: string,
  before: unknown,
  after: unknown,
  equal: boolean,
  diffs: AgentWriteFieldDiff[],
): void {
  if (equal) delete input[field];
  else diffs.push(diff(field, before, after));
}

export async function previewUpdateJobWrite(args: {
  userId: string;
  pageJobId?: string | null;
  rawInput: Raw;
  canonicalJobs: boolean;
  db?: Db;
  observedEntityState?: AgentConversationContextV1['observedEntityState'];
}): Promise<AgentWriteDiffPreview> {
  const db = args.db ?? prisma;
  const raw = args.rawInput;
  const jobId = text(raw.jobId) ?? args.pageJobId ?? undefined;
  if (!jobId) return blank(raw);
  // deadlineOn and dueDate are mutually exclusive in the write schema: never
  // strip one side of an invalid pair, or validation semantics would change.
  if (raw.deadlineOn !== undefined && raw.dueDate !== undefined) return blank(raw);
  const input: Raw = { ...raw };
  const diffs: AgentWriteFieldDiff[] = [];

  if (args.canonicalJobs) {
    const row = await db.jobOpportunity.findFirst({
      where: { id: jobId, userId: args.userId, archivedAt: null },
      select: {
        title: true,
        locationText: true,
        employmentType: true,
        workplaceType: true,
        sourceLabel: true,
        sourceUrl: true,
        deadline: true,
        deadlineOn: true,
        salaryText: true,
        company: { select: { label: true } },
        currentJdVersion: { select: { contentHash: true, rawContent: true } },
      },
    });
    if (!row) return blank(raw);
    if (raw.company !== undefined) {
      const after = text(raw.company) ?? "";
      considerScalar(input, "company", row.company.label, after, sameTextLoose(row.company.label, after, true), diffs);
    }
    if (raw.jobTitle !== undefined) {
      const after = text(raw.jobTitle) ?? "";
      considerScalar(input, "jobTitle", row.title, after, sameTextLoose(row.title, after), diffs);
    }
    if (raw.location !== undefined) {
      const after = nullableText(raw.location);
      considerScalar(input, "location", row.locationText, after, sameTextLoose(row.locationText, after), diffs);
    }
    if (raw.source !== undefined) {
      const after = nullableText(raw.source);
      considerScalar(input, "source", row.sourceLabel, after, sameTextLoose(row.sourceLabel, after), diffs);
    }
    if (raw.jobType !== undefined) {
      try {
        const after = resolveJobType(String(raw.jobType));
        considerScalar(input, "jobType", row.employmentType, after, after === row.employmentType, diffs);
      } catch { /* invalid input remains for execute-time validation */ }
    }
    if (raw.workplaceType !== undefined) {
      try {
        const after = resolveWorkplaceType(String(raw.workplaceType));
        considerScalar(input, "workplaceType", row.workplaceType, after, after === row.workplaceType, diffs);
      } catch { /* invalid input remains for execute-time validation */ }
    }
    if (raw.jobUrl !== undefined) {
      // DEFECT-EDIT-CLEAR-CONSTRAINED: null/empty-string means explicit clear;
      // only try to normalizeJobUrl when a real non-empty string is supplied.
      if (raw.jobUrl === null || raw.jobUrl === "") {
        considerScalar(input, "jobUrl", row.sourceUrl, null, row.sourceUrl === null, diffs);
      } else {
        try {
          const after = normalizeJobUrl(String(raw.jobUrl));
          considerScalar(input, "jobUrl", row.sourceUrl, after, after === row.sourceUrl, diffs);
        } catch { /* invalid input remains for execute-time validation */ }
      }
    }
    if (raw.salaryRange !== undefined) {
      // DEFECT-EDIT-CLEAR-CONSTRAINED: null/empty-string means explicit clear.
      const after =
        raw.salaryRange === null || raw.salaryRange === ""
          ? null
          : normalizeOptionalText(String(raw.salaryRange)) ?? null;
      considerScalar(input, "salaryRange", row.salaryText, after, after === row.salaryText, diffs);
    }
    if (raw.deadlineOn !== undefined) {
      // DEFECT-EDIT-CLEAR-CONSTRAINED: null/empty-string means explicit clear.
      const after = raw.deadlineOn === "" ? null : (raw.deadlineOn as string | null);
      considerScalar(input, "deadlineOn", row.deadlineOn, after, after === row.deadlineOn, diffs);
    }
    if (raw.dueDate !== undefined) {
      const beforeMs = row.deadline?.getTime() ?? null;
      const afterMs = dateMs(raw.dueDate);
      considerScalar(input, "dueDate", isoOfMs(beforeMs), raw.dueDate, beforeMs !== null && afterMs === beforeMs, diffs);
    }
    if (typeof raw.jobDescription === "string") {
      const changed = sha256Utf8(raw.jobDescription) !== row.currentJdVersion?.contentHash;
      if (!changed) delete input.jobDescription;
      else diffs.push(diff("jobDescription", row.currentJdVersion?.rawContent ?? null, raw.jobDescription));
    }
    return applyObservedEntityCas({ entityKey: `job:${jobId}`, preview: finishMutable(input, diffs, UPDATE_JOB_MUTABLE_KEYS), observedEntityState: args.observedEntityState });
  }

  const row = await db.job.findFirst({
    where: { id: jobId, userId: args.userId, Status: { isNot: { value: "archived" } } },
    select: {
      jobType: true,
      workplaceType: true,
      salaryRange: true,
      dueDate: true,
      jobUrl: true,
      description: true,
      Company: { select: { label: true } },
      JobTitle: { select: { label: true } },
      Location: { select: { label: true } },
      JobSource: { select: { label: true } },
    },
  });
  if (!row) return blank(raw);
  if (raw.company !== undefined) {
    const after = text(raw.company) ?? "";
    considerScalar(input, "company", row.Company?.label ?? null, after, sameTextLoose(row.Company?.label, after, true), diffs);
  }
  if (raw.jobTitle !== undefined) {
    const after = text(raw.jobTitle) ?? "";
    considerScalar(input, "jobTitle", row.JobTitle?.label ?? null, after, sameTextLoose(row.JobTitle?.label, after), diffs);
  }
  if (raw.location !== undefined) {
    const after = text(raw.location) ?? "";
    considerScalar(input, "location", row.Location?.label ?? null, after, sameTextLoose(row.Location?.label, after), diffs);
  }
  if (raw.source !== undefined) {
    const after = text(raw.source) ?? "";
    considerScalar(input, "source", row.JobSource?.label ?? null, after, sameTextLoose(row.JobSource?.label, after), diffs);
  }
  if (raw.jobType !== undefined) {
    try {
      const after = resolveJobType(String(raw.jobType));
      considerScalar(input, "jobType", row.jobType, after, after === row.jobType, diffs);
    } catch { /* invalid input remains for execute-time validation */ }
  }
  if (raw.workplaceType !== undefined) {
    try {
      const after = resolveWorkplaceType(String(raw.workplaceType));
      considerScalar(input, "workplaceType", row.workplaceType, after, after === row.workplaceType, diffs);
    } catch { /* invalid input remains for execute-time validation */ }
  }
  if (raw.jobUrl !== undefined) {
    // DEFECT-EDIT-CLEAR-CONSTRAINED: null/empty-string means explicit clear.
    if (raw.jobUrl === null || raw.jobUrl === "") {
      considerScalar(input, "jobUrl", row.jobUrl, null, row.jobUrl === null, diffs);
    } else {
      try {
        const after = normalizeJobUrl(String(raw.jobUrl));
        considerScalar(input, "jobUrl", row.jobUrl, after, after === row.jobUrl, diffs);
      } catch { /* invalid input remains for execute-time validation */ }
    }
  }
  if (raw.salaryRange !== undefined) {
    // DEFECT-EDIT-CLEAR-CONSTRAINED: null/empty-string means explicit clear.
    const after =
      raw.salaryRange === null || raw.salaryRange === ""
        ? null
        : normalizeOptionalText(String(raw.salaryRange)) ?? null;
    considerScalar(input, "salaryRange", row.salaryRange, after, after === row.salaryRange, diffs);
  }
  if (raw.dueDate !== undefined) {
    const beforeMs = row.dueDate?.getTime() ?? null;
    // DEFECT-EDIT-CLEAR-CONSTRAINED: an explicit null/"" dueDate clears the
    // deadline; a no-op clear (DB already null) strips like other no-ops.
    // Invalid non-empty strings keep the original semantics: stay in input
    // so execute-time validation rejects them.
    if (raw.dueDate === null || raw.dueDate === "") {
      considerScalar(input, "dueDate", isoOfMs(beforeMs), null, beforeMs === null, diffs);
    } else {
      const afterMs = dateMs(raw.dueDate);
      considerScalar(input, "dueDate", isoOfMs(beforeMs), raw.dueDate, beforeMs !== null && afterMs === beforeMs, diffs);
    }
  }
  if (typeof raw.jobDescription === "string") {
    const rendered = md.render(raw.jobDescription);
    if (rendered === row.description) delete input.jobDescription;
    else diffs.push(diff("jobDescription", row.description, raw.jobDescription));
  }
  return applyObservedEntityCas({ entityKey: `job:${jobId}`, preview: finishMutable(input, diffs, UPDATE_JOB_MUTABLE_KEYS), observedEntityState: args.observedEntityState });
}

function stepKey(label: string): string {
  return label.trim().replace(/\s+/g, " ").toLocaleLowerCase();
}

export async function previewUpdateApplicationStatusWrite(args: {
  userId: string;
  pageJobId?: string | null;
  rawInput: Raw;
  canonicalJobs: boolean;
  db?: Db;
  observedEntityState?: AgentConversationContextV1['observedEntityState'];
}): Promise<AgentWriteDiffPreview> {
  const db = args.db ?? prisma;
  const raw = args.rawInput;
  const jobId = text(raw.jobId) ?? args.pageJobId ?? undefined;
  if (!jobId) return blank(raw);
  const input: Raw = { ...raw };
  const diffs: AgentWriteFieldDiff[] = [];
  const appliedMs = dateMs(raw.appliedDate);

  if (!args.canonicalJobs) {
    const row = await db.job.findFirst({
      where: { id: jobId, userId: args.userId, Status: { isNot: { value: "archived" } } },
      select: { applied: true, appliedDate: true, Status: { select: { value: true } } },
    });
    if (!row) return blank(raw);
    if (raw.status !== undefined) {
      considerScalar(input, "status", row.Status.value, raw.status, raw.status === row.Status.value, diffs);
    }
    if (raw.appliedDate !== undefined) {
      const useful = raw.status === "applied" && !row.appliedDate;
      if (!useful || appliedMs === row.appliedDate?.getTime()) delete input.appliedDate;
      else diffs.push(diff("appliedDate", row.appliedDate?.toISOString() ?? null, raw.appliedDate));
    }
    if (input.appliedDate !== undefined && input.status === undefined && raw.status === "applied") {
      input.status = raw.status;
    }
    return applyObservedEntityCas({ entityKey: `job:${jobId}`, preview: finishMutable(input, diffs, APPLICATION_STATUS_MUTABLE_KEYS), observedEntityState: args.observedEntityState });
  }

  const opportunity = await db.jobOpportunity.findFirst({
    where: { id: jobId, userId: args.userId, archivedAt: null },
    select: { id: true, status: true, archivedAt: true },
  });
  if (!opportunity) return blank(raw);
  const attempts = await db.applicationAttempt.findMany({
    where: { jobOpportunityId: jobId, userId: args.userId },
    select: { id: true, currentStageCategory: true, outcome: true, submittedAt: true, createdAt: true, archivedAt: true },
    orderBy: { createdAt: "desc" },
  });
  const latest = pickLatestAttempt(attempts);
  const currentStatus = deriveUiStatus({ archivedAt: opportunity.archivedAt, opportunityStatus: opportunity.status, attempt: latest });
  if (raw.status !== undefined) {
    considerScalar(input, "status", currentStatus, raw.status, raw.status === currentStatus, diffs);
  }
  if (raw.appliedDate !== undefined) {
    const useful = raw.status === "applied" && !latest?.submittedAt;
    if (!useful || appliedMs === latest?.submittedAt?.getTime()) delete input.appliedDate;
    else diffs.push(diff("appliedDate", latest?.submittedAt?.toISOString() ?? null, raw.appliedDate));
  }
  if (input.appliedDate !== undefined && input.status === undefined && raw.status === "applied") {
    input.status = raw.status;
  }

  if (raw.step && typeof raw.step === "object" && !Array.isArray(raw.step)) {
    const stepInput = { ...(raw.step as Raw) };
    const label = text(stepInput.label);
    const category = text(stepInput.category);
    const activeAttempt = attempts.find((row) => row.archivedAt === null && ["ACTIVE", "OFFER"].includes(row.outcome)) ?? latest;
    let sameRound: {
      label: string;
      status: string;
      result: string | null;
      scheduledAt: Date | null;
      notes: string | null;
    } | null = null;
    if (activeAttempt && label && category) {
      const siblings = await db.applicationProcessStep.findMany({
        where: { applicationAttemptId: activeAttempt.id, category },
        select: { label: true, status: true, result: true, scheduledAt: true, notes: true },
      });
      sameRound = siblings.find((row) => stepKey(row.label) === stepKey(label)) ?? null;
    }
    if (!sameRound) {
      diffs.push(diff("step", null, raw.step));
    } else {
      if (stepInput.result !== undefined) {
        const sameResult = stepInput.result === sameRound.result;
        const alreadyCompleted = sameRound.status === PROCESS_STEP_STATUS.COMPLETED;
        if (sameResult && alreadyCompleted) delete stepInput.result;
        else diffs.push(diff("step.result", sameRound.result, stepInput.result));
      }
      if (stepInput.scheduledAt !== undefined) {
        const nextMs = dateMs(stepInput.scheduledAt);
        if (nextMs !== null && nextMs === sameRound.scheduledAt?.getTime()) delete stepInput.scheduledAt;
        else diffs.push(diff("step.scheduledAt", sameRound.scheduledAt?.toISOString() ?? null, stepInput.scheduledAt));
      }
      if (stepInput.notes !== undefined) {
        if (stepInput.notes === sameRound.notes) delete stepInput.notes;
        else diffs.push(diff("step.notes", sameRound.notes, stepInput.notes));
      }
      const mutableKeys = Object.keys(stepInput).filter((key) => !["category", "label"].includes(key));
      if (mutableKeys.length === 0) delete input.step;
      else input.step = stepInput;
    }
  }
  return applyObservedEntityCas({ entityKey: `job:${jobId}`, preview: finishMutable(input, diffs, APPLICATION_STATUS_MUTABLE_KEYS), observedEntityState: args.observedEntityState });
}

export async function previewInterviewWrite(args: {
  userId: string;
  rawInput: Raw;
  db?: Db;
  observedEntityState?: AgentConversationContextV1['observedEntityState'];
}): Promise<AgentWriteDiffPreview> {
  const db = args.db ?? prisma;
  const raw = args.rawInput;
  if (raw.action !== "upsert_round" || typeof raw.stepId !== "string" || !raw.stepId.trim()) return blank(raw);
  const step = await db.applicationProcessStep.findFirst({
    where: { id: raw.stepId.trim(), applicationAttempt: { userId: args.userId } },
    select: {
      label: true,
      status: true,
      completedAt: true,
      source: true,
      scheduledAt: true,
      result: true,
      notes: true,
      interviewDetail: { select: { interviewFormat: true } },
      applicationAttempt: { select: { jobOpportunityId: true } },
    },
  });
  if (!step) return blank(raw);
  const input: Raw = { ...raw };
  const diffs: AgentWriteFieldDiff[] = [];
  const restricted = step.completedAt !== null || step.status === PROCESS_STEP_STATUS.COMPLETED || step.source !== PROCESS_STEP_SOURCE.USER;

  if (raw.label !== undefined) {
    const after = text(raw.label) ?? "";
    if (after === step.label) delete input.label;
    else if (!restricted) diffs.push(diff("label", step.label, after));
  }
  const scheduleProvided = raw.scheduledDate !== undefined || raw.scheduledHour !== undefined || raw.scheduledMinute !== undefined;
  if (scheduleProvided) {
    let same = false;
    let after: unknown = {
      scheduledDate: raw.scheduledDate,
      scheduledHour: raw.scheduledHour,
      scheduledMinute: raw.scheduledMinute ?? 0,
    };
    if (!restricted && typeof raw.scheduledDate === "string" && typeof raw.scheduledHour === "number") {
      try {
        const timeZone = await getUserTimeZone(args.userId, db as PrismaClient).catch(() => "UTC");
        const parsed = parseScheduledAtInput({
          date: raw.scheduledDate,
          hour: raw.scheduledHour,
          minute: typeof raw.scheduledMinute === "number" ? raw.scheduledMinute : 0,
        }, timeZone);
        if (parsed.kind === "instant") {
          after = parsed.iso;
          same = new Date(parsed.iso).getTime() === step.scheduledAt?.getTime();
        }
      } catch { /* invalid input remains for execute-time validation */ }
    }
    if (same) {
      delete input.scheduledDate;
      delete input.scheduledHour;
      delete input.scheduledMinute;
    } else if (!restricted) {
      diffs.push(diff("scheduledAt", step.scheduledAt?.toISOString() ?? null, after));
    }
  }
  if (raw.format !== undefined) {
    const after = nullableText(raw.format);
    if (after === null || after === step.interviewDetail?.interviewFormat) delete input.format;
    else diffs.push(diff("format", step.interviewDetail?.interviewFormat ?? null, after));
  }
  if (raw.result !== undefined) {
    if (raw.result === step.result) delete input.result;
    else diffs.push(diff("result", step.result, raw.result));
  }
  if (raw.notes !== undefined) {
    if (raw.notes === step.notes) delete input.notes;
    else diffs.push(diff("notes", step.notes, raw.notes));
  }
  if (raw.status !== undefined) {
    const target = raw.status === "completed" ? PROCESS_STEP_STATUS.COMPLETED : raw.status === "cancelled" ? PROCESS_STEP_STATUS.CANCELLED : null;
    const terminalAlready = step.status === PROCESS_STEP_STATUS.COMPLETED || step.status === PROCESS_STEP_STATUS.CANCELLED;
    if (!target || terminalAlready || step.status === target) delete input.status;
    else diffs.push(diff("status", step.status, raw.status));
  }
  const completed = finishMutable(input, diffs, INTERVIEW_MUTABLE_KEYS);
  completed.target = {
    stepId: typeof raw.stepId === "string" ? raw.stepId.trim() : undefined,
    jobId: step.applicationAttempt.jobOpportunityId,
  };
  return applyObservedEntityCas({ entityKey: completed.target?.stepId ? `interview:${completed.target.stepId}` : null, preview: completed, observedEntityState: args.observedEntityState });
}

export async function previewTaskWrite(args: {
  userId: string;
  rawInput: Raw;
  db?: Db;
  observedEntityState?: AgentConversationContextV1['observedEntityState'];
}): Promise<AgentWriteDiffPreview> {
  const db = args.db ?? prisma;
  const raw = args.rawInput;
  if (raw.action !== "update" || typeof raw.taskId !== "string") return blank(raw);
  if (!TASK_MUTABLE_KEYS.some((key) => raw[key] !== undefined)) return blank(raw);
  const row = await db.task.findFirst({
    where: { id: raw.taskId, userId: args.userId },
    select: { title: true, description: true, status: true, priority: true, percentComplete: true, dueOn: true },
  });
  if (!row) return blank(raw);
  const input: Raw = { ...raw };
  const diffs: AgentWriteFieldDiff[] = [];
  if (raw.title !== undefined) {
    const after = text(raw.title) ?? "";
    considerScalar(input, "title", row.title, after, after === row.title, diffs);
  }
  if (raw.description !== undefined) {
    const after = nullableText(raw.description);
    considerScalar(input, "description", row.description, after, after === row.description, diffs);
  }
  if (raw.status !== undefined) {
    const after = text(raw.status) ?? "";
    considerScalar(input, "status", row.status, after, after === row.status, diffs);
  }
  if (raw.priority !== undefined) {
    const after = Math.max(1, Math.min(9, Math.trunc(Number(raw.priority))));
    considerScalar(input, "priority", row.priority, after, after === row.priority, diffs);
  }
  if (raw.percentComplete !== undefined) {
    const after = Math.max(0, Math.min(100, Math.trunc(Number(raw.percentComplete))));
    considerScalar(input, "percentComplete", row.percentComplete, after, after === row.percentComplete, diffs);
  }
  if (raw.dueOn !== undefined) {
    const after = raw.dueOn === null ? null : text(raw.dueOn) ?? null;
    considerScalar(input, "dueOn", row.dueOn, after, after === row.dueOn, diffs);
  }
  return applyObservedEntityCas({ entityKey: `task:${raw.taskId}`, preview: finishMutable(input, diffs, TASK_MUTABLE_KEYS), observedEntityState: args.observedEntityState });
}

const PROFILE_FIELDS: Record<string, string[]> = {
  candidate_profile: ["fullName", "email", "phone", "address", "gender", "birthDate", "ethnicity", "politicalStatus", "nativePlace", "householdRegistration", "graduationCohort", "countryOrRegion", "wechatId", "qqNumber", "currentCity", "homeCity", "homeAddress", "phoneCountryCode", "linksData"],
  job_search_preference: ["targetRoles", "preferredCities", "preferredIndustries", "recruitmentTypes", "availability", "hardConstraints", "softPreferences"],
};

const MATERIAL_DETAIL_RELATIONS: Record<string, string> = {
  EDUCATION: "educationDetail",
  INTERNSHIP: "internshipDetail",
  PROJECT: "projectDetail",
  RESEARCH: "researchDetail",
  PUBLICATION: "publicationDetail",
  COMPETITION: "competitionDetail",
  CAMPUS_ACTIVITY: "campusActivityDetail",
  AWARD: "awardDetail",
  SKILL: "skillDetail",
  CERTIFICATION: "certificationDetail",
  LANGUAGE: "languageDetail",
};

function objectRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function parseDetailJsonObject(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined;
  } catch {
    return undefined;
  }
}

function sameDetailValue(kind: DetailFieldKind, before: unknown, after: unknown): boolean {
  const left = before === undefined ? null : before;
  const right = after === undefined ? null : after;
  if (left === null || right === null) return left === null && right === null;
  if (kind === "datetime") {
    const leftMs = left instanceof Date ? left.getTime() : dateMs(left);
    const rightMs = right instanceof Date ? right.getTime() : dateMs(right);
    return leftMs !== null && rightMs !== null && leftMs === rightMs;
  }
  return left === right;
}

function detailDisplayValue(value: unknown): unknown {
  return value instanceof Date ? value.toISOString() : value;
}

export async function previewUpdateApplicationProfileWrite(args: {
  userId: string;
  rawInput: Raw;
  db?: Db;
  observedEntityState?: AgentConversationContextV1['observedEntityState'];
}): Promise<AgentWriteDiffPreview> {
  const db = args.db ?? prisma;
  const raw = args.rawInput;
  const input: Raw = { ...raw };
  const diffs: AgentWriteFieldDiff[] = [];
  const section = text(raw.section);
  if (section === "candidate_profile" || section === "job_search_preference") {
    const row = section === "candidate_profile"
      ? await db.candidateProfile.findUnique({ where: { userId: args.userId } })
      : await db.jobSearchPreference.findUnique({ where: { userId: args.userId } });
    for (const field of PROFILE_FIELDS[section] ?? []) {
      if (raw[field] === undefined) continue;
      const after = raw[field] === null ? null : nullableText(raw[field]);
      const before = row ? (row as Record<string, unknown>)[field] ?? null : null;
      considerScalar(input, field, before, after, after === before, diffs);
    }
    return applyObservedEntityCas({ entityKey: `profile:${section}`, preview: finishMutable(input, diffs, PROFILE_FIELDS[section] ?? []), observedEntityState: args.observedEntityState });
  }
  if (section !== "material" || typeof raw.materialId !== "string") return blank(raw);
  const row = await db.careerMaterialItem.findFirst({
    where: { id: raw.materialId, userId: args.userId, archivedAt: null },
    select: {
      type: true,
      title: true,
      startDate: true,
      endDate: true,
      isCurrent: true,
      notes: true,
      educationDetail: true,
      internshipDetail: true,
      projectDetail: true,
      researchDetail: true,
      publicationDetail: true,
      competitionDetail: true,
      campusActivityDetail: true,
      awardDetail: true,
      skillDetail: true,
      certificationDetail: true,
      languageDetail: true,
    },
  });
  if (!row) return blank(raw);
  if (raw.title !== undefined) {
    const after = text(raw.title) ?? "";
    considerScalar(input, "title", row.title, after, after === row.title, diffs);
  }
  for (const field of ["startDate", "endDate"] as const) {
    if (raw[field] === undefined) continue;
    if (typeof raw[field] === "string" && !raw[field].trim()) {
      delete input[field];
      continue;
    }
    const beforeMs = row[field]?.getTime() ?? null;
    const afterMs = raw[field] === null ? null : dateMs(raw[field]);
    if (raw[field] !== null && afterMs === null) continue;
    considerScalar(input, field, isoOfMs(beforeMs), raw[field], afterMs === beforeMs, diffs);
  }
  if (raw.isCurrent !== undefined) {
    considerScalar(input, "isCurrent", row.isCurrent, raw.isCurrent === true, (raw.isCurrent === true) === row.isCurrent, diffs);
  }
  if (raw.notes !== undefined) {
    const after = nullableText(raw.notes);
    considerScalar(input, "notes", row.notes, after, after === row.notes, diffs);
  }

  const detailRelation = MATERIAL_DETAIL_RELATIONS[row.type];
  const currentDetail = objectRecord(detailRelation ? (row as Record<string, unknown>)[detailRelation] : undefined);
  const changedDetailForTitle: Record<string, unknown> = {};
  if (raw.detailJson !== undefined) {
    const parsedDetail = parseDetailJsonObject(raw.detailJson);
    let sanitizedDetail: Record<string, unknown> | undefined;
    if (parsedDetail) {
      try {
        sanitizedDetail = sanitizeApplicationMaterialDetail(row.type, parsedDetail);
      } catch {
        sanitizedDetail = undefined;
      }
    }
    if (parsedDetail && sanitizedDetail) {
      const allowlist = APPLICATION_PROFILE_DETAIL_FIELDS[row.type as keyof typeof APPLICATION_PROFILE_DETAIL_FIELDS] as Record<string, DetailFieldKind>;
      const nextDetailInput: Raw = {};
      for (const key of Object.keys(parsedDetail)) {
        const kind = allowlist[key];
        if (!kind || !(key in sanitizedDetail)) {
          nextDetailInput[key] = parsedDetail[key];
          continue;
        }
        const before = currentDetail[key] ?? null;
        const after = sanitizedDetail[key] ?? null;
        if (sameDetailValue(kind, before, after)) continue;
        nextDetailInput[key] = parsedDetail[key];
        changedDetailForTitle[key] = sanitizedDetail[key];
        diffs.push(diff(`detailJson.${key}`, detailDisplayValue(before), detailDisplayValue(after)));
      }
      if (Object.keys(nextDetailInput).length === 0) delete input.detailJson;
      else input.detailJson = JSON.stringify(nextDetailInput);
    }
  }

  if (
    row.type === "LANGUAGE" &&
    raw.title === undefined &&
    ("language" in changedDetailForTitle || "examOrLevel" in changedDetailForTitle)
  ) {
    try {
      const nextTitle = resolveApplicationMaterialTitle("LANGUAGE", row.title, {
        ...currentDetail,
        ...changedDetailForTitle,
      });
      if (nextTitle !== row.title) diffs.push(diff("title", row.title, nextTitle));
    } catch { /* invalid detail remains for execute-time validation */ }
  }
  return applyObservedEntityCas({ entityKey: `material:${raw.materialId}`, preview: finishMutable(input, diffs, PROFILE_MATERIAL_MUTABLE_KEYS), observedEntityState: args.observedEntityState });
}

// ---------------------------------------------------------------------------
// AWR-S1: question-bank write preview.
//
// Unlike the CAS-guarded writes above, question protection is versioned by the
// proposal-frozen originalVersions: the session watermark has no question
// read capture boundary today, so applyObservedEntityCas would misclassify
// every first write as unobserved. The freeze-time hash comparison covers the
// waiting-period overwrite deterministically instead.
// ---------------------------------------------------------------------------

export type QuestionsWritePreview = AgentWriteDiffPreview & {
  /** Per-item duplicate pre-screening for action='create'. */
  createItems?: { index: number; question: string; duplicate: boolean; existingQuestionId?: string }[];
};

export async function previewQuestionsWrite(args: {
  userId: string;
  rawInput: Raw;
  db?: Db;
}): Promise<QuestionsWritePreview> {
  const db = args.db ?? prisma;
  const raw = args.rawInput;

  if (raw.action === "create") {
    const items = Array.isArray(raw.items) ? raw.items : [];
    const existingRows = await db.question.findMany({
      where: { createdBy: args.userId, deletedAt: null, isActive: true },
      select: { id: true, question: true },
    });
    const existingByKey = new Map<string, string>();
    for (const row of existingRows) {
      const key = normalizeQuestionKey(row.question);
      if (!existingByKey.has(key)) existingByKey.set(key, row.id);
    }
    const batchKeys = new Set<string>();
    const createItems = items.flatMap((item, index) => {
      if (!item || typeof item !== "object") return [];
      const question = typeof (item as Raw).question === "string" ? String((item as Raw).question) : "";
      if (!question.trim()) return [];
      const key = normalizeQuestionKey(question);
      const existingQuestionId = existingByKey.get(key);
      const duplicate = existingQuestionId !== undefined || batchKeys.has(key);
      batchKeys.add(key);
      return [{
        index,
        question: question.trim(),
        duplicate,
        ...(existingQuestionId ? { existingQuestionId } : {}),
      }];
    });
    const input: Raw = { ...raw };
    return {
      input,
      changedFields: [],
      fieldDiffs: [],
      // An all-duplicate batch performs zero writes; skipping the approval
      // card and executing directly gives the model the duplicate breakdown
      // as immediate feedback instead of a waste confirmation.
      noChanges: createItems.length > 0 && createItems.every((item) => item.duplicate),
      createItems,
    };
  }

  if (raw.action !== "update" || typeof raw.questionId !== "string" || !raw.questionId.trim()) {
    return blank(raw);
  }
  const questionId = raw.questionId.trim();
  const row = await db.question.findFirst({
    where: { id: questionId, createdBy: args.userId, deletedAt: null, isActive: true },
    select: {
      id: true,
      question: true,
      answer: true,
      folder: { select: { name: true } },
      tags: { select: { id: true, value: true, label: true } },
    },
  });
  if (!row) {
    // A stale/hallucinated target can only fail after approval. Send the
    // corrective target error back immediately instead of freezing a waste
    // confirmation card with no stem, folder, diff, or CAS evidence.
    return { ...blank(raw), inputError: QUESTION_WRITE_TARGET_UNAVAILABLE_ERROR };
  }

  const inputError =
    typeof raw.answer === "string" && questionAnswerRendersEmpty(raw.answer)
      ? QUESTION_ANSWER_EMPTY_RENDER_ERROR
      : undefined;

  const semantic = diffQuestionUpdateInput(row, {
    ...(typeof raw.question === "string" ? { question: raw.question } : {}),
    ...(typeof raw.answer === "string" ? { answer: raw.answer } : {}),
    ...(Array.isArray(raw.tags) ? { tags: raw.tags.filter((tag): tag is string => typeof tag === "string") } : {}),
  });

  const input: Raw = { action: "update", questionId, ...semantic.changedInput };
  const result = finish(input, semantic.diffs) as QuestionsWritePreview;
  if (inputError) result.inputError = inputError;
  result.originalVersions = questionWriteOriginalVersions(row);
  result.target = {
    questionId: row.id,
    question: row.question,
    folder: row.folder?.name ?? null,
  };
  return result;
}

// ---------------------------------------------------------------------------
// DECK-STUDIO-S3: presentation-deck write preview. The slidesHash row is the
// CAS-tracked fingerprint of the whole canonical slide array; human-readable
// slide detail rides in the approval body, not the diff list. Archived decks
// surface as inputError (never a waste card) exactly like foreign/missing ids.
// ---------------------------------------------------------------------------

const DECK_WRITE_MUTABLE_INPUT_KEYS = ["title", "category", "themeId", "slides", "slideId", "slide"] as const;

export async function previewDeckWrite(args: {
  userId: string;
  rawInput: Raw;
  db?: Db;
  observedEntityState?: AgentConversationContextV1["observedEntityState"];
}): Promise<AgentWriteDiffPreview> {
  const db = args.db ?? prisma;
  const raw = args.rawInput;
  const validated = validateDeckWriteInput(raw);
  if (!validated.ok) {
    return { ...blank(raw), inputError: validated.error };
  }
  const data = validated.data;

  if (data.action === "create") {
    const input: Raw = { ...data };
    const diffs: AgentWriteFieldDiff[] = [
      diff("title", null, data.title),
      diff("category", null, data.category),
      diff("themeId", null, data.themeId),
    ];
    if (data.slides !== undefined) {
      const serialized = serializeDeckSlidesOrError(data.slides);
      if (!serialized.ok) return { ...blank(raw), inputError: serialized.error };
      diffs.push(diff("slidesHash", null, deckSlidesHash(serialized.slidesJson)));
    }
    const result = finish(input, diffs);
    result.noChanges = false;
    result.target = { title: String(data.title), category: String(data.category) };
    return result;
  }

  const deckId = String(data.deckId);
  const row = await db.presentationDeck.findFirst({
    where: { id: deckId, userId: args.userId, archivedAt: null },
    select: { title: true, category: true, themeId: true, slidesJson: true },
  });
  if (!row) {
    return {
      ...blank(raw),
      inputError:
        "No active deck with this id exists. It may have been archived or deleted — use list_decks to see the decks currently available, then retry against an active deck.",
    };
  }

  const input: Raw = { ...data };
  const diffs: AgentWriteFieldDiff[] = [];
  if (data.title !== undefined) {
    considerScalar(input, "title", row.title, String(data.title), String(data.title) === row.title, diffs);
  }
  if (data.category !== undefined) {
    considerScalar(input, "category", row.category, String(data.category), String(data.category) === row.category, diffs);
  }
  if (data.themeId !== undefined) {
    considerScalar(input, "themeId", row.themeId, String(data.themeId), String(data.themeId) === row.themeId, diffs);
  }

  const currentSlidesHash = deckSlidesHash(row.slidesJson);
  const hasSlideWrite = data.slides !== undefined || data.slideId !== undefined;
  if (hasSlideWrite) {
    const resolved = resolveDeckSlidesUpdate({
      currentSlidesJson: row.slidesJson,
      ...(data.slides !== undefined ? { slides: data.slides } : {}),
      ...(data.slideId !== undefined ? { slideId: data.slideId } : {}),
      ...(data.slide !== undefined ? { slide: data.slide } : {}),
    });
    if (!resolved.ok) return { ...blank(raw), inputError: resolved.error };
    if (resolved.nextSlidesJson !== null && resolved.nextSlidesJson !== row.slidesJson) {
      diffs.push(diff("slidesHash", currentSlidesHash, deckSlidesHash(resolved.nextSlidesJson)));
    } else {
      delete input.slides;
      delete input.slideId;
      delete input.slide;
    }
  }

  const result = finishMutable(input, diffs, DECK_WRITE_MUTABLE_INPUT_KEYS);
  result.target = { deckId, title: row.title };
  // AWR-S1 freeze basis: every writable field is fingerprinted at preview
  // time, so even a field first introduced by an approval-time edit already
  // has a trusted baseline at execution. The persisted approval part carries
  // this through restarts exactly like questions_write originalVersions.
  result.originalVersions = deckWriteOriginalVersions(row);
  return applyObservedEntityCas({
    entityKey: `deck:${deckId}`,
    preview: result,
    observedEntityState: args.observedEntityState,
  });
}
