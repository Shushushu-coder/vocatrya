import type { Prisma, PrismaClient } from "@prisma/client";
import {
  DateTimeContractError,
  parseDeadlineAtInput,
  parseScheduledAtInput,
  runtimeTimeZone,
} from "@/lib/datetime";
import { CareerRuntimeError } from "./errors";
import {
  ATTEMPT_OUTCOME,
  ATTEMPT_STAGE,
  COMPATIBILITY_PROCESS_STEPS,
  isTerminalAttemptOutcome,
  PROCESS_STEP_CATEGORIES,
  PROCESS_STEP_SOURCE,
  PROCESS_STEP_STATUS,
} from "./identities";
import {
  type ApplicationTimelineDTO,
  declaredStepPrecision,
  type StepTimeInput,
  type SubmittedResumeBindingsDTO,
  type SubmittedResumeDTO,
  attemptSortKey,
  compareProcessSteps,
  toIso,
} from "./applicationTimeline";
import {
  assertInterviewReflectionStep,
  emptyInterviewReflection,
  isEmptyInterviewReflectionSave,
  interviewReflectionSortOrder,
  nextReflectionCompletedAt,
  normalizeReflectionText,
  normalizeSaveInterviewReflectionItems,
  toInterviewReflectionDTO,
  type InterviewReflectionDTO,
  type SaveInterviewReflectionInput,
} from "./interviewReflection";
import { ResumeVariantService } from "./resumeVariantService";
import {
  assertFullAbWritable,
  assertResumeV1Readable,
  assertResumeV1Writable,
} from "./capabilities";
import {
  cancelPendingReminder,
  syncProcessStepReminder,
} from "@/lib/reminders/reminderService";
import { REMINDER_SOURCE_TYPE } from "@/lib/reminders/shared";
import { resolveOwnedMappedOpportunityId } from "./legacyJobOpportunityMapping";
import {
  refreshInterviewDebriefSearchDoc,
  removeInterviewDebriefSearchDoc,
} from "@/lib/agent/conversationSearchIndex.server";

export type SubmissionProvenanceInput = {
  attemptId: string;
  submittedResumeVersionId?: string | null;
  submittedResumeArtifactId?: string | null;
  submittedAgainstJdVersionId?: string | null;
};
export type SubmitApplicationInput = SubmissionProvenanceInput & { submittedAt?: Date };

const RESERVED_COMPATIBILITY_SORT_ORDERS = new Set<number>([
  COMPATIBILITY_PROCESS_STEPS.INTERVIEW.sortOrder,
  COMPATIBILITY_PROCESS_STEPS.OFFER.sortOrder,
]);

function allocateUserSortOrder(maxSortOrder: number | null): number {
  let next = (maxSortOrder ?? 0) + 10;
  while (RESERVED_COMPATIBILITY_SORT_ORDERS.has(next)) {
    next += 10;
  }
  return next;
}

export class ApplicationService {
  constructor(
    private readonly db: PrismaClient,
    private readonly userId: string,
    private readonly env?: NodeJS.ProcessEnv,
  ) {}

  private async gate(): Promise<void> {
    await assertFullAbWritable(this.db, this.env);
  }

  async createAttempt(input: {
    jobOpportunityId: string;
    channelLabel: string;
    channelCategory?: string | null;
    sourceUrl?: string | null;
    notes?: string | null;
    createdVia?: string | null;
  }, tx: Prisma.TransactionClient = this.db) {
    await assertFullAbWritable(tx, this.env);
    const opportunity = await tx.jobOpportunity.findFirst({
      where: { id: input.jobOpportunityId, userId: this.userId },
      select: { id: true, archivedAt: true },
    });
    if (!opportunity) {
      throw new CareerRuntimeError("OPPORTUNITY_NOT_FOUND", "Opportunity not found");
    }
    this.assertOpportunityWritable(opportunity);

    return tx.applicationAttempt.create({
      data: {
        userId: this.userId,
        jobOpportunityId: input.jobOpportunityId,
        channelLabel: input.channelLabel,
        channelCategory: input.channelCategory ?? null,
        sourceUrl: input.sourceUrl ?? null,
        notes: input.notes ?? null,
        currentStageCategory: ATTEMPT_STAGE.DRAFT,
        outcome: ATTEMPT_OUTCOME.ACTIVE,
        createdVia: input.createdVia ?? "USER",
      },
    });
  }

  async submitApplication(input: SubmitApplicationInput) {
    await this.gate();
    return this.db.$transaction((tx) => this.submitApplicationInTransaction(tx, input));
  }

  /** Compatibility entrypoint: initial submission only; use attach for historical provenance. */
  async markSubmitted(input: SubmitApplicationInput) {
    return this.submitApplication(input);
  }

  async attachSubmissionProvenance(input: SubmissionProvenanceInput) {
    await assertResumeV1Writable(this.db, this.env);
    return this.db.$transaction((tx) => this.attachSubmissionProvenanceInTransaction(tx, input));
  }

  async bindSubmittedResumeVersion(input: { attemptId: string; submittedResumeVersionId: string }) {
    return this.attachSubmissionProvenance(input);
  }

  async submitApplicationInTransaction(tx: Prisma.TransactionClient, input: SubmitApplicationInput) {
    return this.writeSubmissionInTransaction(tx, input, true);
  }

  async attachSubmissionProvenanceInTransaction(tx: Prisma.TransactionClient, input: SubmissionProvenanceInput) {
    return this.writeSubmissionInTransaction(tx, input, false);
  }

  private async writeSubmissionInTransaction(tx: Prisma.TransactionClient, input: SubmitApplicationInput, initial: boolean) {
    // Acquire SQLite's writer before reading provenance. The later CAS still
    // states every first-binding and initial-submission precondition explicitly.
    const locked = await tx.$executeRaw`UPDATE "ApplicationAttempt" SET "id" = "id" WHERE "id" = ${input.attemptId} AND "userId" = ${this.userId}`;
    if (locked !== 1) throw new CareerRuntimeError("ATTEMPT_NOT_FOUND", "Application attempt not found");
    if (initial) await assertFullAbWritable(tx, this.env);
    else await assertResumeV1Writable(tx, this.env);
    const attempt = await tx.applicationAttempt.findUniqueOrThrow({
      where: { id: input.attemptId },
      include: { jobOpportunity: { select: { archivedAt: true, title: true, company: { select: { label: true } } } } },
    });
    this.assertOpportunityWritable(attempt.jobOpportunity);
    const firstSubmission = initial && attempt.currentStageCategory === ATTEMPT_STAGE.DRAFT &&
      attempt.outcome === ATTEMPT_OUTCOME.ACTIVE && attempt.submittedAt === null && attempt.archivedAt === null;
    if (initial && !firstSubmission && attempt.submittedAt === null) {
      throw new CareerRuntimeError("ATTEMPT_NOT_SUBMITTABLE", "Initial submission requires an active, unarchived draft attempt");
    }

    let requestedVersionId = input.submittedResumeVersionId ?? null;
    const requestedArtifactId = input.submittedResumeArtifactId ?? null;
    let requestedJdId = input.submittedAgainstJdVersionId ?? null;
    if (requestedArtifactId) {
      const artifact = await tx.resumeArtifact.findFirst({
        where: { id: requestedArtifactId, version: { resumeVariant: { userId: this.userId } } },
      });
      if (!artifact) throw new CareerRuntimeError("ARTIFACT_NOT_FOUND", "Resume artifact does not reference an owned version");
      if (requestedVersionId && requestedVersionId !== artifact.resumeVariantVersionId) {
        throw new CareerRuntimeError("SUBMISSION_PROVENANCE_CONFLICT", "Artifact and resume version do not match");
      }
      requestedVersionId = artifact.resumeVariantVersionId;
    }
    if (firstSubmission && !requestedJdId && !attempt.submittedAgainstJdVersionId) {
      const opportunity = await tx.jobOpportunity.findFirstOrThrow({ where: { id: attempt.jobOpportunityId, userId: this.userId } });
      requestedJdId = opportunity.currentJdVersionId;
    }
    const bind = (existing: string | null, requested: string | null, field: string) => {
      if (existing && requested && existing !== requested) {
        throw new CareerRuntimeError(
          field === "submittedResumeVersionId" ? "SUBMITTED_RESUME_PROVENANCE" : "SUBMISSION_PROVENANCE_CONFLICT",
          `${field} conflicts with its immutable first binding`,
        );
      }
      return existing ?? requested;
    };
    const nextVersionId = bind(attempt.submittedResumeVersionId, requestedVersionId, "submittedResumeVersionId");
    const nextArtifactId = bind(attempt.submittedResumeArtifactId, requestedArtifactId, "submittedResumeArtifactId");
    const nextJdId = bind(attempt.submittedAgainstJdVersionId, requestedJdId, "submittedAgainstJdVersionId");
    if (initial && !firstSubmission && (
      nextVersionId !== attempt.submittedResumeVersionId || nextArtifactId !== attempt.submittedResumeArtifactId || nextJdId !== attempt.submittedAgainstJdVersionId
    )) throw new CareerRuntimeError("ATTEMPT_ALREADY_SUBMITTED", "Use provenance attach to supplement an existing submission");
    if (nextVersionId) {
      const version = await tx.resumeVariantVersion.findFirst({
        where: { id: nextVersionId, resumeVariant: { userId: this.userId } },
        include: { resumeVariant: { select: { archivedAt: true } } },
      });
      if (!version) throw new CareerRuntimeError("VERSION_NOT_FOUND", "Resume version not owned by this user");
      if (version.resumeVariant.archivedAt && attempt.submittedResumeVersionId !== version.id) {
        throw new CareerRuntimeError("VARIANT_ARCHIVED", "Archived variants cannot be newly bound");
      }
    }
    if (nextArtifactId) {
      const artifact = await tx.resumeArtifact.findFirst({
        where: { id: nextArtifactId, version: { resumeVariant: { userId: this.userId } } },
      });
      if (!artifact || artifact.resumeVariantVersionId !== nextVersionId) {
        throw new CareerRuntimeError("SUBMISSION_PROVENANCE_CONFLICT", "Artifact and bound resume version do not match");
      }
    }
    if (requestedJdId) {
      const jd = await tx.jobDescriptionVersion.findFirst({ where: { id: requestedJdId, jobOpportunityId: attempt.jobOpportunityId } });
      if (!jd) throw new CareerRuntimeError("JD_VERSION_MISMATCH", "JD version must belong to the attempt's opportunity");
    }

    if (nextVersionId && (firstSubmission || nextVersionId !== attempt.submittedResumeVersionId)) {
      // Transition only a new submission/binding. Same-value historical replay
      // retains its existing state, including archive state and unknown dates.
      const version = await tx.resumeVariantVersion.findUniqueOrThrow({ where: { id: nextVersionId } });
      if (version.status !== "SUBMITTED") {
        const company = attempt.jobOpportunity.company?.label ?? "";
        const label = company ? `投递：${company} · ${attempt.jobOpportunity.title}` : `投递：${attempt.jobOpportunity.title}`;
        await new ResumeVariantService(this.db, this.userId, this.env).markSubmittedWithAutoSnapshotInTransaction(
          tx,
          nextVersionId,
          label,
          nextArtifactId,
        );
      }
    }
    if (!firstSubmission && nextVersionId === attempt.submittedResumeVersionId &&
      nextArtifactId === attempt.submittedResumeArtifactId && nextJdId === attempt.submittedAgainstJdVersionId) {
      // Same shape as the write path: drop the archive-guard include.
      const { jobOpportunity: _guard, ...replayed } = attempt;
      return replayed;
    }
    const changed = await tx.applicationAttempt.updateMany({
      where: {
        id: attempt.id, userId: this.userId,
        submittedResumeVersionId: attempt.submittedResumeVersionId,
        submittedResumeArtifactId: attempt.submittedResumeArtifactId,
        submittedAgainstJdVersionId: attempt.submittedAgainstJdVersionId,
        ...(firstSubmission ? { currentStageCategory: ATTEMPT_STAGE.DRAFT, outcome: ATTEMPT_OUTCOME.ACTIVE, submittedAt: null, archivedAt: null } : {}),
      },
      data: {
        submittedResumeVersionId: nextVersionId,
        submittedResumeArtifactId: nextArtifactId,
        submittedAgainstJdVersionId: nextJdId,
        ...(firstSubmission ? { currentStageCategory: ATTEMPT_STAGE.SUBMITTED, submittedAt: input.submittedAt ?? new Date() } : {}),
      },
    });
    if (changed.count !== 1) throw new CareerRuntimeError("SUBMISSION_PROVENANCE_CONFLICT", "Submission changed concurrently");
    return tx.applicationAttempt.findUniqueOrThrow({ where: { id: attempt.id } });
  }

  async ensureAttempt(input: {
    jobOpportunityId: string;
    channelLabel?: string;
    sourceUrl?: string | null;
  }, tx: Prisma.TransactionClient = this.db) {
    await assertFullAbWritable(tx, this.env);
    const existing = await tx.applicationAttempt.findFirst({
      where: {
        jobOpportunityId: input.jobOpportunityId,
        userId: this.userId,
        archivedAt: null,
        outcome: {
          in: [ATTEMPT_OUTCOME.ACTIVE, ATTEMPT_OUTCOME.OFFER],
        },
      },
      orderBy: { createdAt: "desc" },
    });
    if (existing) return existing;
    return this.createAttempt({
      jobOpportunityId: input.jobOpportunityId,
      channelLabel: input.channelLabel ?? "USER",
      sourceUrl: input.sourceUrl ?? null,
    }, tx);
  }

  async updateStage(attemptId: string, currentStageCategory: string, tx: Prisma.TransactionClient = this.db) {
    await assertFullAbWritable(tx, this.env);
    const attempt = await this.requireOwnedAttempt(attemptId, tx);
    return tx.applicationAttempt.update({
      where: { id: attempt.id },
      data: { currentStageCategory },
    });
  }

  async recordOutcome(attemptId: string, outcome: string, tx: Prisma.TransactionClient = this.db) {
    await assertFullAbWritable(tx, this.env);
    const attempt = await this.requireOwnedAttempt(attemptId, tx);
    return tx.applicationAttempt.update({
      where: { id: attempt.id },
      data: { outcome },
    });
  }

  async createTransferredAttempt(input: {
    sourceAttemptId: string;
    targetJobOpportunityId: string;
  }) {
    await this.gate();
    return this.db.$transaction(async (tx) => {
      const source = await tx.applicationAttempt.findFirst({
        where: { id: input.sourceAttemptId, userId: this.userId },
        include: { jobOpportunity: { select: { archivedAt: true } } },
      });
      if (!source) {
        throw new CareerRuntimeError(
          "ATTEMPT_NOT_FOUND",
          "Application attempt not found",
        );
      }
      this.assertOpportunityWritable(source.jobOpportunity);

      const target = await tx.jobOpportunity.findFirst({
        where: { id: input.targetJobOpportunityId, userId: this.userId },
        select: { id: true, archivedAt: true },
      });
      if (!target) {
        throw new CareerRuntimeError(
          "OPPORTUNITY_NOT_FOUND",
          "Opportunity not found",
        );
      }
      this.assertOpportunityWritable(target);

      if (source.jobOpportunityId === target.id) {
        throw new CareerRuntimeError(
          "TRANSFER_SAME_OPPORTUNITY",
          "A transferred attempt must target a different job opportunity",
        );
      }

      if (isTerminalAttemptOutcome(source.outcome)) {
        throw new CareerRuntimeError(
          "TRANSFER_SOURCE_TERMINAL",
          "A terminal application cannot be transferred",
        );
      }

      await tx.applicationAttempt.update({
        where: { id: source.id },
        data: { outcome: ATTEMPT_OUTCOME.TRANSFERRED },
      });

      return tx.applicationAttempt.create({
        data: {
          userId: this.userId,
          jobOpportunityId: target.id,
          channelLabel: source.channelLabel,
          channelCategory: source.channelCategory,
          currentStageCategory: ATTEMPT_STAGE.DRAFT,
          outcome: ATTEMPT_OUTCOME.ACTIVE,
          transferredFromAttemptId: source.id,
          createdVia: "TRANSFER",
        },
      });
    });
  }

  async getSubmittedResumeBindingsForLegacyJob(
    legacyJobId: string,
  ): Promise<SubmittedResumeBindingsDTO> {
    await assertResumeV1Readable(this.db, this.env);
    const opportunityId = await resolveOwnedMappedOpportunityId({
      db: this.db,
      userId: this.userId,
      legacyJobId,
    });
    if (!opportunityId) {
      return { opportunityId: null, attempts: [] };
    }
    return this.getSubmittedResumeBindings(opportunityId);
  }

  async getSubmittedResumeBindings(
    jobOpportunityId: string,
  ): Promise<SubmittedResumeBindingsDTO> {
    await assertResumeV1Readable(this.db, this.env);
    const opportunity = await this.db.jobOpportunity.findFirst({
      where: { id: jobOpportunityId, userId: this.userId },
      select: { id: true },
    });
    if (!opportunity) {
      return { opportunityId: null, attempts: [] };
    }

    const attempts = await this.db.applicationAttempt.findMany({
      where: { jobOpportunityId: opportunity.id, userId: this.userId },
      select: {
        id: true,
        channelLabel: true,
        submittedAt: true,
        createdAt: true,
        submittedResumeVersion: {
          select: {
            id: true,
            versionNumber: true,
            resumeVariant: { select: { id: true, name: true } },
          },
        },
      },
    });

    const orderedAttempts = [...attempts].sort((a, b) => {
      const byKey = attemptSortKey(a) - attemptSortKey(b);
      if (byKey !== 0) return byKey;
      const byCreated = a.createdAt.getTime() - b.createdAt.getTime();
      if (byCreated !== 0) return byCreated;
      return a.id.localeCompare(b.id);
    });

    return {
      opportunityId: opportunity.id,
      attempts: orderedAttempts.map((attempt) => ({
        id: attempt.id,
        channelLabel: attempt.channelLabel,
        createdAt: attempt.createdAt.toISOString(),
        submittedAt: toIso(attempt.submittedAt),
        submittedResume: this.toSubmittedResume(attempt.submittedResumeVersion),
      })),
    };
  }

  /**
   * Maps one structured/legacy time input onto the field's column triple.
   * - Date: a bare instant fact, sidecars cleared (the historical "unknown"
   *   write shape; internal/import callers keep today's semantics).
   * - null: clears value and every sidecar — never leaves a contradictory
   *   `*On` + instant pair behind.
   * - dateOnly: deadline-only input, stores `*On` with the writer's zone.
   * - wallTime: resolves against the account zone into a minute instant.
   */
  private stepTimeWrite(
    field: "scheduledAt" | "deadlineAt",
    input: StepTimeInput | Date | null,
    timeZone: string,
  ): Record<string, Date | string | null> {
    const at = field === "scheduledAt" ? "scheduledAt" : "deadlineAt";
    const on = field === "deadlineAt" ? "deadlineOn" : null;
    const precision =
      field === "scheduledAt" ? "scheduledAtPrecision" : "deadlinePrecision";
    const zone = field === "scheduledAt" ? "scheduledAtZone" : "deadlineZone";
    const cleared: Record<string, Date | string | null> = {
      [at]: null,
      ...(on ? { [on]: null } : {}),
      [precision]: null,
      [zone]: null,
    };

    if (input === null || input === undefined) return cleared;
    if (input instanceof Date) {
      return { ...cleared, [at]: input };
    }

    try {
      if (input.kind === "dateOnly") {
        if (field === "scheduledAt") {
          throw new CareerRuntimeError(
            "PROCESS_STEP_SCHEDULE_INVALID",
            "A scheduled time needs both a date and a time of day",
          );
        }
        const value = parseDeadlineAtInput(input.date, timeZone);
        if (value.kind !== "dateOnly") {
          throw new Error("unexpected deadline parse result");
        }
        return {
          ...cleared,
          deadlineOn: value.date,
          deadlinePrecision: "dateOnly",
          deadlineZone: timeZone,
        };
      }
      const value =
        field === "scheduledAt"
          ? parseScheduledAtInput(
              { date: input.date, hour: input.hour, minute: input.minute },
              timeZone,
            )
          : parseDeadlineAtInput(
              { date: input.date, hour: input.hour, minute: input.minute },
              timeZone,
            );
      if (value.kind !== "instant") {
        throw new Error("unexpected time parse result");
      }
      return {
        ...cleared,
        [at]: new Date(value.iso),
        [precision]: value.precision,
        [zone]: timeZone,
      };
    } catch (error) {
      if (error instanceof DateTimeContractError) {
        throw new CareerRuntimeError(
          field === "deadlineAt"
            ? "PROCESS_STEP_DEADLINE_INVALID"
            : "PROCESS_STEP_SCHEDULE_INVALID",
          error.message,
        );
      }
      throw error;
    }
  }

  async getTimeline(
    jobOpportunityId: string,
    timeZone: string = runtimeTimeZone(),
  ): Promise<ApplicationTimelineDTO> {
    const opportunity = await this.db.jobOpportunity.findFirst({
      where: { id: jobOpportunityId, userId: this.userId },
      select: { id: true },
    });
    if (!opportunity) {
      throw new CareerRuntimeError("OPPORTUNITY_NOT_FOUND", "Opportunity not found");
    }

    const attempts = await this.db.applicationAttempt.findMany({
      where: { jobOpportunityId: opportunity.id, userId: this.userId },
      include: {
        processSteps: {
          include: {
            interviewDetail: {
              select: {
                reflectionCompletedAt: true,
                _count: { select: { reflectionItems: true } },
              },
            },
          },
        },
        submittedResumeVersion: {
          select: {
            id: true,
            versionNumber: true,
            resumeVariant: { select: { id: true, name: true } },
          },
        },
        transferredFromAttempt: {
          select: {
            id: true,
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

    const orderedAttempts = [...attempts].sort((a, b) => {
      const byKey = attemptSortKey(a) - attemptSortKey(b);
      if (byKey !== 0) return byKey;
      return a.createdAt.getTime() - b.createdAt.getTime();
    });

    return {
      opportunityId: opportunity.id,
      timeZone,
      attempts: orderedAttempts.map((attempt) => ({
        id: attempt.id,
        channelLabel: attempt.channelLabel,
        submittedAt: toIso(attempt.submittedAt),
        createdAt: attempt.createdAt.toISOString(),
        archivedAt: toIso(attempt.archivedAt),
        currentStageCategory: attempt.currentStageCategory,
        outcome: attempt.outcome,
        transferredFromAttemptId: attempt.transferredFromAttemptId,
        transferredFrom: attempt.transferredFromAttempt
          ? {
              attemptId: attempt.transferredFromAttempt.id,
              opportunityId: attempt.transferredFromAttempt.jobOpportunity.id,
              title: attempt.transferredFromAttempt.jobOpportunity.title,
              company: attempt.transferredFromAttempt.jobOpportunity.company.label,
            }
          : null,
        submittedResume: this.toSubmittedResume(attempt.submittedResumeVersion),
        steps: [...attempt.processSteps].sort(compareProcessSteps).map((step) => ({
          id: step.id,
          category: step.category,
          label: step.label,
          status: step.status,
          source: step.source,
          scheduledAt: toIso(step.scheduledAt),
          scheduledAtPrecision: declaredStepPrecision(
            step.scheduledAtPrecision,
            step.scheduledAt !== null,
            ["minute"],
          ),
          scheduledAtZone: step.scheduledAtZone,
          deadlineOn: step.deadlineOn,
          deadlineAt: toIso(step.deadlineAt),
          deadlinePrecision: declaredStepPrecision(
            step.deadlinePrecision,
            step.deadlineOn !== null || step.deadlineAt !== null,
            ["dateOnly", "minute", "fullInstant"],
          ),
          deadlineZone: step.deadlineZone,
          completedAt: toIso(step.completedAt),
          completedAtPrecision: declaredStepPrecision(
            step.completedAtPrecision,
            step.completedAt !== null,
            ["fullInstant"],
          ),
          result: step.result,
          notes: step.notes,
          interviewDetailPresent: step.interviewDetail != null,
          reflectionItemCount: step.interviewDetail?._count.reflectionItems ?? 0,
          reflectionCompletedAt: toIso(step.interviewDetail?.reflectionCompletedAt),
        })),
      })),
    };
  }

  async getInterviewReflection(stepId: string): Promise<InterviewReflectionDTO> {
    const step = await this.db.applicationProcessStep.findFirst({
      where: {
        id: stepId,
        applicationAttempt: { userId: this.userId },
      },
      include: {
        interviewDetail: {
          include: {
            reflectionItems: {
              orderBy: { sortOrder: "asc" },
              include: {
                sourceQuestion: { select: { deletedAt: true, isActive: true } },
              },
            },
          },
        },
      },
    });
    if (!step) {
      throw new CareerRuntimeError("PROCESS_STEP_NOT_FOUND", "Process step not found");
    }
    assertInterviewReflectionStep(step.category);
    if (!step.interviewDetail) {
      return emptyInterviewReflection(step.id);
    }
    return toInterviewReflectionDTO(
      step.id,
      step.interviewDetail.reflectionText,
      step.interviewDetail.reflectionCompletedAt,
      step.interviewDetail.reflectionItems.map((item) => ({
        ...item,
        sourceQuestionActive:
          item.sourceQuestion != null &&
          item.sourceQuestion.deletedAt == null &&
          item.sourceQuestion.isActive,
      })),
    );
  }

  async saveInterviewReflection(
    input: SaveInterviewReflectionInput,
  ): Promise<InterviewReflectionDTO> {
    await this.gate();
    const step = await this.requireOwnedStep(input.applicationProcessStepId);
    assertInterviewReflectionStep(step.category);
    const reflectionText = normalizeReflectionText(input.reflectionText);
    const items = normalizeSaveInterviewReflectionItems(input.items ?? []);
    const emptySave = isEmptyInterviewReflectionSave(reflectionText, items);

    return this.db.$transaction(async (tx) => {
      const existingDetail = await tx.applicationInterviewDetail.findUnique({
        where: { applicationProcessStepId: step.id },
        include: { reflectionItems: true },
      });

      // An explicit mark request on a fresh step still needs a detail row to
      // carry the timestamp, so it is not folded into the empty-save return.
      if (!existingDetail && emptySave && input.reflectionCompleted !== true) {
        return emptyInterviewReflection(step.id);
      }

      const sourceQuestionIds = [
        ...new Set(
          items
            .map((item) => item.sourceQuestionId)
            .filter((id): id is string => id != null),
        ),
      ];
      const sourceQuestionActive = new Map<string, boolean>();
      if (sourceQuestionIds.length > 0) {
        const questions = await tx.question.findMany({
          where: { id: { in: sourceQuestionIds }, createdBy: this.userId },
          select: { id: true, deletedAt: true, isActive: true },
        });
        if (questions.length !== sourceQuestionIds.length) {
          throw new CareerRuntimeError(
            "INTERVIEW_REFLECTION_SOURCE_QUESTION_INVALID",
            "Interview reflection source question does not exist",
          );
        }
        for (const question of questions) {
          sourceQuestionActive.set(
            question.id,
            question.deletedAt == null && question.isActive,
          );
        }
      }

      const detail =
        existingDetail ??
        (await tx.applicationInterviewDetail.create({
          data: { applicationProcessStepId: step.id },
          include: { reflectionItems: true },
        }));

      const existingById = new Map(
        detail.reflectionItems.map((item) => [item.id, item]),
      );
      const suppliedExistingIds = new Set<string>();
      for (const item of items) {
        if (!item.id) continue;
        if (!existingById.has(item.id)) {
          throw new CareerRuntimeError(
            "INTERVIEW_REFLECTION_ITEM_NOT_OWNED",
            "Interview reflection item does not belong to this interview step",
          );
        }
        suppliedExistingIds.add(item.id);
      }

      const savedItems: Array<{
        id: string;
        questionText: string;
        answerNotes: string | null;
        sourceQuestionId: string | null;
        sourceKind: string | null;
        sortOrder: number;
      }> = [];

      for (const [index, item] of items.entries()) {
        const sortOrder = interviewReflectionSortOrder(index);
        const sourceData = {
          sourceQuestionId: item.sourceQuestionId,
          sourceKind: item.sourceKind,
        };
        if (item.id) {
          const updated = await tx.applicationInterviewReflectionItem.update({
            where: { id: item.id },
            data: {
              questionText: item.questionText,
              answerNotes: item.answerNotes,
              sortOrder,
              ...sourceData,
            },
          });
          savedItems.push(updated);
        } else {
          const created = await tx.applicationInterviewReflectionItem.create({
            data: {
              applicationInterviewDetailId: detail.id,
              questionText: item.questionText,
              answerNotes: item.answerNotes,
              sortOrder,
              ...sourceData,
            },
          });
          savedItems.push(created);
        }
      }

      const omittedIds = detail.reflectionItems
        .filter((item) => !suppliedExistingIds.has(item.id))
        .map((item) => item.id);
      if (omittedIds.length > 0) {
        await tx.applicationInterviewReflectionItem.deleteMany({
          where: {
            id: { in: omittedIds },
            applicationInterviewDetailId: detail.id,
          },
        });
      }

      const updatedDetail = await tx.applicationInterviewDetail.update({
        where: { id: detail.id },
        data: {
          reflectionText,
          reflectionCompletedAt: nextReflectionCompletedAt(
            existingDetail?.reflectionCompletedAt,
            input.reflectionCompleted,
            new Date(),
          ),
        },
      });

      // M3 (3B): the saved debrief re-indexes in the same transaction —
      // an emptied reflection drops out of the search mirror entirely.
      await refreshInterviewDebriefSearchDoc(tx, {
        userId: this.userId,
        applicationProcessStepId: step.id,
      });

      return toInterviewReflectionDTO(
        step.id,
        updatedDetail.reflectionText,
        updatedDetail.reflectionCompletedAt,
        savedItems.map((item) => ({
          ...item,
          sourceQuestionActive: item.sourceQuestionId
            ? sourceQuestionActive.get(item.sourceQuestionId) === true
            : false,
        })),
      );
    });
  }

  async createUserProcessStep(input: {
    jobOpportunityId: string;
    applicationAttemptId?: string | null;
    createDraftAttempt?: boolean;
    category: string;
    label: string;
    scheduledAt?: StepTimeInput | Date | null;
    deadlineAt?: StepTimeInput | Date | null;
    notes?: string | null;
    /** Account zone resolving wall-time inputs; defaults to the runtime
     *  zone, matching the unset-account fallback. */
    timeZone?: string;
  }) {
    await this.gate();
    this.assertUserStepCategory(input.category);
    const label = input.label.trim();
    if (!label) {
      throw new CareerRuntimeError("PROCESS_STEP_LABEL_REQUIRED", "Process step label is required");
    }
    const requestedAttemptId =
      typeof input.applicationAttemptId === "string" &&
      input.applicationAttemptId.trim() !== ""
        ? input.applicationAttemptId.trim()
        : null;
    const createDraftAttempt = input.createDraftAttempt === true;
    if (createDraftAttempt && requestedAttemptId) {
      throw new CareerRuntimeError(
        "INVALID_INPUT",
        "createDraftAttempt and applicationAttemptId are mutually exclusive",
      );
    }
    return this.db.$transaction(async (tx) => {
      // Acquire the SQLite writer on the opportunity row before reading attempt
      // state. The lock serializes concurrent writes on this opportunity, so
      // the live-attempt check cannot keep a stale zero-candidate snapshot
      // while another transaction inserts an attempt underneath it.
      const locked = await tx.$executeRaw`UPDATE "JobOpportunity" SET "id" = "id" WHERE "id" = ${input.jobOpportunityId} AND "userId" = ${this.userId}`;
      if (locked !== 1) {
        throw new CareerRuntimeError("OPPORTUNITY_NOT_FOUND", "Opportunity not found");
      }
      const opportunity = await tx.jobOpportunity.findFirstOrThrow({
        where: { id: input.jobOpportunityId },
        select: { archivedAt: true },
      });
      this.assertOpportunityWritable(opportunity);
      const attempt = requestedAttemptId
        ? await this.requireOwnedAttemptForOpportunity(
            requestedAttemptId,
            input.jobOpportunityId,
            tx,
          )
        : await this.resolveAttemptForNewStep(
            tx,
            input.jobOpportunityId,
            createDraftAttempt,
          );
      const max = await tx.applicationProcessStep.aggregate({
        where: { applicationAttemptId: attempt.id },
        _max: { sortOrder: true },
      });
      const timeZone = input.timeZone ?? runtimeTimeZone();
      const step = await tx.applicationProcessStep.create({
        data: {
          applicationAttemptId: attempt.id,
          category: input.category,
          label,
          sortOrder: allocateUserSortOrder(max._max.sortOrder),
          status: PROCESS_STEP_STATUS.PENDING,
          ...this.stepTimeWrite(
            "scheduledAt",
            input.scheduledAt ?? null,
            timeZone,
          ),
          ...this.stepTimeWrite(
            "deadlineAt",
            input.deadlineAt ?? null,
            timeZone,
          ),
          notes: input.notes ?? null,
          source: PROCESS_STEP_SOURCE.USER,
        },
      });
      // REM-V1: reminder sync shares the source write's transaction.
      await syncProcessStepReminder(tx, this.userId, step.id);
      return step;
    });
  }

  async updateUserProcessStep(input: {
    stepId: string;
    category?: string;
    label?: string;
    scheduledAt?: StepTimeInput | Date | null;
    deadlineAt?: StepTimeInput | Date | null;
    notes?: string | null;
    result?: string | null;
    timeZone?: string;
  }) {
    await this.gate();
    const existing = await this.requireOwnedStep(input.stepId);
    if (input.category !== undefined) {
      this.assertUserStepCategory(input.category);
    }
    if (input.label !== undefined && !input.label.trim()) {
      throw new CareerRuntimeError("PROCESS_STEP_LABEL_REQUIRED", "Process step label is required");
    }

    if (
      this.isCompletedStep(existing) ||
      existing.source !== PROCESS_STEP_SOURCE.USER
    ) {
      return this.db.$transaction(async (tx) => {
        const step = await tx.applicationProcessStep.update({
          where: { id: existing.id },
          data: {
            notes: input.notes === undefined ? existing.notes : input.notes,
            result:
              input.result === undefined ? existing.result : input.result,
          },
        });
        await syncProcessStepReminder(tx, this.userId, step.id);
        return step;
      });
    }

    // `undefined` leaves the column triple untouched — a save that never
    // touched the field cannot rewrite a historical unknown precision.
    const timeZone = input.timeZone ?? runtimeTimeZone();
    return this.db.$transaction(async (tx) => {
      const step = await tx.applicationProcessStep.update({
        where: { id: existing.id },
        data: {
          category: input.category ?? existing.category,
          label:
            input.label === undefined ? existing.label : input.label.trim(),
          ...(input.scheduledAt === undefined
            ? {}
            : this.stepTimeWrite("scheduledAt", input.scheduledAt, timeZone)),
          ...(input.deadlineAt === undefined
            ? {}
            : this.stepTimeWrite("deadlineAt", input.deadlineAt, timeZone)),
          notes: input.notes === undefined ? existing.notes : input.notes,
          result: input.result === undefined ? existing.result : input.result,
        },
      });
      await syncProcessStepReminder(tx, this.userId, step.id);
      return step;
    });
  }

  async completeProcessStep(stepId: string) {
    await this.gate();
    const existing = await this.requireOwnedStep(stepId);
    if (this.isCompletedStep(existing)) {
      return existing;
    }
    return this.db.$transaction(async (tx) => {
      await tx.applicationProcessStep.updateMany({
        where: {
          id: existing.id,
          completedAt: null,
          status: {
            notIn: [
              PROCESS_STEP_STATUS.COMPLETED,
              PROCESS_STEP_STATUS.CANCELLED,
            ],
          },
        },
        data: {
          status: PROCESS_STEP_STATUS.COMPLETED,
          completedAt: new Date(),
          completedAtPrecision: "fullInstant",
        },
      });
      await syncProcessStepReminder(tx, this.userId, existing.id);
      return tx.applicationProcessStep.findUniqueOrThrow({
        where: { id: existing.id },
      });
    });
  }

  async cancelProcessStep(stepId: string) {
    await this.gate();
    const existing = await this.requireOwnedStep(stepId);
    if (existing.source !== PROCESS_STEP_SOURCE.USER) {
      throw new CareerRuntimeError(
        "PROCESS_STEP_CANCEL_NOT_ALLOWED",
        "Only user-created process steps can be cancelled",
      );
    }
    // Terminal rows are idempotent: a completed step cannot be cancelled and a
    // cancelled step stays cancelled. completedAt doubles as the "closed at"
    // marker so the Upcoming read model drops the row without a new contract.
    if (
      this.isCompletedStep(existing) ||
      existing.status === PROCESS_STEP_STATUS.CANCELLED
    ) {
      return existing;
    }
    return this.db.$transaction(async (tx) => {
      await tx.applicationProcessStep.updateMany({
        where: {
          id: existing.id,
          completedAt: null,
          status: {
            notIn: [
              PROCESS_STEP_STATUS.COMPLETED,
              PROCESS_STEP_STATUS.CANCELLED,
            ],
          },
        },
        data: {
          status: PROCESS_STEP_STATUS.CANCELLED,
          completedAt: new Date(),
          completedAtPrecision: "fullInstant",
        },
      });
      await syncProcessStepReminder(tx, this.userId, existing.id);
      return tx.applicationProcessStep.findUniqueOrThrow({
        where: { id: existing.id },
      });
    });
  }

  async deleteUserProcessStep(stepId: string) {
    await this.gate();
    const existing = await this.requireOwnedStep(stepId);
    if (existing.source !== PROCESS_STEP_SOURCE.USER) {
      throw new CareerRuntimeError(
        "PROCESS_STEP_DELETE_NOT_ALLOWED",
        "Only user-created process steps can be deleted",
      );
    }
    return this.db.$transaction(async (tx) => {
      // M3: the debrief's mirror doc must leave before the cascade removes
      // the detail row — after the delete there is nothing left to look up.
      await removeInterviewDebriefSearchDoc(tx, { applicationProcessStepId: existing.id });
      const deleted = await tx.applicationProcessStep.delete({
        where: { id: existing.id },
      });
      // The target row is gone: tombstone the reminder instead of leaving a
      // live row pointing at nothing.
      await cancelPendingReminder(
        tx,
        this.userId,
        REMINDER_SOURCE_TYPE.PROCESS_STEP,
        existing.id,
      );
      return deleted;
    });
  }

  async ensureCompatibilityProcessStep(input: {
    attemptId: string;
    category: string;
    label: string;
    sortOrder: number;
    status: string;
  }) {
    await this.gate();
    const attempt = await this.requireOwnedAttempt(input.attemptId);
    const existing = await this.findCompatibilityStep(
      attempt.id,
      input.category,
    );

    if (existing) {
      if (this.isCompletedStep(existing)) {
        return existing;
      }
      const completing = input.status === PROCESS_STEP_STATUS.COMPLETED;
      return this.db.$transaction(async (tx) => {
        const step = await tx.applicationProcessStep.update({
          where: { id: existing.id },
          data: {
            status: input.status,
            source: PROCESS_STEP_SOURCE.SYSTEM,
            completedAt: completing
              ? (existing.completedAt ?? new Date())
              : existing.completedAt,
            completedAtPrecision: completing
              ? "fullInstant"
              : existing.completedAtPrecision,
          },
        });
        await syncProcessStepReminder(tx, this.userId, step.id);
        return step;
      });
    }

    const completing = input.status === PROCESS_STEP_STATUS.COMPLETED;
    return this.db.$transaction(async (tx) => {
      const step = await tx.applicationProcessStep.create({
        data: {
          applicationAttemptId: attempt.id,
          category: input.category,
          label: input.label,
          sortOrder: input.sortOrder,
          status: input.status,
          source: PROCESS_STEP_SOURCE.SYSTEM,
          completedAt: completing ? new Date() : null,
          completedAtPrecision: completing ? "fullInstant" : null,
        },
      });
      await syncProcessStepReminder(tx, this.userId, step.id);
      return step;
    });
  }

  async upsertProcessStep(input: {
    attemptId: string;
    category: string;
    label: string;
    sortOrder: number;
    status?: string;
    scheduledAt?: Date | null;
    deadlineAt?: Date | null;
    completedAt?: Date | null;
    result?: string | null;
    notes?: string | null;
    stepId?: string;
    source?: string;
  }) {
    await this.gate();
    const attempt = await this.requireOwnedAttempt(input.attemptId);
    const status = input.status ?? PROCESS_STEP_STATUS.PENDING;
    // Internal instant-only writes carry no declared precision: time sidecars
    // are cleared (the "unknown" shape) except completedAt, which is always a
    // full-instant close marker when present.
    const data: Prisma.ApplicationProcessStepUncheckedCreateInput = {
      applicationAttemptId: attempt.id,
      category: input.category,
      label: input.label,
      sortOrder: input.sortOrder,
      status,
      scheduledAt: input.scheduledAt ?? null,
      scheduledAtPrecision: null,
      scheduledAtZone: null,
      deadlineOn: null,
      deadlineAt: input.deadlineAt ?? null,
      deadlinePrecision: null,
      deadlineZone: null,
      completedAt:
        input.completedAt ??
        (status === PROCESS_STEP_STATUS.COMPLETED ? new Date() : null),
      result: input.result ?? null,
      notes: input.notes ?? null,
      source: input.source ?? PROCESS_STEP_SOURCE.USER,
    };
    data.completedAtPrecision = data.completedAt ? "fullInstant" : null;

    if (input.stepId) {
      const existing = await this.db.applicationProcessStep.findFirst({
        where: { id: input.stepId, applicationAttemptId: attempt.id },
      });
      if (!existing) {
        throw new CareerRuntimeError("PROCESS_STEP_NOT_FOUND", "Process step not found");
      }
      if (this.isCompletedStep(existing)) {
        return this.db.$transaction(async (tx) => {
          const step = await tx.applicationProcessStep.update({
            where: { id: existing.id },
            data: {
              notes: input.notes === undefined ? existing.notes : input.notes,
              result:
                input.result === undefined ? existing.result : input.result,
            },
          });
          await syncProcessStepReminder(tx, this.userId, step.id);
          return step;
        });
      }
      return this.db.$transaction(async (tx) => {
        const step = await tx.applicationProcessStep.update({
          where: { id: input.stepId },
          data: {
            category: data.category,
            label: data.label,
            sortOrder: data.sortOrder,
            status: data.status,
            scheduledAt: data.scheduledAt,
            scheduledAtPrecision: null,
            scheduledAtZone: null,
            deadlineOn: null,
            deadlineAt: data.deadlineAt,
            deadlinePrecision: null,
            deadlineZone: null,
            completedAt: data.completedAt,
            completedAtPrecision: data.completedAtPrecision,
            result: data.result,
            notes: data.notes,
          },
        });
        await syncProcessStepReminder(tx, this.userId, step.id);
        return step;
      });
    }

    return this.db.$transaction(async (tx) => {
      const step = await tx.applicationProcessStep.create({ data });
      await syncProcessStepReminder(tx, this.userId, step.id);
      return step;
    });
  }

  private isCompletedStep(step: { completedAt: Date | null; status: string }): boolean {
    return step.completedAt != null || step.status === PROCESS_STEP_STATUS.COMPLETED;
  }

  private assertUserStepCategory(category: string): void {
    if (!PROCESS_STEP_CATEGORIES.has(category)) {
      throw new CareerRuntimeError(
        "PROCESS_STEP_CATEGORY_INVALID",
        "Process step category is not supported",
      );
    }
  }

  private async requireOwnedAttemptForOpportunity(
    attemptId: string,
    jobOpportunityId: string,
    tx: Prisma.TransactionClient = this.db,
  ) {
    const attempt = await tx.applicationAttempt.findFirst({
      where: { id: attemptId, userId: this.userId },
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
    if (attempt.archivedAt !== null) {
      throw new CareerRuntimeError(
        "ATTEMPT_ARCHIVED",
        "Archived application attempts cannot accept process steps",
      );
    }
    this.assertOpportunityWritable(attempt.jobOpportunity);
    return attempt;
  }

  // Runs inside the createUserProcessStep transaction while the opportunity
  // write lock is held, so `candidates` reflects the committed state right now.
  private async resolveAttemptForNewStep(
    tx: Prisma.TransactionClient,
    jobOpportunityId: string,
    createDraftAttempt: boolean,
  ) {
    const candidates = await tx.applicationAttempt.findMany({
      where: {
        jobOpportunityId,
        userId: this.userId,
        archivedAt: null,
      },
      orderBy: { createdAt: "desc" },
    });
    if (candidates.length === 0) {
      return this.createAttempt(
        {
          jobOpportunityId,
          channelLabel: "USER",
        },
        tx,
      );
    }
    if (createDraftAttempt) {
      throw new CareerRuntimeError(
        "PROCESS_STEP_ATTEMPT_STATE_CHANGED",
        "The application list changed while the form was open; refresh and confirm the attempt again",
      );
    }
    if (candidates.length > 1) {
      throw new CareerRuntimeError(
        "PROCESS_STEP_ATTEMPT_AMBIGUOUS",
        "Multiple application attempts exist for this opportunity; specify applicationAttemptId",
      );
    }
    return candidates[0];
  }

  private async findCompatibilityStep(attemptId: string, category: string) {
    return this.db.applicationProcessStep.findFirst({
      where: {
        applicationAttemptId: attemptId,
        category,
        source: PROCESS_STEP_SOURCE.SYSTEM,
      },
      orderBy: { createdAt: "asc" },
    });
  }

  private async requireOwnedStep(stepId: string) {
    const existing = await this.db.applicationProcessStep.findFirst({
      where: {
        id: stepId,
        applicationAttempt: { userId: this.userId },
      },
      include: {
        applicationAttempt: {
          select: { jobOpportunity: { select: { archivedAt: true } } },
        },
      },
    });
    if (!existing) {
      throw new CareerRuntimeError("PROCESS_STEP_NOT_FOUND", "Process step not found");
    }
    this.assertOpportunityWritable(existing.applicationAttempt.jobOpportunity);
    return existing;
  }

  private toSubmittedResume(
    version:
      | {
          id: string;
          versionNumber: number;
          resumeVariant: { id: string; name: string };
        }
      | null
      | undefined,
  ): SubmittedResumeDTO {
    if (!version) return null;
    return {
      id: version.id,
      title: version.resumeVariant.name,
      versionNumber: version.versionNumber,
      resumeVariantId: version.resumeVariant.id,
      resumeVariantVersionId: version.id,
    };
  }

  private async requireOwnedAttempt(attemptId: string, tx: Prisma.TransactionClient = this.db) {
    const attempt = await tx.applicationAttempt.findFirst({
      where: { id: attemptId, userId: this.userId },
      include: { jobOpportunity: { select: { archivedAt: true } } },
    });
    if (!attempt) {
      throw new CareerRuntimeError("ATTEMPT_NOT_FOUND", "Application attempt not found");
    }
    this.assertOpportunityWritable(attempt.jobOpportunity);
    return attempt;
  }

  // Archived opportunities are fully read-only: no new attempts, no step
  // writes, no submission/provenance writes, no transfers. Restore first.
  private assertOpportunityWritable(opportunity: { archivedAt: Date | null }) {
    if (opportunity.archivedAt !== null) {
      throw new CareerRuntimeError(
        "OPPORTUNITY_ARCHIVED",
        "This job is archived. Restore it to edit.",
      );
    }
  }
}
