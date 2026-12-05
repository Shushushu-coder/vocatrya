import "server-only";

import { Prisma, type HarnessTask, type PrismaClient } from "@prisma/client";
import type { UIMessageStreamWriter } from "ai";
import { APP_CONSTANTS } from "@/lib/constants";
import { TEMPERATURES } from "@/lib/ai/config";
import type { ExecuteAIConnectionTextDeps } from "@/lib/ai/execution";
import type { ManagedAiProvenanceV1 } from "@/lib/ai/managed-provenance";
import {
  RESUME_REVIEW_SYSTEM_PROMPT,
  buildResumeReviewPrompt,
} from "@/lib/ai/prompts/resume-review";
import { parseResumeReview } from "@/lib/ai/resumeReview/parse";
import { preprocessResume, preprocessText } from "@/lib/ai/tools/preprocessing";
import { CareerRuntimeError } from "@/lib/career/errors";
import { hashCanonical } from "@/lib/career/hash";
import { runFastScreening } from "@/lib/career/fastScreening";
import type { FastScreeningSource } from "@/lib/career/fastScreeningContract";
import { readAbResumeVariant } from "@/lib/career/resumeReadDispatch";
import { assertLegacyCareerWriteAllowed } from "@/lib/career/writeGuard";
import { createAccountRuntimeLanguageModel } from "@/lib/agent/accountLanguageModel";
import { runNestedGeneration } from "@/lib/agent/nestedGeneration";
import { resumeDetailInclude } from "@/lib/jobs/resumeDetailInclude";
import type { Resume } from "@/models/profile.model";
import type {
  AgentBackgroundTaskDTO,
  AgentCanonicalMatchJobResult,
  AgentReviewResumeResult,
} from "@/models/agent.model";
import type { ResumeReviewData } from "@/models/ai.schemas";
import { log } from "@/lib/telemetry";
import { agentTurnCorrelationFields } from "@/lib/agent/errors";
import {
  appendTaskEvent,
  failClaimedTask,
  finalizeCancelledTask,
  guardedTaskUpdate,
  writeStepCheckpoint,
  type HarnessClaim,
} from "./taskService";
import {
  HARNESS_TASK_EVENT,
  HARNESS_TASK_KIND,
  HARNESS_TASK_STATUS,
  HARNESS_TASK_STEP,
  HarnessOwnershipLost,
} from "./types";

export const AGENT_ANALYSIS_TASK_INPUT_VERSION = "1";
const MAX_REQUEST_KEY_CHARS = 128;

type Db = PrismaClient | Prisma.TransactionClient;

type MatchSource =
  | { kind: "career-profile" }
  | {
      kind: "resume-version";
      variantId: string;
      resumeTitle: string;
      versionId: string;
      versionNumber: number;
    };

type MatchTaskInput = {
  v: string;
  jobOpportunityId: string;
  jobTitle: string;
  company: string;
  source: MatchSource;
};

type ReviewTaskInput = {
  v: string;
  target:
    | { family: "legacy"; resumeId: string; title: string }
    | {
        family: "ab";
        variantId: string;
        title: string;
        versionId: string | null;
      };
  connection: {
    connectionId: string;
    modelName: string;
    provider: string;
    managed?: {
      provenance: ManagedAiProvenanceV1;
      resourceKey: string;
    };
  };
};

class TaskFailure extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly detail?: string,
  ) {
    super(message);
    this.name = "TaskFailure";
  }
}

function failTask(code: string, message: string, detail?: string): never {
  throw new TaskFailure(code, message, detail);
}

function requestKeyOf(value: string): string {
  const key = value.trim();
  if (!key || key.length > MAX_REQUEST_KEY_CHARS) {
    throw new CareerRuntimeError(
      "TASK_REQUEST_INVALID",
      "A stable background task request key is required.",
    );
  }
  return key;
}

async function createTaskInTx(
  tx: Prisma.TransactionClient,
  userId: string,
  input: {
    kind: string;
    requestKey: string;
    payload: Record<string, unknown>;
    jobOpportunityId?: string | null;
  },
): Promise<{ task: HarnessTask; created: boolean }> {
  const requestKey = requestKeyOf(input.requestKey);
  const inputJson = JSON.stringify(input.payload);
  const inputHash = hashCanonical({ kind: input.kind, input: inputJson });

  const existing = await tx.harnessTask.findUnique({
    where: {
      userId_kind_requestKey: { userId, kind: input.kind, requestKey },
    },
  });
  if (existing) {
    if (existing.inputHash !== inputHash) {
      throw new CareerRuntimeError(
        "TASK_REQUEST_CONFLICT",
        "The same background task request key was reused with different inputs.",
      );
    }
    return { task: existing, created: false };
  }

  const inFlight = await tx.harnessTask.findFirst({
    where: {
      userId,
      kind: input.kind,
      inputHash,
      status: {
        in: [
          HARNESS_TASK_STATUS.QUEUED,
          HARNESS_TASK_STATUS.RUNNING,
          HARNESS_TASK_STATUS.CANCELLING,
        ],
      },
    },
    orderBy: { createdAt: "asc" },
  });
  if (inFlight) return { task: inFlight, created: false };

  try {
    const task = await tx.harnessTask.create({
      data: {
        userId,
        kind: input.kind,
        status: HARNESS_TASK_STATUS.QUEUED,
        requestKey,
        inputHash,
        inputJson,
        jobOpportunityId: input.jobOpportunityId ?? null,
      },
    });
    await appendTaskEvent(tx, {
      taskId: task.id,
      epoch: 0,
      type: HARNESS_TASK_EVENT.TASK_CREATED,
      payload: { kind: input.kind, inputHash },
    });
    return { task, created: true };
  } catch (error) {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    ) {
      const winner = await tx.harnessTask.findUnique({
        where: {
          userId_kind_requestKey: { userId, kind: input.kind, requestKey },
        },
      });
      if (winner && winner.inputHash === inputHash) {
        return { task: winner, created: false };
      }
    }
    throw error;
  }
}

/** Transactional creation primitive used by tool receipt checkpoints. */
export async function createAgentAnalysisTaskInTx(
  tx: Prisma.TransactionClient,
  userId: string,
  input:
    | {
        kind: typeof HARNESS_TASK_KIND.AGENT_MATCH_JOB;
        requestKey: string;
        match: MatchTaskInput;
      }
    | {
        kind: typeof HARNESS_TASK_KIND.AGENT_REVIEW_RESUME;
        requestKey: string;
        review: ReviewTaskInput;
      },
): Promise<{ task: HarnessTask; created: boolean }> {
  if (input.kind === HARNESS_TASK_KIND.AGENT_MATCH_JOB) {
    return createTaskInTx(tx, userId, {
      kind: input.kind,
      requestKey: input.requestKey,
      payload: input.match as unknown as Record<string, unknown>,
      jobOpportunityId: input.match.jobOpportunityId,
    });
  }
  return createTaskInTx(tx, userId, {
    kind: input.kind,
    requestKey: input.requestKey,
    payload: input.review as unknown as Record<string, unknown>,
  });
}

export async function createAgentAnalysisTask(
  db: PrismaClient,
  userId: string,
  input: Parameters<typeof createAgentAnalysisTaskInTx>[2],
): Promise<{ task: HarnessTask; created: boolean }> {
  return db.$transaction((tx) => createAgentAnalysisTaskInTx(tx, userId, input));
}

function parseInput<T>(task: HarnessTask): T {
  try {
    const parsed = JSON.parse(task.inputJson) as T;
    if ((parsed as { v?: unknown }).v !== AGENT_ANALYSIS_TASK_INPUT_VERSION) {
      failTask("TASK_INPUT_VERSION_UNSUPPORTED", "Unsupported background task input version");
    }
    return parsed;
  } catch (error) {
    if (error instanceof TaskFailure) throw error;
    return failTask("TASK_INPUT_VERSION_UNSUPPORTED", "Stored background task input is unreadable");
  }
}

function matchSourceLabel(source: MatchSource): string {
  return source.kind === "career-profile"
    ? "career-profile"
    : `${source.resumeTitle} · v${source.versionNumber}`;
}

function reviewTargetLabel(input: ReviewTaskInput): {
  resumeId: string;
  resumeTitle: string;
} {
  return input.target.family === "legacy"
    ? { resumeId: input.target.resumeId, resumeTitle: input.target.title }
    : { resumeId: input.target.variantId, resumeTitle: input.target.title };
}

function targetOf(task: HarnessTask): AgentBackgroundTaskDTO["target"] {
  try {
    if (task.kind === HARNESS_TASK_KIND.AGENT_MATCH_JOB) {
      const input = parseInput<MatchTaskInput>(task);
      return {
        jobId: input.jobOpportunityId,
        jobTitle: input.jobTitle,
        company: input.company,
        sourceLabel: matchSourceLabel(input.source),
      };
    }
    if (task.kind === HARNESS_TASK_KIND.AGENT_REVIEW_RESUME) {
      const input = parseInput<ReviewTaskInput>(task);
      return reviewTargetLabel(input);
    }
  } catch {
    // Malformed runtime rows still render as a bounded task, never raw JSON.
  }
  return {};
}

function storedReviewResult(task: HarnessTask): AgentReviewResumeResult | null {
  if (!task.pinnedJson) return null;
  try {
    const parsed = JSON.parse(task.pinnedJson) as {
      result?: AgentReviewResumeResult;
    };
    return parsed.result && typeof parsed.result === "object" ? parsed.result : null;
  } catch {
    return null;
  }
}

async function matchResultOf(
  db: PrismaClient,
  task: HarnessTask,
  input: MatchTaskInput,
): Promise<AgentCanonicalMatchJobResult | null> {
  if (!task.resultAnalysisId) return null;
  const analysis = await db.matchAnalysis.findFirst({
    where: { id: task.resultAnalysisId, userId: task.userId },
    include: { fastScreeningDetail: true },
  });
  if (!analysis) return null;
  return {
    status: "ok",
    analysisId: analysis.id,
    jobId: input.jobOpportunityId,
    jobTitle: input.jobTitle,
    company: input.company,
    source: input.source,
    verdict: analysis.fastScreeningDetail?.verdict ?? "BORDERLINE",
    reasons: analysis.fastScreeningDetail?.reasons ?? null,
    hardRequirements: analysis.fastScreeningDetail?.hardRequirements ?? null,
    coreMatch: analysis.fastScreeningDetail?.coreMatch ?? null,
    preferenceMatch: analysis.fastScreeningDetail?.preferenceMatch ?? null,
    provider: analysis.provider,
    model: analysis.model,
    completedAt: analysis.completedAt?.toISOString() ?? null,
    saved: true,
  };
}

/** Sanitized client DTO — task rows and pinned payloads never cross raw. */
export async function toAgentBackgroundTaskDTO(
  db: PrismaClient,
  task: HarnessTask,
): Promise<AgentBackgroundTaskDTO> {
  let result: unknown = null;
  if (task.status === HARNESS_TASK_STATUS.SUCCEEDED) {
    if (task.kind === HARNESS_TASK_KIND.AGENT_MATCH_JOB) {
      try {
        result = await matchResultOf(db, task, parseInput<MatchTaskInput>(task));
      } catch {
        result = null;
      }
    } else if (task.kind === HARNESS_TASK_KIND.AGENT_REVIEW_RESUME) {
      result = storedReviewResult(task);
    }
  }
  return {
    id: task.id,
    kind: task.kind,
    status: task.status,
    currentStep:
      task.status === HARNESS_TASK_STATUS.RUNNING ? task.currentStep : null,
    failureCode: task.failureCode,
    failureDetail: task.failureDetail,
    cancelRequested: task.cancelRequestedAt !== null,
    createdAt: task.createdAt.toISOString(),
    startedAt: task.startedAt?.toISOString() ?? null,
    completedAt: task.completedAt?.toISOString() ?? null,
    target: targetOf(task),
    result,
  };
}

async function reloadLive(
  db: PrismaClient,
  claim: HarnessClaim,
): Promise<HarnessTask | null> {
  const row = await db.harnessTask.findUnique({ where: { id: claim.taskId } });
  if (!row) return null;
  if (row.status === HARNESS_TASK_STATUS.CANCELLING) {
    await finalizeCancelledTask(db, { taskId: row.id, epoch: claim.epoch });
    return null;
  }
  if (
    row.status !== HARNESS_TASK_STATUS.RUNNING ||
    row.claimEpoch !== claim.epoch ||
    row.leaseOwner !== claim.owner
  ) {
    return null;
  }
  return row;
}

async function settleCancelIfRequested(
  db: PrismaClient,
  claim: HarnessClaim,
): Promise<boolean> {
  const row = await db.harnessTask.findUnique({
    where: { id: claim.taskId },
    select: { status: true },
  });
  if (row?.status !== HARNESS_TASK_STATUS.CANCELLING) return false;
  await finalizeCancelledTask(db, { taskId: claim.taskId, epoch: claim.epoch });
  return true;
}

async function markAnalysisRunning(
  db: PrismaClient,
  claim: HarnessClaim,
  operationId: string,
): Promise<void> {
  await writeStepCheckpoint(db, claim, {
    step: HARNESS_TASK_STEP.RUN_ANALYSIS,
    pinnedJson: JSON.stringify({ v: AGENT_ANALYSIS_TASK_INPUT_VERSION, operationId }),
    payload: { operationId },
  });
}

async function executeMatchTask(
  db: PrismaClient,
  claim: HarnessClaim,
  task: HarnessTask,
  options: {
    deps?: ExecuteAIConnectionTextDeps;
    env?: NodeJS.ProcessEnv;
    signal?: AbortSignal;
  },
): Promise<void> {
  const input = parseInput<MatchTaskInput>(task);
  const operationId = `agent-match-task:${task.id}:attempt:${task.attemptCount}`;
  await markAnalysisRunning(db, claim, operationId);

  const source: FastScreeningSource =
    input.source.kind === "career-profile"
      ? { kind: "career-profile" }
      : { kind: "resume-version", versionId: input.source.versionId };
  const outcome = await runFastScreening(
    db,
    task.userId,
    { jobOpportunityId: input.jobOpportunityId, source },
    options.deps ?? {},
    options.env,
    {
      executionKey: operationId,
      linkAgentToolExecution: false,
      signal: options.signal,
      onCommitted: async (tx, analysisId) => {
        await appendTaskEvent(tx, {
          taskId: claim.taskId,
          epoch: claim.epoch,
          type: HARNESS_TASK_EVENT.TASK_SUCCEEDED,
          payload: { matchAnalysisId: analysisId },
        });
        const linked = await tx.harnessTask.updateMany({
          where: {
            id: claim.taskId,
            claimEpoch: claim.epoch,
            leaseOwner: claim.owner,
            status: HARNESS_TASK_STATUS.RUNNING,
            leaseUntil: { gt: new Date() },
          },
          data: {
            status: HARNESS_TASK_STATUS.SUCCEEDED,
            resultAnalysisId: analysisId,
            currentStep: null,
            leaseUntil: null,
            completedAt: new Date(),
          },
        });
        if (linked.count !== 1) throw new HarnessOwnershipLost();
      },
    },
  );
  if (outcome.kind === "ok") return;
  if (await settleCancelIfRequested(db, claim)) return;
  await failClaimedTask(db, claim, {
    code: outcome.code,
    detail: outcome.detail ?? null,
  });
}

const NOOP_WRITER = {
  write: () => undefined,
  merge: () => undefined,
} as unknown as UIMessageStreamWriter;

async function executeReviewTask(
  db: PrismaClient,
  claim: HarnessClaim,
  task: HarnessTask,
  options: {
    deps?: ExecuteAIConnectionTextDeps;
    signal?: AbortSignal;
  },
): Promise<void> {
  const input = parseInput<ReviewTaskInput>(task);
  const operationId = `agent-review-task:${task.id}:attempt:${task.attemptCount}`;
  await markAnalysisRunning(db, claim, operationId);

  let title: string;
  let resumeId: string;
  let family: "legacy" | "ab";
  let pre:
    | Awaited<ReturnType<typeof preprocessResume>>
    | Awaited<ReturnType<typeof preprocessText>>;

  if (input.target.family === "legacy") {
    const resume = await db.resume.findFirst({
      where: { id: input.target.resumeId, profile: { userId: task.userId } },
      include: resumeDetailInclude,
    });
    if (!resume) {
      return failTask("REVIEW_TARGET_MISSING", "The resume selected for review is no longer available.");
    }
    title = resume.title;
    resumeId = resume.id;
    family = "legacy";
    pre = await preprocessResume(resume as unknown as Resume);
  } else {
    const variant = await readAbResumeVariant(db as PrismaClient, task.userId, input.target.variantId);
    if (!variant) {
      return failTask("REVIEW_TARGET_MISSING", "The resume selected for review is no longer available.");
    }
    title = variant.title;
    resumeId = variant.id;
    family = "ab";
    pre = await preprocessText(variant.text);
  }
  if (!pre.success) {
    return failTask("REVIEW_UNREADABLE", "The resume could not be read for review.");
  }

  const model = createAccountRuntimeLanguageModel({
    userId: task.userId,
    connectionId: input.connection.connectionId,
    modelName: input.connection.modelName,
    timeoutMs: APP_CONSTANTS.AI_RESUME_REVIEW_TIMEOUT_MS,
    managed: input.connection.managed
      ? {
          provenance: input.connection.managed.provenance,
          resourceKey: input.connection.managed.resourceKey,
          operationId,
        }
      : undefined,
    deps: options.deps,
  });
  const generation = await runNestedGeneration({
    model,
    system: RESUME_REVIEW_SYSTEM_PROMPT,
    prompt: buildResumeReviewPrompt(pre.data.normalizedText),
    temperature: TEMPERATURES.FEEDBACK,
    numCtx: APP_CONSTANTS.AI_OLLAMA_NUM_CTX,
    timeoutMs: APP_CONSTANTS.AI_RESUME_REVIEW_TIMEOUT_MS,
    writer: NOOP_WRITER,
    toolCallId: operationId,
    abortSignal: options.signal,
    guard: { running: false },
    label: "review_resume",
    provider: input.connection.provider,
    modelName: input.connection.modelName,
    attrs: { "jobsync.input.resume_chars": pre.data.normalizedText.length },
  });
  if (generation.status !== "ok") {
    if (await settleCancelIfRequested(db, claim)) return;
    return failTask(
      "REVIEW_GENERATION_FAILED",
      generation.status === "incomplete"
        ? "The review stopped before it finished, so nothing was saved."
        : "The review could not be generated. Try again in a moment.",
    );
  }

  const { scores, body } = parseResumeReview(generation.text);
  if (!scores) {
    return failTask(
      "REVIEW_SCORES_MISSING",
      "The review came back without a scores line, so nothing was saved.",
    );
  }
  const reviewData: ResumeReviewData = {
    ...scores,
    body,
    reviewedAt: new Date().toISOString(),
    provider: input.connection.provider,
    model: input.connection.modelName,
    surface: APP_CONSTANTS.AGENT_CHAT_REVIEW_SURFACE,
  };

  let saved = true;
  let saveError: string | undefined;
  if (family === "legacy") {
    try {
      await assertLegacyCareerWriteAllowed(db as PrismaClient);
      const updated = await db.resume.updateMany({
        where: { id: resumeId, profile: { userId: task.userId } },
        data: { reviewData: JSON.stringify(reviewData) },
      });
      if (updated.count !== 1) {
        saved = false;
        saveError = "Resume not found.";
      }
    } catch {
      saved = false;
      saveError = "Failed to save review result.";
    }
  } else {
    saved = false;
    saveError = "Resume variant reviews are not saved in this version.";
  }

  const result: Extract<AgentReviewResumeResult, { status: "ok" }> = {
    status: "ok",
    resumeId,
    title,
    scores,
    body,
    saved,
    ...(saveError ? { saveError } : {}),
  };
  const now = new Date();
  try {
    await db.$transaction(async (tx) => {
      await appendTaskEvent(tx, {
        taskId: claim.taskId,
        epoch: claim.epoch,
        type: HARNESS_TASK_EVENT.TASK_SUCCEEDED,
        payload: { resumeId },
      });
      await guardedTaskUpdate(tx, claim, {
        status: HARNESS_TASK_STATUS.SUCCEEDED,
        pinnedJson: JSON.stringify({
          v: AGENT_ANALYSIS_TASK_INPUT_VERSION,
          operationId,
          result,
        }),
        currentStep: null,
        leaseUntil: null,
        completedAt: now,
      });
    });
  } catch (error) {
    if (error instanceof HarnessOwnershipLost) {
      await settleCancelIfRequested(db, claim);
      return;
    }
    throw error;
  }
}

/** Execute one claimed AGENT_MATCH_JOB / AGENT_REVIEW_RESUME row. */
export async function executeAgentAnalysisTask(
  db: PrismaClient,
  claim: HarnessClaim,
  options: {
    deps?: ExecuteAIConnectionTextDeps;
    env?: NodeJS.ProcessEnv;
    signal?: AbortSignal;
  } = {},
): Promise<void> {
  const task = await db.harnessTask.findUnique({ where: { id: claim.taskId } });
  if (!task) return;
  if (task.status === HARNESS_TASK_STATUS.CANCELLING) {
    await finalizeCancelledTask(db, { taskId: task.id, epoch: claim.epoch });
    return;
  }
  if (
    task.status !== HARNESS_TASK_STATUS.RUNNING ||
    task.claimEpoch !== claim.epoch ||
    task.leaseOwner !== claim.owner
  ) {
    return;
  }

  try {
    if (task.kind === HARNESS_TASK_KIND.AGENT_MATCH_JOB) {
      await executeMatchTask(db, claim, task, options);
    } else if (task.kind === HARNESS_TASK_KIND.AGENT_REVIEW_RESUME) {
      await executeReviewTask(db, claim, task, options);
    }
    await reloadLive(db, claim);
  } catch (error) {
    if (error instanceof HarnessOwnershipLost) {
      await settleCancelIfRequested(db, claim);
      return;
    }
    if (await settleCancelIfRequested(db, claim)) return;
    const code =
      error instanceof TaskFailure
        ? error.code
        : error instanceof CareerRuntimeError
          ? error.code
          : "AGENT_ANALYSIS_EXECUTION_FAILED";
    const detail =
      error instanceof TaskFailure
        ? (error.detail ?? error.message)
        : error instanceof Error
          ? error.message
          : null;
    await failClaimedTask(db, claim, {
      code,
      detail: detail?.slice(0, 500) ?? null,
    });
    if (!(error instanceof TaskFailure)) {
      log.error("[harness] agent analysis task crashed", {
        taskId: claim.taskId,
        ...agentTurnCorrelationFields({
          requestId: claim.requestKey,
          executionPath: "HARNESS_TASK",
          error,
        }),
        error: String(error),
      });
    }
  }
}
