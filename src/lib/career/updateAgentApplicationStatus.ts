import type { Prisma, PrismaClient } from "@prisma/client";
import prisma from "@/lib/db";
import { assertFullAbWritable } from "./capabilities";
import { ApplicationService } from "./applicationService";
import { OpportunityService } from "./opportunityService";
import {
  ATTEMPT_OUTCOME,
  ATTEMPT_STAGE,
  OPPORTUNITY_STATUS,
  PROCESS_STEP_STATUS,
  PROCESS_STEP_SOURCE,
} from "./identities";
import { deriveUiStatus, pickLatestAttempt, planUiStatusWrite } from "./uiStatus";
import { syncProcessStepReminder } from "@/lib/reminders/reminderService";

export type UpdateAgentApplicationStepInput = {
  category: string;
  label: string;
  result?: "passed" | "failed";
  scheduledAt?: Date;
  notes?: string;
};

export type UpdateAgentApplicationStatusInput = {
  status?: string;
  appliedDate?: Date;
  step?: UpdateAgentApplicationStepInput;
};

export type AgentApplicationStepWrite = {
  id: string;
  label: string;
  result: string | null;
  created: boolean;
};

export type UpdateAgentApplicationStatusOutcome =
  | {
      kind: "updated" | "unchanged";
      jobOpportunityId: string;
      status: string;
      appliedDate: string | null;
      step?: AgentApplicationStepWrite;
    }
  | { kind: "not_found"; jobOpportunityId: string }
  | { kind: "archived"; jobOpportunityId: string };

const RESERVED_COMPATIBILITY_SORT_ORDERS = new Set<number>([20, 30]);

function allocateUserSortOrder(maxSortOrder: number | null): number {
  let next = (maxSortOrder ?? 0) + 10;
  while (RESERVED_COMPATIBILITY_SORT_ORDERS.has(next)) next += 10;
  return next;
}

function stepKey(label: string): string {
  return label.trim().replace(/\s+/g, " ").toLocaleLowerCase();
}

function iso(value: Date | null | undefined): string | null {
  return value ? value.toISOString() : null;
}

/**
 * Canonical Agent application-progress write. The overall pipeline state is
 * mapped through the same uiStatus contract as the Jobs form, while one
 * process step is keyed by (attempt, category, normalized label): reporting
 * the same round again updates that row instead of multiplying timeline
 * entries. Archived opportunities are hard read-only boundaries (D6).
 */
export async function updateAgentApplicationStatus(
  jobOpportunityId: string,
  input: UpdateAgentApplicationStatusInput,
  userId: string,
): Promise<UpdateAgentApplicationStatusOutcome> {
  return prisma.$transaction((tx) =>
    updateAgentApplicationStatusInTransaction(tx, jobOpportunityId, input, userId),
  );
}

export async function updateAgentApplicationStatusInTransaction(
  db: Prisma.TransactionClient,
  jobOpportunityId: string,
  input: UpdateAgentApplicationStatusInput,
  userId: string,
): Promise<UpdateAgentApplicationStatusOutcome> {
  await assertFullAbWritable(db);
  const opportunity = await db.jobOpportunity.findFirst({
    where: { id: jobOpportunityId, userId },
    select: { id: true, status: true, archivedAt: true, sourceUrl: true },
  });
  if (!opportunity) return { kind: "not_found", jobOpportunityId };
  if (opportunity.archivedAt !== null) {
    return { kind: "archived", jobOpportunityId };
  }

  const plan = input.status ? planUiStatusWrite(input.status) : { kind: "noop" as const };
  const normalizedStatus = input.status?.trim().toLowerCase();
  let changed = false;
  const opportunities = new OpportunityService(db, userId);
  const applications = new ApplicationService(
    db as unknown as PrismaClient,
    userId,
  );

  if (plan.kind === "expire-opportunity") {
    if (opportunity.status !== OPPORTUNITY_STATUS.EXPIRED) {
      await opportunities.updateSafe(jobOpportunityId, {
        status: OPPORTUNITY_STATUS.EXPIRED,
        closedAt: new Date(),
      });
      changed = true;
    }
  } else if (
    plan.kind === "attempt" &&
    opportunity.status === OPPORTUNITY_STATUS.EXPIRED
  ) {
    await opportunities.updateSafe(jobOpportunityId, {
      status: OPPORTUNITY_STATUS.UNKNOWN,
      closedAt: null,
    });
    changed = true;
  } else if (
    normalizedStatus === "draft" &&
    opportunity.status === OPPORTUNITY_STATUS.EXPIRED
  ) {
    const liveAttempts = await db.applicationAttempt.findMany({
      where: { jobOpportunityId, userId, archivedAt: null },
      select: {
        id: true,
        currentStageCategory: true,
        outcome: true,
        submittedAt: true,
        createdAt: true,
      },
    });
    const reopenedStatus = deriveUiStatus({
      archivedAt: opportunity.archivedAt,
      opportunityStatus: OPPORTUNITY_STATUS.UNKNOWN,
      attempt: pickLatestAttempt(liveAttempts),
    });
    if (reopenedStatus === "draft") {
      await opportunities.updateSafe(jobOpportunityId, {
        status: OPPORTUNITY_STATUS.UNKNOWN,
        closedAt: null,
      });
      changed = true;
    }
  }

  // Serialize attempt/step selection for this opportunity inside the caller's
  // transaction, mirroring createUserProcessStep's write lock.
  if (plan.kind === "attempt" || input.step) {
    await db.$executeRaw`UPDATE "JobOpportunity" SET "id" = "id" WHERE "id" = ${jobOpportunityId} AND "userId" = ${userId}`;
  }

  let attempt =
    plan.kind === "attempt" || input.step
      ? await db.applicationAttempt.findFirst({
          where: {
            jobOpportunityId,
            userId,
            archivedAt: null,
            outcome: { in: [ATTEMPT_OUTCOME.ACTIVE, ATTEMPT_OUTCOME.OFFER] },
          },
          orderBy: { createdAt: "desc" },
        })
      : null;

  if ((plan.kind === "attempt" || input.step) && !attempt) {
    attempt = await applications.ensureAttempt(
      {
        jobOpportunityId,
        channelLabel: "USER",
        sourceUrl: opportunity.sourceUrl,
      },
      db,
    );
    changed = true;
  }

  if (plan.kind === "attempt" && attempt) {
    const initialSubmission =
      plan.markSubmitted &&
      attempt.currentStageCategory === ATTEMPT_STAGE.DRAFT &&
      attempt.outcome === ATTEMPT_OUTCOME.ACTIVE &&
      attempt.submittedAt === null &&
      attempt.archivedAt === null;
    if (initialSubmission) {
      await applications.submitApplicationInTransaction(db, {
        attemptId: attempt.id,
        submittedAt: input.appliedDate,
      });
      changed = true;
    }

    const afterSubmit = await db.applicationAttempt.findUniqueOrThrow({
      where: { id: attempt.id },
    });
    if (afterSubmit.currentStageCategory !== plan.currentStageCategory) {
      await applications.updateStage(attempt.id, plan.currentStageCategory, db);
      changed = true;
    }
    if (afterSubmit.outcome !== plan.outcome) {
      await applications.recordOutcome(attempt.id, plan.outcome, db);
      changed = true;
    }
  }

  let stepWrite: AgentApplicationStepWrite | undefined;
  if (input.step && attempt) {
    const label = input.step.label.trim();
    const key = stepKey(label);
    const existingSteps = await db.applicationProcessStep.findMany({
      where: { applicationAttemptId: attempt.id, category: input.step.category },
      orderBy: { createdAt: "asc" },
      select: {
        id: true,
        label: true,
        status: true,
        result: true,
        scheduledAt: true,
        completedAt: true,
        notes: true,
      },
    });
    const sameRound = existingSteps.find((step) => stepKey(step.label) === key) ?? null;

    if (sameRound) {
      const resultSupplied = input.step.result !== undefined;
      const nextLabel = label;
      const nextScheduledAt =
        input.step.scheduledAt !== undefined
          ? input.step.scheduledAt
          : sameRound.scheduledAt;
      const nextNotes =
        input.step.notes !== undefined ? input.step.notes : sameRound.notes;
      const nextResult = resultSupplied
        ? (input.step.result ?? null)
        : sameRound.result;
      const nextStatus = resultSupplied
        ? PROCESS_STEP_STATUS.COMPLETED
        : sameRound.status;
      const nextCompletedAt = resultSupplied
        ? (sameRound.completedAt ?? new Date())
        : sameRound.completedAt;

      const differs =
        nextLabel !== sameRound.label ||
        nextScheduledAt?.getTime() !== sameRound.scheduledAt?.getTime() ||
        nextNotes !== sameRound.notes ||
        nextResult !== sameRound.result ||
        nextStatus !== sameRound.status ||
        nextCompletedAt?.getTime() !== sameRound.completedAt?.getTime();

      if (differs) {
        const updated = await db.applicationProcessStep.update({
          where: { id: sameRound.id },
          data: {
            label: nextLabel,
            scheduledAt: nextScheduledAt,
            scheduledAtPrecision: nextScheduledAt ? "fullInstant" : null,
            scheduledAtZone: null,
            notes: nextNotes,
            result: nextResult,
            status: nextStatus,
            completedAt: nextCompletedAt,
            completedAtPrecision: nextCompletedAt ? "fullInstant" : null,
          },
        });
        await syncProcessStepReminder(db, userId, updated.id);
        stepWrite = {
          id: updated.id,
          label: updated.label,
          result: updated.result,
          created: false,
        };
        changed = true;
      } else {
        stepWrite = {
          id: sameRound.id,
          label: sameRound.label,
          result: sameRound.result,
          created: false,
        };
      }
    } else {
      const max = await db.applicationProcessStep.aggregate({
        where: { applicationAttemptId: attempt.id },
        _max: { sortOrder: true },
      });
      const completed = input.step.result !== undefined;
      const created = await db.applicationProcessStep.create({
        data: {
          applicationAttemptId: attempt.id,
          category: input.step.category,
          label,
          sortOrder: allocateUserSortOrder(max._max.sortOrder),
          status: completed ? PROCESS_STEP_STATUS.COMPLETED : PROCESS_STEP_STATUS.PENDING,
          scheduledAt: input.step.scheduledAt ?? null,
          scheduledAtPrecision: input.step.scheduledAt ? "fullInstant" : null,
          scheduledAtZone: null,
          completedAt: completed ? new Date() : null,
          completedAtPrecision: completed ? "fullInstant" : null,
          result: input.step.result ?? null,
          notes: input.step.notes ?? null,
          source: PROCESS_STEP_SOURCE.USER,
        },
      });
      await syncProcessStepReminder(db, userId, created.id);
      stepWrite = {
        id: created.id,
        label: created.label,
        result: created.result,
        created: true,
      };
      changed = true;
    }
  }

  const finalOpportunity = await db.jobOpportunity.findUniqueOrThrow({
    where: { id: jobOpportunityId },
    select: { status: true, archivedAt: true },
  });
  const attempts = await db.applicationAttempt.findMany({
    where: { jobOpportunityId, userId },
    select: {
      id: true,
      currentStageCategory: true,
      outcome: true,
      submittedAt: true,
      createdAt: true,
    },
  });
  const latest = pickLatestAttempt(attempts);
  const uiStatus = deriveUiStatus({
    archivedAt: finalOpportunity.archivedAt,
    opportunityStatus: finalOpportunity.status,
    attempt: latest,
  });

  return {
    kind: changed ? "updated" : "unchanged",
    jobOpportunityId,
    status: uiStatus,
    appliedDate: iso(latest?.submittedAt),
    ...(stepWrite ? { step: stepWrite } : {}),
  };
}
