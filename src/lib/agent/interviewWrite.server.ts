import "server-only";

import type { Prisma, PrismaClient } from "@prisma/client";
import prisma from "@/lib/db";
import {
  DateTimeContractError,
  parseScheduledAtInput,
  runtimeTimeZone,
} from "@/lib/datetime";
import { CareerRuntimeError } from "@/lib/career/errors";
import { assertFullAbWritable } from "@/lib/career/capabilities";
import {
  ATTEMPT_OUTCOME,
  ATTEMPT_STAGE,
  COMPATIBILITY_PROCESS_STEPS,
  PROCESS_STEP_CATEGORY,
  PROCESS_STEP_SOURCE,
  PROCESS_STEP_STATUS,
} from "@/lib/career/identities";
import type { StepTimeInput } from "@/lib/career/applicationTimeline";
import type { AgentInterviewWriteInput } from "@/models/agent.schema";
import {
  assertInterviewReflectionStep,
  interviewReflectionSortOrder,
  nextReflectionCompletedAt,
  normalizeReflectionText,
  normalizeSaveInterviewReflectionItems,
} from "@/lib/career/interviewReflection";
import { syncProcessStepReminder } from "@/lib/reminders/reminderService";
import { refreshInterviewDebriefSearchDoc } from "@/lib/agent/conversationSearchIndex.server";
import { AgentInterviewWriteSchema } from "@/models/agent.schema";
import type { AgentInterviewWriteResult } from "@/models/agent.model";
import { log } from "@/lib/telemetry";
import { previewInterviewWrite } from "./writeDiffPreview.server";
import { applyExactTextPatch } from "./writeDiffs";
import type { AgentConversationContextV1 } from "./conversationContext";

// The write module runs inside the caller's transaction (conversation
// checkpoint, harness dispatch, or its own db.$transaction for the native
// bridge). It mirrors ApplicationService's step/reflection internals on the
// transaction client rather than calling the service — those methods open
// their own transactions, which cannot nest inside an interactive tx.

const RESERVED_SORT_ORDERS = new Set<number>([
  COMPATIBILITY_PROCESS_STEPS.INTERVIEW.sortOrder,
  COMPATIBILITY_PROCESS_STEPS.OFFER.sortOrder,
]);

function allocateUserSortOrder(maxSortOrder: number | null): number {
  let next = (maxSortOrder ?? 0) + 10;
  while (RESERVED_SORT_ORDERS.has(next)) next += 10;
  return next;
}

function isCompletedStep(step: { completedAt: Date | null; status: string }) {
  return (
    step.completedAt != null || step.status === PROCESS_STEP_STATUS.COMPLETED
  );
}

async function requireOwnedStep(
  tx: Prisma.TransactionClient,
  userId: string,
  stepId: string,
) {
  const existing = await tx.applicationProcessStep.findFirst({
    where: { id: stepId, applicationAttempt: { userId } },
    include: {
      applicationAttempt: {
        select: {
          id: true,
          jobOpportunityId: true,
          jobOpportunity: {
            select: { archivedAt: true, title: true, company: { select: { label: true } } },
          },
        },
      },
    },
  });
  if (!existing) {
    throw new CareerRuntimeError("PROCESS_STEP_NOT_FOUND", "Process step not found");
  }
  if (existing.applicationAttempt.jobOpportunity.archivedAt !== null) {
    throw new CareerRuntimeError(
      "OPPORTUNITY_ARCHIVED",
      "This job is archived. Restore it to edit.",
    );
  }
  return existing;
}

function assertInterviewStep(step: { category: string }) {
  if (step.category !== PROCESS_STEP_CATEGORY.INTERVIEW) {
    throw new CareerRuntimeError(
      "INTERVIEW_STEP_CATEGORY_INVALID",
      "This process step is not an interview round",
    );
  }
}

// scheduledAt only: the wall-time contract rejects a bare date, and a null
// input clears the column triple.
function scheduledTimeWrite(
  input: StepTimeInput | Date | null,
  timeZone: string,
): Record<string, Date | string | null> {
  const cleared = {
    scheduledAt: null as Date | null,
    scheduledAtPrecision: null as string | null,
    scheduledAtZone: null as string | null,
  };
  if (input === null || input === undefined) return cleared;
  if (input instanceof Date) return { ...cleared, scheduledAt: input };
  try {
    if (input.kind === "dateOnly") {
      throw new CareerRuntimeError(
        "PROCESS_STEP_SCHEDULE_INVALID",
        "A scheduled time needs both a date and a time of day",
      );
    }
    const value = parseScheduledAtInput(
      { date: input.date, hour: input.hour, minute: input.minute },
      timeZone,
    );
    if (value.kind !== "instant") {
      throw new Error("unexpected scheduled time parse result");
    }
    return {
      scheduledAt: new Date(value.iso),
      scheduledAtPrecision: value.precision,
      scheduledAtZone: timeZone,
    };
  } catch (error) {
    if (error instanceof DateTimeContractError) {
      throw new CareerRuntimeError("PROCESS_STEP_SCHEDULE_INVALID", error.message);
    }
    throw error;
  }
}

async function createAttemptInTx(
  tx: Prisma.TransactionClient,
  userId: string,
  jobOpportunityId: string,
) {
  return tx.applicationAttempt.create({
    data: {
      userId,
      jobOpportunityId,
      channelLabel: "USER",
      currentStageCategory: ATTEMPT_STAGE.DRAFT,
      outcome: ATTEMPT_OUTCOME.ACTIVE,
      createdVia: "USER",
    },
  });
}

async function resolveAttemptForNewStep(
  tx: Prisma.TransactionClient,
  userId: string,
  jobOpportunityId: string,
  requestedAttemptId: string | null,
) {
  if (requestedAttemptId) {
    const attempt = await tx.applicationAttempt.findFirst({
      where: { id: requestedAttemptId, userId },
      include: { jobOpportunity: { select: { archivedAt: true } } },
    });
    if (!attempt) {
      throw new CareerRuntimeError("ATTEMPT_NOT_FOUND", "Application attempt not found");
    }
    if (attempt.jobOpportunityId !== jobOpportunityId) {
      throw new CareerRuntimeError(
        "ATTEMPT_OPPORTUNITY_MISMATCH",
        "Application attempt does not belong to this opportunity",
      );
    }
    if (attempt.archivedAt !== null || attempt.jobOpportunity.archivedAt !== null) {
      throw new CareerRuntimeError(
        "ATTEMPT_ARCHIVED",
        "Archived application attempts cannot accept process steps",
      );
    }
    return attempt;
  }
  const candidates = await tx.applicationAttempt.findMany({
    where: { jobOpportunityId, userId, archivedAt: null },
    orderBy: { createdAt: "desc" },
    select: { id: true, channelLabel: true },
  });
  if (candidates.length === 0) {
    return createAttemptInTx(tx, userId, jobOpportunityId);
  }
  if (candidates.length > 1) {
    throw new CareerRuntimeError(
      "PROCESS_STEP_ATTEMPT_AMBIGUOUS",
      `This job has several application attempts; retry with attemptId set to one of: ${candidates
        .map((c) => `${c.id} (${c.channelLabel})`)
        .join(", ")}`,
    );
  }
  return candidates[0];
}

async function markStepTerminal(
  tx: Prisma.TransactionClient,
  userId: string,
  step: { id: string; status: string; completedAt: Date | null; source: string },
  status: "completed" | "cancelled",
) {
  const target =
    status === "completed"
      ? PROCESS_STEP_STATUS.COMPLETED
      : PROCESS_STEP_STATUS.CANCELLED;
  if (status === "cancelled" && step.source !== PROCESS_STEP_SOURCE.USER) {
    throw new CareerRuntimeError(
      "PROCESS_STEP_CANCEL_NOT_ALLOWED",
      "Only user-created process steps can be cancelled",
    );
  }
  // Terminal rows are idempotent: a completed round cannot be cancelled and
  // a cancelled round stays cancelled — a retried write never flips a fact.
  if (isCompletedStep(step) || step.status === PROCESS_STEP_STATUS.CANCELLED) {
    return;
  }
  await tx.applicationProcessStep.updateMany({
    where: {
      id: step.id,
      completedAt: null,
      status: {
        notIn: [PROCESS_STEP_STATUS.COMPLETED, PROCESS_STEP_STATUS.CANCELLED],
      },
    },
    data: {
      status: target,
      completedAt: new Date(),
      completedAtPrecision: "fullInstant",
    },
  });
  await syncProcessStepReminder(tx, userId, step.id);
}

async function upsertInterviewDetail(
  tx: Prisma.TransactionClient,
  stepId: string,
  patch: Record<string, unknown>,
): Promise<void> {
  const existing = await tx.applicationInterviewDetail.findUnique({
    where: { applicationProcessStepId: stepId },
    select: { id: true },
  });
  if (!existing) {
    await tx.applicationInterviewDetail.create({
      data: { applicationProcessStepId: stepId, ...patch },
    });
    return;
  }
  await tx.applicationInterviewDetail.update({
    where: { id: existing.id },
    data: patch,
  });
}

type ApplyCtx = {
  userId: string;
  timeZone: string;
  env?: NodeJS.ProcessEnv;
};

async function applyUpsertRound(
  tx: Prisma.TransactionClient,
  ctx: ApplyCtx,
  input: {
    jobId?: string;
    stepId?: string;
    attemptId?: string;
    label?: string;
    scheduledDate?: string;
    scheduledHour?: number;
    scheduledMinute?: number;
    format?: string;
    status?: "scheduled" | "completed" | "cancelled";
    result?: string;
    notes?: string;
  },
): Promise<AgentInterviewWriteResult> {
  const requestedAttemptId =
    typeof input.attemptId === "string" && input.attemptId.trim()
      ? input.attemptId.trim()
      : null;
  const label = typeof input.label === "string" ? input.label.trim() : "";
  const scheduleProvided =
    input.scheduledDate !== undefined ||
    input.scheduledHour !== undefined ||
    input.scheduledMinute !== undefined;
  if (scheduleProvided && (!input.scheduledDate || input.scheduledHour === undefined)) {
    throw new CareerRuntimeError(
      "PROCESS_STEP_SCHEDULE_INVALID",
      "Setting an interview time needs both scheduledDate (YYYY-MM-DD) and scheduledHour (0-23); omit the schedule fields to leave the time unset or unchanged",
    );
  }
  const scheduleInput: StepTimeInput | undefined = scheduleProvided
    ? {
        kind: "wallTime",
        date: input.scheduledDate!,
        hour: input.scheduledHour!,
        minute: input.scheduledMinute ?? 0,
      }
    : undefined;

  let step: {
    id: string;
    applicationAttemptId: string;
    category: string;
    label: string;
    status: string;
    completedAt: Date | null;
    source: string;
  } | null = null;
  let jobId: string | null = null;
  let attemptId: string | null = null;
  let created = false;

  if (input.stepId) {
    const owned = await requireOwnedStep(tx, ctx.userId, input.stepId);
    assertInterviewStep(owned);
    step = owned;
    jobId = owned.applicationAttempt.jobOpportunityId;
    attemptId = owned.applicationAttemptId;
  } else {
    if (!input.jobId) {
      throw new CareerRuntimeError(
        "INTERVIEW_JOB_REQUIRED",
        "Creating an interview round needs jobId (or the job open on the page)",
      );
    }
    if (!label) {
      throw new CareerRuntimeError(
        "PROCESS_STEP_LABEL_REQUIRED",
        "Creating an interview round needs a label such as 一面 or HR 面",
      );
    }
    // Same writer lock the service takes: serialize concurrent writes on the
    // opportunity row before reading attempt state.
    const locked = await tx.$executeRaw`UPDATE "JobOpportunity" SET "id" = "id" WHERE "id" = ${input.jobId} AND "userId" = ${ctx.userId}`;
    if (locked !== 1) {
      throw new CareerRuntimeError("OPPORTUNITY_NOT_FOUND", "Opportunity not found");
    }
    const opportunity = await tx.jobOpportunity.findFirstOrThrow({
      where: { id: input.jobId },
      select: { archivedAt: true },
    });
    if (opportunity.archivedAt !== null) {
      throw new CareerRuntimeError(
        "OPPORTUNITY_ARCHIVED",
        "This job is archived. Restore it to edit.",
      );
    }
    const attempt = await resolveAttemptForNewStep(
      tx,
      ctx.userId,
      input.jobId,
      requestedAttemptId,
    );
    jobId = input.jobId;
    attemptId = attempt.id;

    // Idempotent upsert: a same-label INTERVIEW round on the attempt is
    // updated, never duplicated — a replayed/retried call converges.
    const siblings = await tx.applicationProcessStep.findMany({
      where: {
        applicationAttemptId: attempt.id,
        category: PROCESS_STEP_CATEGORY.INTERVIEW,
      },
      select: { id: true, label: true, status: true, completedAt: true, source: true, applicationAttemptId: true, category: true },
    });
    const wanted = label.toLowerCase();
    step =
      siblings.find((s) => s.label.trim().toLowerCase() === wanted) ?? null;
  }

  const formatText =
    typeof input.format === "string" && input.format.trim()
      ? input.format.trim()
      : null;

  if (step) {
    // Update path — mirrors updateUserProcessStep for the step row itself:
    // terminal or system-owned rows do not take label/schedule edits, while
    // notes/result and the interview-format fact remain recordable.
    const restricted = isCompletedStep(step) || step.source !== PROCESS_STEP_SOURCE.USER;
    const data: Record<string, unknown> = {
      notes: input.notes === undefined ? undefined : input.notes,
      result: input.result === undefined ? undefined : input.result,
    };
    if (!restricted) {
      if (label) data.label = label;
      if (scheduleInput !== undefined) {
        Object.assign(data, scheduledTimeWrite(scheduleInput, ctx.timeZone));
      }
    }
    const updated = await tx.applicationProcessStep.update({
      where: { id: step.id },
      data,
    });
    if (formatText !== null) {
      await upsertInterviewDetail(tx, step.id, { interviewFormat: formatText });
    }
    await syncProcessStepReminder(tx, ctx.userId, step.id);
    if (input.status === "completed" || input.status === "cancelled") {
      await markStepTerminal(tx, ctx.userId, { ...step, id: updated.id }, input.status);
    }
    step = { ...step, ...updated };
  } else {
    // Create path.
    const max = await tx.applicationProcessStep.aggregate({
      where: { applicationAttemptId: attemptId! },
      _max: { sortOrder: true },
    });
    const createdStep = await tx.applicationProcessStep.create({
      data: {
        applicationAttemptId: attemptId!,
        category: PROCESS_STEP_CATEGORY.INTERVIEW,
        label,
        sortOrder: allocateUserSortOrder(max._max.sortOrder),
        status: PROCESS_STEP_STATUS.PENDING,
        ...(scheduleInput !== undefined
          ? scheduledTimeWrite(scheduleInput, ctx.timeZone)
          : {}),
        notes: input.notes ?? null,
        result: input.result ?? null,
        source: PROCESS_STEP_SOURCE.USER,
      },
    });
    created = true;
    step = createdStep;
    if (formatText !== null) {
      await upsertInterviewDetail(tx, createdStep.id, {
        interviewFormat: formatText,
      });
    }
    await syncProcessStepReminder(tx, ctx.userId, createdStep.id);
    if (input.status === "completed" || input.status === "cancelled") {
      await markStepTerminal(tx, ctx.userId, createdStep, input.status);
    }
  }

  const fresh = await tx.applicationProcessStep.findUniqueOrThrow({
    where: { id: step!.id },
  });
  const opportunity = await tx.jobOpportunity.findFirst({
    where: { id: jobId! },
    select: { title: true, company: { select: { label: true } } },
  });
  return {
    status: "ok",
    action: "upsert_round",
    saved: true,
    created,
    stepId: fresh.id,
    jobId: jobId!,
    jobTitle: opportunity?.title ?? null,
    company: opportunity?.company?.label ?? null,
    label: fresh.label,
    roundStatus: fresh.status,
    scheduledAt: fresh.scheduledAt ? fresh.scheduledAt.toISOString() : null,
  };
}

async function applySavePrep(
  tx: Prisma.TransactionClient,
  ctx: ApplyCtx,
  input: { stepId?: string; prepPoints?: string[] },
): Promise<AgentInterviewWriteResult> {
  if (!input.stepId) {
    throw new CareerRuntimeError(
      "INTERVIEW_STEP_REQUIRED",
      "save_prep needs a stepId from list_interviews",
    );
  }
  const step = await requireOwnedStep(tx, ctx.userId, input.stepId);
  assertInterviewStep(step);
  if (input.prepPoints === undefined) {
    throw new CareerRuntimeError(
      "INTERVIEW_PREP_POINTS_REQUIRED",
      "save_prep needs prepPoints; pass an empty array to clear the stored prep list",
    );
  }
  const points = input.prepPoints
    .map((p) => p.trim())
    .filter((p) => p.length > 0);

  const existing = await tx.applicationInterviewDetail.findUnique({
    where: { applicationProcessStepId: step.id },
    select: { id: true, structuredData: true },
  });
  const existingData = (() => {
    if (!existing?.structuredData) return {};
    try {
      const parsed = JSON.parse(existing.structuredData) as unknown;
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? { ...(parsed as Record<string, unknown>) }
        : {};
    } catch {
      return {};
    }
  })();
  const base = existingData;
  if (points.length > 0) {
    base.prep = { points, savedAt: new Date().toISOString() };
  } else {
    delete base.prep;
  }
  const structuredData = JSON.stringify(base);
  if (!existing) {
    await tx.applicationInterviewDetail.create({
      data: { applicationProcessStepId: step.id, structuredData },
    });
  } else {
    await tx.applicationInterviewDetail.update({
      where: { id: existing.id },
      data: { structuredData },
    });
  }
  const opportunity = step.applicationAttempt.jobOpportunity;
  return {
    status: "ok",
    action: "save_prep",
    saved: true,
    stepId: step.id,
    jobId: step.applicationAttempt.jobOpportunityId,
    jobTitle: opportunity.title ?? null,
    company: opportunity.company?.label ?? null,
    label: step.label,
    prepCount: points.length,
  };
}

async function applySaveReflection(
  tx: Prisma.TransactionClient,
  ctx: ApplyCtx,
  input: {
    stepId?: string;
    reflectionText?: string;
    reflectionTextPatch?: { oldText: string; newText: string };
    reflectionItems?: { questionText: string; answerNotes?: string }[];
    reflectionCompleted?: boolean;
  },
): Promise<AgentInterviewWriteResult> {
  if (!input.stepId) {
    throw new CareerRuntimeError(
      "INTERVIEW_STEP_REQUIRED",
      "save_reflection needs a stepId from list_interviews",
    );
  }
  const step = await requireOwnedStep(tx, ctx.userId, input.stepId);
  assertInterviewReflectionStep(step.category);
  let effectiveReflectionText = input.reflectionText;
  if (input.reflectionTextPatch) {
    if (input.reflectionText !== undefined) {
      throw new CareerRuntimeError(
        "INTERVIEW_REFLECTION_PATCH_CONFLICT",
        "Pass either reflectionText for a full replacement or reflectionTextPatch for a local edit, not both.",
      );
    }
    const detailForPatch = await tx.applicationInterviewDetail.findUnique({
      where: { applicationProcessStepId: step.id },
      select: { reflectionText: true },
    });
    const patched = applyExactTextPatch({
      currentText: detailForPatch?.reflectionText ?? "",
      oldText: input.reflectionTextPatch.oldText,
      newText: input.reflectionTextPatch.newText,
    });
    if (!patched.ok) {
      throw new CareerRuntimeError("INTERVIEW_REFLECTION_PATCH_MISMATCH", patched.error);
    }
    effectiveReflectionText = patched.text;
  }
  const textProvided = effectiveReflectionText !== undefined;
  const itemsProvided = input.reflectionItems !== undefined;
  if (!textProvided && !itemsProvided && input.reflectionCompleted === undefined) {
    throw new CareerRuntimeError(
      "INTERVIEW_REFLECTION_INPUT_REQUIRED",
      "save_reflection needs reflectionText, reflectionTextPatch, reflectionItems, or reflectionCompleted",
    );
  }
  const reflectionText = normalizeReflectionText(effectiveReflectionText);
  const items = normalizeSaveInterviewReflectionItems(
    (input.reflectionItems ?? []).map((item) => ({
      questionText: item.questionText,
      answerNotes: item.answerNotes ?? null,
    })),
  );
  const emptySave =
    (!textProvided || reflectionText === null) &&
    (!itemsProvided || items.length === 0);

  const existingDetail = await tx.applicationInterviewDetail.findUnique({
    where: { applicationProcessStepId: step.id },
    include: { reflectionItems: true },
  });
  // Mirrors the service's early return: an empty save with no mark request on
  // a fresh step writes nothing at all.
  if (!existingDetail && emptySave && input.reflectionCompleted !== true) {
    const opportunity = step.applicationAttempt.jobOpportunity;
    return {
      status: "ok",
      action: "save_reflection",
      saved: true,
      stepId: step.id,
      jobId: step.applicationAttempt.jobOpportunityId,
      jobTitle: opportunity.title ?? null,
      company: opportunity.company?.label ?? null,
      label: step.label,
      reflectionCompletedAt: null,
      reflectionItemCount: 0,
    };
  }

  const detail =
    existingDetail ??
    (await tx.applicationInterviewDetail.create({
      data: { applicationProcessStepId: step.id },
      include: { reflectionItems: true },
    }));

  // Agent-supplied items are all new writes (no item ids cross the tool
  // boundary). Supplying the array replaces it wholesale; omitting it preserves
  // the existing items so a mark-only save cannot erase the debrief.
  if (itemsProvided) {
    if (detail.reflectionItems.length > 0) {
      await tx.applicationInterviewReflectionItem.deleteMany({
        where: { applicationInterviewDetailId: detail.id },
      });
    }
    for (const [index, item] of items.entries()) {
      await tx.applicationInterviewReflectionItem.create({
        data: {
          applicationInterviewDetailId: detail.id,
          questionText: item.questionText,
          answerNotes: item.answerNotes,
          sortOrder: interviewReflectionSortOrder(index),
          sourceKind: item.sourceKind,
          sourceQuestionId: item.sourceQuestionId,
        },
      });
    }
  }

  const updatedDetail = await tx.applicationInterviewDetail.update({
    where: { id: detail.id },
    data: {
      ...(textProvided ? { reflectionText } : {}),
      reflectionCompletedAt: nextReflectionCompletedAt(
        existingDetail?.reflectionCompletedAt,
        input.reflectionCompleted,
        new Date(),
      ),
    },
  });
  // The saved debrief re-indexes in the same transaction — an emptied
  // reflection drops out of the search mirror entirely.
  await refreshInterviewDebriefSearchDoc(tx, {
    userId: ctx.userId,
    applicationProcessStepId: step.id,
  });

  const opportunity = step.applicationAttempt.jobOpportunity;
  return {
    status: "ok",
    action: "save_reflection",
    saved: true,
    stepId: step.id,
    jobId: step.applicationAttempt.jobOpportunityId,
    jobTitle: opportunity.title ?? null,
    company: opportunity.company?.label ?? null,
    label: step.label,
    reflectionCompletedAt: updatedDetail.reflectionCompletedAt
      ? updatedDetail.reflectionCompletedAt.toISOString()
      : null,
    reflectionItemCount: itemsProvided ? items.length : detail.reflectionItems.length,
  };
}

/** Runs one validated interview_write input inside the caller's transaction. */
export async function applyInterviewWriteInTx(
  tx: Prisma.TransactionClient,
  ctx: ApplyCtx,
  input: AgentInterviewWriteInput,
): Promise<AgentInterviewWriteResult> {
  await assertFullAbWritable(tx, ctx.env);
  switch (input.action) {
    case "upsert_round":
      return applyUpsertRound(tx, ctx, input);
    case "save_prep":
      return applySavePrep(tx, ctx, input);
    case "save_reflection":
      return applySaveReflection(tx, ctx, input);
  }
}

/** Shared direct / approved executor — owns its transaction like the other
 *  local proposal write executors. */
export async function executeInterviewWrite(input: {
  userId: string;
  rawInput: unknown;
  pageJobId?: string | null;
  timeZone?: string;
  db?: PrismaClient;
  env?: NodeJS.ProcessEnv;
  observedEntityState?: AgentConversationContextV1["observedEntityState"];
}): Promise<AgentInterviewWriteResult> {
  const db = input.db ?? prisma;
  const parsed = AgentInterviewWriteSchema.safeParse(input.rawInput ?? {});
  if (!parsed.success) {
    return {
      status: "failed",
      action: "unknown",
      saved: false,
      message: parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`)
        .join("; "),
    };
  }
  const data = parsed.data;
  const raw = { ...(data as Record<string, unknown>) };
  if (raw.jobId === undefined && input.pageJobId && data.action === "upsert_round") {
    raw.jobId = input.pageJobId;
  }
  const writePreview = await previewInterviewWrite({
    userId: input.userId,
    rawInput: raw,
    db,
    observedEntityState: input.observedEntityState,
  });
  if (writePreview.noChanges) {
    return {
      status: "ok",
      action: data.action,
      saved: true,
      stepId: writePreview.target?.stepId ?? "",
      jobId: writePreview.target?.jobId ?? "",
      noChanges: true,
      changedFields: [],
      fieldDiffs: [],
    };
  }
  const effectiveRaw = writePreview.input;
  const timeZone = input.timeZone ?? runtimeTimeZone();
  try {
    const result = await db.$transaction((tx) =>
      applyInterviewWriteInTx(
        tx,
        { userId: input.userId, timeZone, env: input.env },
        { ...effectiveRaw, action: data.action },
      ),
    );
    return result.status === "ok"
      ? { ...result, fieldDiffs: writePreview.fieldDiffs }
      : result;
  } catch (error) {
    if (error instanceof CareerRuntimeError) {
      return {
        status: "failed",
        action: data.action,
        saved: false,
        code: error.code,
        message: error.message,
      };
    }
    log.error("[interview-write] write failed", { error: String(error) });
    return {
      status: "failed",
      action: data.action,
      saved: false,
      message: "Saving the interview record failed. Try again, or edit it from the job page.",
    };
  }
}
