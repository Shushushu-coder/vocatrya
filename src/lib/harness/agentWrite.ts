import "server-only";

import type { Prisma, PrismaClient } from "@prisma/client";
import type { LanguageModel } from "ai";
import type { ExecuteAIConnectionTextDeps } from "@/lib/ai/execution";
import type {
  AgentFeishuWriteVerify,
  AgentNotionWriteVerify,
} from "@/models/agent.model";
import { NOTION_DELETE_PAGES_REMOTE_BATCH } from "@/models/agent.schema";
import {
  NOTION_ERROR,
  NotionError,
  isNotionError,
} from "@/lib/extensions/notion/errors";
import {
  callNotionRemoteTool,
  classifyNotionToolError,
  mapNotionRemoteError,
  remoteToolText,
} from "@/lib/extensions/notion/mcpClient";
import { resolveNotionAccessToken } from "@/lib/extensions/notion/service";
import { NOTION_TOOL } from "@/lib/extensions/notion/constants";
import { pickRemoteArgs } from "@/lib/extensions/notion/remoteArgs";
import { resolveNotionRemoteMeta } from "@/lib/agent/tools/notion";
import {
  FEISHU_ERROR,
  FeishuError,
  isFeishuError,
} from "@/lib/extensions/feishu/errors";
import { mapFeishuRemoteError } from "@/lib/extensions/feishu/api";
import {
  resolveFeishuAccessToken,
  resolveFeishuRemoteMeta,
} from "@/lib/extensions/feishu/service";
import { executeFeishuWrite } from "@/lib/extensions/feishu/writeRemote";
import {
  DETACHED_WRITE_SPECS,
  detachedProviderOf,
  detachedWriteInputHash,
  type DetachedWriteResult,
  type DetachedWriteSpec,
  type DetachedWriteVerify,
} from "@/lib/agent/detachedWrite";
import { executeInterviewWrite } from "@/lib/agent/interviewWrite.server";
import { getUserTimeZone } from "@/lib/userSettings/timeZone.server";
import {
  executeAddJobWrite,
  executeCanonicalMatchJobWrite,
  executeDeckWriteOperation,
  executeLegacyMatchJobWrite,
  executeP1P2WriteOperation,
  executeQuestionsWriteOperation,
  executeTodayPlanWrite,
  executeUpdateApplicationStatusWrite,
  executeUpdateJobWrite,
  isLocalProposalWriteTool,
  localProposalInputHash,
  validateLocalProposalInput,
  type LocalProposalMaterial,
  type LocalProposalWriteToolName,
} from "@/lib/agent/localProposalWrite";
import { effectiveAgentToolNames } from "@/lib/agent/toolPermissions";
import { readAgentWriteOriginalVersions } from "@/lib/agent/writeDiffs";
import { resolveProposalApprovalSurface } from "@/lib/agent/operationProposal";
import {
  mergeUserEditedFields,
  readUserEditedFields,
  type AgentUserEditedFields,
} from "@/lib/agent/approvalEdits";
import {
  contextWithObservedCaptures,
  contextWithWorkspaceTruthDelta,
  observedEntityCapturesFromToolOutput,
  parseConversationContext,
  serializeConversationContext,
} from "@/lib/agent/conversationContext";
import {
  AGENT_PROPOSAL_OUTCOME,
  AGENT_PROPOSAL_REASON,
  AGENT_PROPOSAL_STATUS,
} from "@/lib/agent/operationProposalContract";
import {
  AGENT_TOOL_EXECUTION_STATUS,
} from "@/lib/agent/toolExecution";
import { log } from "@/lib/telemetry";
import {
  appendTaskEvent,
  guardedTaskUpdate,
  writeStepCheckpoint,
  type HarnessClaim,
} from "./taskService";
import {
  AGENT_WRITE_TASK_STEP,
  HARNESS_TASK_EVENT,
  HARNESS_TASK_STATUS,
  HarnessOwnershipLost,
} from "./types";

type Db = PrismaClient | Prisma.TransactionClient;

/**
 * AGENT_TOOL_WRITE executor — VERIFY → DISPATCH → SETTLE against the
 * durable AgentOperationProposal authority. The dispatch marker (CAS on
 * dispatchedAt) is "the remote call may be out", never a success claim;
 * everything that cannot be proven settles UNCERTAIN and is never resent.
 */

type SettleInput = {
  outcomeStatus: string;
  outcome: DetachedWriteResult | Record<string, unknown>;
  taskStatus: string;
  failureCode?: string | null;
  failureDetail?: string | null;
  eventType?: string;
  /** Local-write receipt metadata used only for the AWG-S3 session watermark. */
  receiptToolName?: string;
  receiptInput?: unknown;
  conversationId?: string | null;
  userId?: string;
};

function objectRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

/** Persist the settled local write's final field values in the same harness
 * transaction as the proposal outcome. User-edited fields keep USER_CONFIRMED
 * authority and emit the one-shot cross-path truth delta. */
async function persistLocalWriteObservations(
  tx: Prisma.TransactionClient,
  input: SettleInput,
): Promise<void> {
  if (!input.receiptToolName || !input.conversationId || !input.userId) return;
  const captures = observedEntityCapturesFromToolOutput(
    input.receiptToolName,
    input.receiptInput,
    input.outcome,
  );
  if (captures.length === 0) return;
  const row = await tx.chatConversation.findFirst({
    where: { id: input.conversationId, userId: input.userId },
    select: { context: true },
  });
  if (!row) return;
  let context = contextWithObservedCaptures(
    parseConversationContext(row.context),
    captures,
    "OBSERVED",
  );
  const output = objectRecord(input.outcome);
  const userEditedFields = objectRecord(output?.userEditedFields);
  if (userEditedFields && Object.keys(userEditedFields).length > 0 && Array.isArray(output?.fieldDiffs)) {
    for (const capture of captures) {
      const updatedFields: Record<string, { before: unknown; after: unknown }> = {};
      for (const diffRow of output.fieldDiffs as unknown[]) {
        const row = objectRecord(diffRow);
        if (!row || typeof row.field !== "string" || row.field.includes(".") || !("after" in row)) continue;
        updatedFields[row.field] = { before: row.before, after: row.after };
      }
      if (Object.keys(updatedFields).length === 0) continue;
      context = contextWithWorkspaceTruthDelta({
        context,
        entityKey: capture.entityKey,
        source: "approval_edit",
        updatedFields,
      });
    }
  }
  const serialized = serializeConversationContext(context);
  if (serialized === (row.context ?? "")) return;
  await tx.chatConversation.updateMany({
    where: { id: input.conversationId, userId: input.userId, context: row.context },
    data: { context: serialized },
  });
}

async function settleWrite(
  db: PrismaClient,
  claim: HarnessClaim,
  proposalId: string,
  input: SettleInput,
): Promise<boolean> {
  const now = new Date();
  const run = async (tx: Prisma.TransactionClient) => {
    await appendTaskEvent(tx, {
      taskId: claim.taskId,
      epoch: claim.epoch,
      type:
        input.eventType ??
        (input.taskStatus === HARNESS_TASK_STATUS.SUCCEEDED
          ? HARNESS_TASK_EVENT.TASK_SUCCEEDED
          : input.taskStatus === HARNESS_TASK_STATUS.CANCELLED
            ? HARNESS_TASK_EVENT.TASK_CANCELLED
            : HARNESS_TASK_EVENT.TASK_FAILED),
      payload: {
        proposalId,
        outcomeStatus: input.outcomeStatus,
        code: input.failureCode ?? null,
      },
    });
    if (input.taskStatus === HARNESS_TASK_STATUS.CANCELLED) {
      const cancelled = await tx.harnessTask.updateMany({
        where: {
          id: claim.taskId,
          status: HARNESS_TASK_STATUS.CANCELLING,
        },
        data: {
          status: HARNESS_TASK_STATUS.CANCELLED,
          failureCode: input.failureCode ?? null,
          failureDetail: input.failureDetail ?? null,
          completedAt: now,
          leaseUntil: null,
        },
      });
      if (cancelled.count !== 1) {
        await guardedTaskUpdate(tx, claim, {
          status: HARNESS_TASK_STATUS.CANCELLED,
          failureCode: input.failureCode ?? null,
          failureDetail: input.failureDetail ?? null,
          completedAt: now,
          leaseUntil: null,
        });
      }
    } else {
      await guardedTaskUpdate(tx, claim, {
        status: input.taskStatus,
        failureCode: input.failureCode ?? null,
        failureDetail: input.failureDetail ?? null,
        completedAt: now,
        leaseUntil: null,
      });
    }
    // The outcome mirror lands in the same commit — a terminal task state
    // can never drift ahead of the proposal's evidence. Only APPROVED rows
    // carry execution outcomes; decided/rejected rows get no mirror.
    await tx.agentOperationProposal.updateMany({
      where: {
        id: proposalId,
        status: AGENT_PROPOSAL_STATUS.APPROVED,
        outcomeStatus: null,
      },
      data: {
        outcomeStatus: input.outcomeStatus,
        outcomeJson: JSON.stringify(input.outcome),
        revision: { increment: 1 },
      },
    });
    await persistLocalWriteObservations(tx, input);
  };
  try {
    await db.$transaction(run);
    return true;
  } catch (error) {
    if (error instanceof HarnessOwnershipLost) return false;
    throw error;
  }
}

/** Map a settled error to the stored write output — fixed codes only. */
function settleOutcome(
  toolName: string,
  error: unknown,
  verify: DetachedWriteVerify,
): { outcome: DetachedWriteResult; outcomeStatus: string; code: string } {
  const provider = detachedProviderOf(toolName) ?? "notion";
  const providerLabel = provider === "feishu" ? "Feishu" : "Notion";
  const codes = provider === "feishu" ? FEISHU_ERROR : NOTION_ERROR;
  const mapped =
    provider === "feishu"
      ? isFeishuError(error)
        ? error
        : mapFeishuRemoteError(error)
      : isNotionError(error)
        ? error
        : mapNotionRemoteError(error);
  if (mapped.code === codes.REAUTH_REQUIRED) {
    return {
      outcome: {
        saved: false,
        tool: toolName,
        status: "reauth_required",
        code: mapped.code,
      },
      outcomeStatus: AGENT_PROPOSAL_OUTCOME.FAILED,
      code: mapped.code,
    };
  }
  if (
    mapped.code === codes.OUTCOME_UNKNOWN ||
    mapped.code === codes.NETWORK
  ) {
    return {
      outcome:
        provider === "feishu"
          ? {
              saved: false,
              tool: toolName,
              status: "unknown",
              code: codes.OUTCOME_UNKNOWN,
              verify: verify as AgentFeishuWriteVerify,
              detail:
                `The request may or may not have reached ${providerLabel}. Inspect with the named read tool and reconcile manually; automatic retry is blocked.`,
            }
          : {
              saved: false,
              tool: toolName,
              status: "unknown",
              code: codes.OUTCOME_UNKNOWN,
              verify: verify as AgentNotionWriteVerify,
              detail:
                `The request may or may not have reached ${providerLabel}. Inspect with the named read tool and reconcile manually; automatic retry is blocked.`,
            },
      outcomeStatus: AGENT_PROPOSAL_OUTCOME.UNCERTAIN,
      code: codes.OUTCOME_UNKNOWN,
    };
  }
  if (mapped.code === codes.VERIFICATION_REQUIRED) {
    return {
      outcome:
        provider === "feishu"
          ? {
              saved: false,
              tool: toolName,
              status: "verification_required",
              code: mapped.code,
              verify: verify as AgentFeishuWriteVerify,
              detail:
                `An earlier write of this input may already have reached ${providerLabel}. Reconcile manually before re-proposing.`,
            }
          : {
              saved: false,
              tool: toolName,
              status: "verification_required",
              code: mapped.code,
              verify: verify as AgentNotionWriteVerify,
              detail:
                `An earlier write of this input may already have reached ${providerLabel}. Reconcile manually before re-proposing.`,
            },
      outcomeStatus: AGENT_PROPOSAL_OUTCOME.UNCERTAIN,
      code: mapped.code,
    };
  }
  return {
    outcome: {
      saved: false,
      tool: toolName,
      status: "failed",
      code: mapped.code,
    },
    outcomeStatus: AGENT_PROPOSAL_OUTCOME.FAILED,
    code: mapped.code,
  };
}

type DeleteIdField = "page_ids" | "ids" | "pages";

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

/** The id list on the remote args the schema picker already chose. */
function deletePageIdField(
  args: Record<string, unknown>,
): { field: DeleteIdField; ids: string[] } | null {
  if (isStringArray(args.page_ids)) return { field: "page_ids", ids: args.page_ids };
  if (isStringArray(args.ids)) return { field: "ids", ids: args.ids };
  if (!Array.isArray(args.pages)) return null;
  const ids: string[] = [];
  for (const page of args.pages) {
    if (!page || typeof page !== "object") return null;
    const pageId = (page as { page_id?: unknown }).page_id;
    if (typeof pageId !== "string") return null;
    ids.push(pageId);
  }
  return { field: "pages", ids };
}

function argsForDeleteBatch(
  args: Record<string, unknown>,
  field: DeleteIdField,
  ids: string[],
): Record<string, unknown> {
  if (field === "pages") {
    return { ...args, pages: ids.map((page_id) => ({ page_id })) };
  }
  return { ...args, [field]: ids };
}

function chunkIds(ids: string[], size: number): string[][] {
  const batches: string[][] = [];
  for (let index = 0; index < ids.length; index += size) {
    batches.push(ids.slice(index, index + size));
  }
  return batches;
}

function receiptFromCall(
  callResult: { isError?: boolean; content: Array<{ type: string; text?: string }> },
  spec: DetachedWriteSpec,
  input: Record<string, unknown>,
): DetachedWriteResult {
  return callResult.isError
    ? {
        saved: false,
        tool: spec.toolName,
        status: "failed",
        code: classifyNotionToolError(callResult, NOTION_ERROR.VALIDATION_FAILED),
        detail: remoteToolText(callResult).slice(0, 500),
      }
    : spec.receipt(remoteToolText(callResult), input);
}

/** Some pages are already in Trash. Do not send the rest, and do not retry the whole batch. */
function partialDeleteReceipt(
  toolName: string,
  deleted: string[],
  verify: DetachedWriteVerify,
): DetachedWriteResult {
  const detail = `Moved ${deleted.length} pages to Trash (${deleted.join(", ")}). The remaining pages were not sent. Reconcile in Notion; automatic retry is blocked.`;
  return {
    saved: false,
    tool: toolName,
    status: "unknown",
    code: NOTION_ERROR.OUTCOME_UNKNOWN,
    verify: verify as AgentNotionWriteVerify,
    detail: detail.slice(0, 500),
  };
}

/**
 * notion-delete-pages accepts NOTION_DELETE_PAGES_REMOTE_BATCH ids per call.
 * One approved batch may be larger; each slice is its own remote call, and
 * the stored receipt lists every page that actually moved.
 */
async function callDeletePages(
  accessToken: string,
  remoteName: string,
  args: Record<string, unknown>,
  spec: DetachedWriteSpec,
  input: Record<string, unknown>,
  verify: DetachedWriteVerify,
  signal?: AbortSignal,
): Promise<DetachedWriteResult> {
  const listed = deletePageIdField(args);
  const batches =
    listed && listed.ids.length > NOTION_DELETE_PAGES_REMOTE_BATCH
      ? chunkIds(listed.ids, NOTION_DELETE_PAGES_REMOTE_BATCH)
      : null;
  if (!listed || !batches) {
    const callResult = await callNotionRemoteTool(accessToken, remoteName, args, {
      signal,
    });
    return receiptFromCall(callResult, spec, input);
  }

  const deleted: string[] = [];
  for (let index = 0; index < batches.length; index += 1) {
    if (index > 0 && signal?.aborted) {
      return partialDeleteReceipt(spec.toolName, deleted, verify);
    }
    const batch = batches[index];
    let callResult;
    try {
      callResult = await callNotionRemoteTool(
        accessToken,
        remoteName,
        argsForDeleteBatch(args, listed.field, batch),
        { signal },
      );
    } catch (error) {
      if (deleted.length === 0) throw error;
      return partialDeleteReceipt(spec.toolName, deleted, verify);
    }
    const batchResult = receiptFromCall(callResult, spec, {
      ...input,
      targets: batch,
    });
    if (!batchResult.saved) {
      if (deleted.length === 0) return batchResult;
      return partialDeleteReceipt(spec.toolName, deleted, verify);
    }
    deleted.push(...("pageIds" in batchResult ? batchResult.pageIds! : batch));
  }
  return {
    saved: true,
    tool: spec.toolName,
    pageId: deleted.length === 1 ? deleted[0] : undefined,
    pageIds: deleted,
  };
}

export type ExecuteAgentWriteOptions = {
  signal?: AbortSignal;
  execDeps?: ExecuteAIConnectionTextDeps;
  matchModel?: LanguageModel;
};

/**
 * Durable VERIFY → DISPATCH → SETTLE executor for local business write
 * proposals (add_job, today_plan, match_job) created by the native MCP bridge.
 * Preserves identical non-resend / expiry / role-surface / unknown-outcome
 * semantics as remote detached writes.
 */
async function executeLocalAgentWriteTask(
  db: PrismaClient,
  claim: HarnessClaim,
  task: { id: string; userId: string },
  toolName: LocalProposalWriteToolName,
  proposal: Prisma.AgentOperationProposalGetPayload<object>,
  opts: ExecuteAgentWriteOptions,
): Promise<void> {
  let userEditedFields: AgentUserEditedFields | undefined;
  let receiptInput: unknown;
  const proposalConversation = proposal.conversationId
    ? await db.chatConversation.findFirst({
        where: { id: proposal.conversationId, userId: task.userId },
        select: { context: true },
      }).catch(() => null)
    : null;
  const observedEntityState = parseConversationContext(proposalConversation?.context).observedEntityState;
  const settle = (input: SettleInput) => settleWrite(db, claim, proposal.id, {
    ...input,
    outcome: mergeUserEditedFields(input.outcome, userEditedFields),
    receiptToolName: toolName,
    receiptInput,
    conversationId: proposal.conversationId,
    userId: task.userId,
  });

  // ---------------------------------------------------------------- VERIFY
  if (proposal.status !== AGENT_PROPOSAL_STATUS.APPROVED) {
    await settle({
      outcomeStatus: AGENT_PROPOSAL_OUTCOME.CANCELLED,
      outcome: { status: "cancelled", code: proposal.status },
      taskStatus: HARNESS_TASK_STATUS.CANCELLED,
      failureCode: "PROPOSAL_NOT_EXECUTABLE",
    });
    return;
  }
  if (proposal.outcomeStatus !== null) {
    let mirror: Record<string, unknown>;
    try {
      mirror = JSON.parse(proposal.outcomeJson!) as Record<string, unknown>;
    } catch {
      mirror = { saved: false, tool: toolName, status: "failed", code: "OUTCOME_CORRUPT" };
    }
    await settle({
      outcomeStatus: proposal.outcomeStatus,
      outcome: mirror,
      taskStatus:
        proposal.outcomeStatus === AGENT_PROPOSAL_OUTCOME.SUCCEEDED
          ? HARNESS_TASK_STATUS.SUCCEEDED
          : proposal.outcomeStatus === AGENT_PROPOSAL_OUTCOME.CANCELLED
            ? HARNESS_TASK_STATUS.CANCELLED
            : HARNESS_TASK_STATUS.FAILED,
      failureCode:
        proposal.outcomeStatus === AGENT_PROPOSAL_OUTCOME.SUCCEEDED
          ? null
          : typeof mirror.code === "string"
            ? mirror.code
            : "OUTCOME_RECORDED",
    });
    return;
  }
  if (proposal.dispatchedAt !== null) {
    await settle({
      outcomeStatus: AGENT_PROPOSAL_OUTCOME.UNCERTAIN,
      outcome: {
        saved: false,
        tool: toolName,
        status: "unknown",
        code: "DISPATCH_OUTCOME_UNKNOWN",
        detail:
          "The operation was dispatched before a restart; whether it completed is unknown. Reconcile manually before re-proposing.",
      },
      taskStatus: HARNESS_TASK_STATUS.FAILED,
      failureCode: "DISPATCH_OUTCOME_UNKNOWN",
    });
    return;
  }
  const now = new Date();
  if (proposal.expiresAt <= now) {
    await settle({
      outcomeStatus: AGENT_PROPOSAL_OUTCOME.CANCELLED,
      outcome: {
        status: "cancelled",
        code: AGENT_PROPOSAL_REASON.AUTHORIZATION_EXPIRED,
      },
      taskStatus: HARNESS_TASK_STATUS.CANCELLED,
      failureCode: AGENT_PROPOSAL_REASON.AUTHORIZATION_EXPIRED,
    });
    return;
  }

  const material = (() => {
    try {
      return JSON.parse(proposal.materialJson ?? "{}") as LocalProposalMaterial;
    } catch {
      return {};
    }
  })();
  userEditedFields = readUserEditedFields(
    (material as { awgUserEdit?: { userEditedFields?: unknown } }).awgUserEdit?.userEditedFields,
  );

  let immutableInput: Record<string, unknown>;
  try {
    immutableInput = JSON.parse(proposal.inputJson) as Record<string, unknown>;
  } catch {
    immutableInput = {};
  }
  const validated = validateLocalProposalInput(toolName, immutableInput, material);
  receiptInput = validated.ok ? validated.data : immutableInput;
  if (!validated.ok || localProposalInputHash(validated.data) !== proposal.inputHash) {
    await settle({
      outcomeStatus: AGENT_PROPOSAL_OUTCOME.FAILED,
      outcome: {
        saved: false,
        tool: toolName,
        status: "failed",
        code: "PROPOSAL_INPUT_CONFLICT",
      },
      taskStatus: HARNESS_TASK_STATUS.FAILED,
      failureCode: "PROPOSAL_INPUT_CONFLICT",
    });
    return;
  }

  if (!proposal.conversationId) {
    await settle({
      outcomeStatus: AGENT_PROPOSAL_OUTCOME.CANCELLED,
      outcome: { status: "cancelled", code: "PROPOSAL_SOURCE_DELETED" },
      taskStatus: HARNESS_TASK_STATUS.CANCELLED,
      failureCode: "PROPOSAL_SOURCE_DELETED",
    });
    return;
  }
  const conversation = await db.chatConversation.findUnique({
    where: { id: proposal.conversationId },
    select: { archivedAt: true, agentRole: true, chatMode: true, activeRole: true },
  });
  if (!conversation) {
    await settle({
      outcomeStatus: AGENT_PROPOSAL_OUTCOME.CANCELLED,
      outcome: { status: "cancelled", code: "PROPOSAL_SOURCE_DELETED" },
      taskStatus: HARNESS_TASK_STATUS.CANCELLED,
      failureCode: "PROPOSAL_SOURCE_DELETED",
    });
    return;
  }
  if (conversation.archivedAt) {
    await settle({
      outcomeStatus: AGENT_PROPOSAL_OUTCOME.FAILED,
      outcome: {
        saved: false,
        tool: toolName,
        status: "failed",
        code: "PROPOSAL_SOURCE_ARCHIVED",
      },
      taskStatus: HARNESS_TASK_STATUS.FAILED,
      failureCode: "PROPOSAL_SOURCE_ARCHIVED",
    });
    return;
  }
  const approvalSurface = resolveProposalApprovalSurface(
    conversation,
    proposal.materialJson,
  );
  const effective = effectiveAgentToolNames({
    agentRole: approvalSurface.agentRole,
    voca: approvalSurface.voca,
  });
  if (!effective.includes(toolName)) {
    await settle({
      outcomeStatus: AGENT_PROPOSAL_OUTCOME.FAILED,
      outcome: {
        saved: false,
        tool: toolName,
        status: "failed",
        code: "PROPOSAL_TOOL_FORBIDDEN",
      },
      taskStatus: HARNESS_TASK_STATUS.FAILED,
      failureCode: "PROPOSAL_TOOL_FORBIDDEN",
    });
    return;
  }

  // Block automatic re-send while an earlier approved same-input proposal has
  // an unresolved or uncertain outcome without manual NOT_HAPPENED attestation.
  const unresolvedProposal = await db.agentOperationProposal.findFirst({
    where: {
      userId: task.userId,
      toolName,
      inputHash: proposal.inputHash,
      id: { not: proposal.id },
      status: AGENT_PROPOSAL_STATUS.APPROVED,
      OR: [
        { outcomeStatus: null },
        { outcomeStatus: AGENT_PROPOSAL_OUTCOME.UNCERTAIN },
      ],
      AND: [
        {
          OR: [
            { manualResolution: null },
            { manualResolution: { in: ["HAPPENED", "STILL_UNCERTAIN"] } },
          ],
        },
      ],
    },
  });
  if (unresolvedProposal) {
    await settle({
      outcomeStatus: AGENT_PROPOSAL_OUTCOME.UNCERTAIN,
      outcome: {
        saved: false,
        tool: toolName,
        status: "verification_required",
        code: "VERIFICATION_REQUIRED",
        detail:
          "An earlier approved operation with the same input has an unresolved outcome. Reconcile manually before re-proposing.",
      },
      taskStatus: HARNESS_TASK_STATUS.FAILED,
      failureCode: "VERIFICATION_REQUIRED",
    });
    return;
  }

  try {
    await writeStepCheckpoint(db, claim, {
      step: AGENT_WRITE_TASK_STEP.DISPATCH,
      pinnedJson: JSON.stringify({ toolName, proposalId: proposal.id }),
      payload: { toolName },
    });
  } catch (error) {
    if (error instanceof HarnessOwnershipLost) return;
    throw error;
  }

  // --------------------------------------------------------------- DISPATCH
  const dispatchKey = `agent-write:${proposal.id}`;
  let dispatchClaimed = false;
  try {
    await db.$transaction(async (tx) => {
      await guardedTaskUpdate(tx, claim, {
        currentStep: AGENT_WRITE_TASK_STEP.SETTLE,
      });
      const claimed = await tx.agentOperationProposal.updateMany({
        where: {
          id: proposal.id,
          status: AGENT_PROPOSAL_STATUS.APPROVED,
          dispatchedAt: null,
          outcomeStatus: null,
          expiresAt: { gt: new Date() },
        },
        data: {
          dispatchKey,
          dispatchedAt: new Date(),
          revision: { increment: 1 },
        },
      });
      if (claimed.count !== 1) throw new HarnessOwnershipLost();
      await appendTaskEvent(tx, {
        taskId: claim.taskId,
        epoch: claim.epoch,
        type: HARNESS_TASK_EVENT.STEP_CHECKPOINT,
        payload: {
          step: AGENT_WRITE_TASK_STEP.DISPATCH,
          proposalId: proposal.id,
          dispatchKey,
          toolName,
        },
      });
      dispatchClaimed = true;
    });
  } catch (error) {
    if (error instanceof HarnessOwnershipLost) {
      const fresh = await db.agentOperationProposal.findUnique({
        where: { id: proposal.id },
      });
      if (
        fresh &&
        fresh.status === AGENT_PROPOSAL_STATUS.APPROVED &&
        fresh.expiresAt <= new Date() &&
        fresh.dispatchedAt === null
      ) {
        await settle({
          outcomeStatus: AGENT_PROPOSAL_OUTCOME.CANCELLED,
          outcome: {
            status: "cancelled",
            code: AGENT_PROPOSAL_REASON.AUTHORIZATION_EXPIRED,
          },
          taskStatus: HARNESS_TASK_STATUS.CANCELLED,
          failureCode: AGENT_PROPOSAL_REASON.AUTHORIZATION_EXPIRED,
        });
      }
      return;
    }
    throw error;
  }
  if (!dispatchClaimed) return;

  const live = await db.harnessTask.findUnique({
    where: { id: claim.taskId },
    select: { status: true },
  });
  if (!live || live.status !== HARNESS_TASK_STATUS.RUNNING || opts.signal?.aborted) {
    await settle({
      outcomeStatus: AGENT_PROPOSAL_OUTCOME.CANCELLED,
      outcome: { status: "cancelled", code: "CANCELLED" },
      taskStatus: HARNESS_TASK_STATUS.CANCELLED,
    });
    return;
  }

  // ---------------------------------------------------------------- SETTLE
  try {
    if (toolName === "add_job") {
      const result = await executeAddJobWrite({
        userId: task.userId,
        rawInput: validated.data,
        canonicalJobs: material.canonicalJobs === true,
        toolCallId: proposal.id,
        db,
      });
      if (result.created) {
        await settle({
          outcomeStatus: AGENT_PROPOSAL_OUTCOME.SUCCEEDED,
          outcome: { ...result, saved: true, tool: "add_job" },
          taskStatus: HARNESS_TASK_STATUS.SUCCEEDED,
          failureCode: null,
        });
      } else {
        const code = result.duplicateOf ? "DUPLICATE_JOB" : "VALIDATION_FAILED";
        await settle({
          outcomeStatus: AGENT_PROPOSAL_OUTCOME.FAILED,
          outcome: {
            ...result,
            saved: false,
            tool: "add_job",
            status: "failed",
            code,
          },
          taskStatus: HARNESS_TASK_STATUS.FAILED,
          failureCode: code,
        });
      }
      return;
    }

    if (toolName === "questions_write") {
      const result = await executeQuestionsWriteOperation({
        userId: task.userId,
        rawInput: validated.data,
        db,
        expectedOriginals: readAgentWriteOriginalVersions(
          (material as { awgOriginalVersions?: unknown }).awgOriginalVersions,
        ) ?? null,
      });
      if (result.status === "ok") {
        // Duplicates are a settled correct outcome, not an execution failure:
        // the batch was evaluated honestly even when no new row was needed.
        await settle({
          outcomeStatus: AGENT_PROPOSAL_OUTCOME.SUCCEEDED,
          outcome: { ...result, tool: "questions_write" },
          taskStatus: HARNESS_TASK_STATUS.SUCCEEDED,
          failureCode: null,
        });
      } else {
        const code =
          result.status === "partial"
            ? "PARTIAL_QUESTION_WRITE"
            : result.action === "update" && result.evidenceMissingFields?.length
              ? "QUESTION_WRITE_EVIDENCE_MISSING"
              : result.action === "update" && result.conflictFields?.length
                ? "QUESTION_WRITE_CONFLICT"
                : result.validationError
                  ? "VALIDATION_FAILED"
                  : "QUESTION_WRITE_FAILED";
        await settle({
          outcomeStatus: AGENT_PROPOSAL_OUTCOME.FAILED,
          outcome: { ...result, tool: "questions_write", code },
          taskStatus: HARNESS_TASK_STATUS.FAILED,
          failureCode: code,
        });
      }
      return;
    }

    if (toolName === "deck_write") {
      const result = await executeDeckWriteOperation({
        userId: task.userId,
        rawInput: validated.data,
        db,
        expectedOriginals: readAgentWriteOriginalVersions(
          (material as { awgOriginalVersions?: unknown }).awgOriginalVersions,
        ) ?? null,
      });
      if (result.status === "ok") {
        await settle({
          outcomeStatus: AGENT_PROPOSAL_OUTCOME.SUCCEEDED,
          outcome: { ...result, tool: "deck_write" },
          taskStatus: HARNESS_TASK_STATUS.SUCCEEDED,
          failureCode: null,
        });
      } else {
        const code =
          Array.isArray(result.evidenceMissingFields) && result.evidenceMissingFields.length > 0
            ? "DECK_WRITE_EVIDENCE_MISSING"
            : result.staleWrite === true || (Array.isArray(result.conflictFields) && result.conflictFields.length > 0)
              ? "DECK_WRITE_CONFLICT"
              : typeof result.validationError === "string"
                ? "VALIDATION_FAILED"
                : "DECK_WRITE_FAILED";
        await settle({
          outcomeStatus: AGENT_PROPOSAL_OUTCOME.FAILED,
          outcome: { ...result, tool: "deck_write", code },
          taskStatus: HARNESS_TASK_STATUS.FAILED,
          failureCode: code,
        });
      }
      return;
    }

    if ([
      "task_write",
      "job_note_write",
      "reminder_write",
      "save_contact",
      "update_application_profile",
      "resume_variant_write",
      "automation_write",
    ].includes(toolName)) {
      const result = await executeP1P2WriteOperation({
        toolName: toolName as LocalProposalWriteToolName,
        userId: task.userId,
        rawInput: validated.data,
        pageJobId: material.pageJobId ?? null,
        db,
        observedEntityState,
      });
      if (result.status === "ok") {
        await settle({
          outcomeStatus: AGENT_PROPOSAL_OUTCOME.SUCCEEDED,
          outcome: { ...result, tool: toolName },
          taskStatus: HARNESS_TASK_STATUS.SUCCEEDED,
          failureCode: null,
        });
      } else {
        const code = typeof result.validationError === "string" ? "VALIDATION_FAILED" : "P1P2_WRITE_FAILED";
        await settle({
          outcomeStatus: AGENT_PROPOSAL_OUTCOME.FAILED,
          outcome: { ...result, tool: toolName, code },
          taskStatus: HARNESS_TASK_STATUS.FAILED,
          failureCode: code,
        });
      }
      return;
    }

    if (toolName === "update_job" || toolName === "update_application_status") {
      const result = toolName === "update_job"
        ? await executeUpdateJobWrite({
            userId: task.userId,
            pageJobId: material.pageJobId ?? null,
            rawInput: validated.data,
            canonicalJobs: material.canonicalJobs === true,
            db,
            observedEntityState,
          })
        : await executeUpdateApplicationStatusWrite({
            userId: task.userId,
            pageJobId: material.pageJobId ?? null,
            rawInput: validated.data,
            canonicalJobs: material.canonicalJobs === true,
            db,
            observedEntityState,
          });
      if (result.updated) {
        await settle({
          outcomeStatus: AGENT_PROPOSAL_OUTCOME.SUCCEEDED,
          outcome: { ...result, saved: true, tool: toolName },
          taskStatus: HARNESS_TASK_STATUS.SUCCEEDED,
          failureCode: null,
        });
      } else {
        const code = result.archived
          ? "OPPORTUNITY_ARCHIVED"
          : result.unavailable
            ? "RUNTIME_UNAVAILABLE"
            : "VALIDATION_FAILED";
        await settle({
          outcomeStatus: AGENT_PROPOSAL_OUTCOME.FAILED,
          outcome: { ...result, saved: false, tool: toolName, status: "failed", code },
          taskStatus: HARNESS_TASK_STATUS.FAILED,
          failureCode: code,
        });
      }
      return;
    }

    if (toolName === "today_plan") {
      const result = await executeTodayPlanWrite({
        userId: task.userId,
        conversationId: proposal.conversationId,
        rawInput: validated.data,
        operationKey: proposal.id,
        db,
      });
      if (result.status === "ok" && result.saved) {
        await settle({
          outcomeStatus: AGENT_PROPOSAL_OUTCOME.SUCCEEDED,
          outcome: { ...result, saved: true, tool: "today_plan" },
          taskStatus: HARNESS_TASK_STATUS.SUCCEEDED,
          failureCode: null,
        });
      } else {
        const code = result.status.toUpperCase();
        await settle({
          outcomeStatus: AGENT_PROPOSAL_OUTCOME.FAILED,
          outcome: { ...result, saved: false, tool: "today_plan", code },
          taskStatus: HARNESS_TASK_STATUS.FAILED,
          failureCode: code,
        });
      }
      return;
    }

    if (toolName === "interview_write") {
      const result = await executeInterviewWrite({
        userId: task.userId,
        rawInput: validated.data,
        pageJobId: material.pageJobId ?? null,
        timeZone: await getUserTimeZone(task.userId, db).catch(() => undefined),
        db,
        observedEntityState,
      });
      if (result.status === "ok" && result.saved) {
        await settle({
          outcomeStatus: AGENT_PROPOSAL_OUTCOME.SUCCEEDED,
          outcome: { ...result, saved: true, tool: "interview_write" },
          taskStatus: HARNESS_TASK_STATUS.SUCCEEDED,
          failureCode: null,
        });
      } else {
        const code =
          result.status === "failed" && typeof result.code === "string"
            ? result.code
            : result.status.toUpperCase();
        await settle({
          outcomeStatus: AGENT_PROPOSAL_OUTCOME.FAILED,
          outcome: { ...result, saved: false, tool: "interview_write", code },
          taskStatus: HARNESS_TASK_STATUS.FAILED,
          failureCode: code,
        });
      }
      return;
    }

    // match_job
    if (material.freshNativeFull === true) {
      const result = await executeCanonicalMatchJobWrite({
        userId: task.userId,
        pageJobId: material.pageJobId ?? null,
        resumeTitle:
          typeof validated.data.resumeTitle === "string"
            ? validated.data.resumeTitle
            : undefined,
        operationKey: proposal.id,
        db,
        execDeps: opts.execDeps,
        signal: opts.signal,
      });
      if (result.status === "ok") {
        await settle({
          outcomeStatus: AGENT_PROPOSAL_OUTCOME.SUCCEEDED,
          outcome: { ...result, tool: "match_job" },
          taskStatus: HARNESS_TASK_STATUS.SUCCEEDED,
          failureCode: null,
        });
      } else {
        const code =
          "code" in result && typeof result.code === "string"
            ? result.code
            : result.status.toUpperCase();
        await settle({
          outcomeStatus: AGENT_PROPOSAL_OUTCOME.FAILED,
          outcome: { ...result, saved: false, tool: "match_job", code },
          taskStatus: HARNESS_TASK_STATUS.FAILED,
          failureCode: code,
        });
      }
      return;
    }

    const result = await executeLegacyMatchJobWrite({
      userId: task.userId,
      pageJobId: material.pageJobId ?? null,
      rawInput: validated.data,
      connectionId: material.connectionId ?? null,
      modelName: material.model ?? null,
      provider: material.provider ?? null,
      model: opts.matchModel,
      toolCallId: proposal.id,
      abortSignal: opts.signal,
      db,
    });
    if (result.status === "ok" && result.saved) {
      await settle({
        outcomeStatus: AGENT_PROPOSAL_OUTCOME.SUCCEEDED,
        outcome: { ...result, tool: "match_job" },
        taskStatus: HARNESS_TASK_STATUS.SUCCEEDED,
        failureCode: null,
      });
    } else {
      const code = result.status.toUpperCase();
      await settle({
        outcomeStatus: AGENT_PROPOSAL_OUTCOME.FAILED,
        outcome: { ...result, saved: false, tool: "match_job", code },
        taskStatus: HARNESS_TASK_STATUS.FAILED,
        failureCode: code,
      });
    }
  } catch (error) {
    // Dispatched already crossed — any unexpected error/abort after dispatch
    // settles UNCERTAIN rather than auto-retrying.
    log.error("[harness:agent-write] local write error after dispatch", {
      proposalId: proposal.id,
      toolName,
      error: String(error),
    });
    await settle({
      outcomeStatus: AGENT_PROPOSAL_OUTCOME.UNCERTAIN,
      outcome: {
        saved: false,
        tool: toolName,
        status: "unknown",
        code: "OUTCOME_UNKNOWN",
        detail:
          "The write encountered an unexpected error after dispatch; reconcile manually before re-proposing.",
      },
      taskStatus: HARNESS_TASK_STATUS.FAILED,
      failureCode: "OUTCOME_UNKNOWN",
    });
  }
}

export async function executeAgentWriteTask(
  db: PrismaClient,
  claim: HarnessClaim,
  opts: ExecuteAgentWriteOptions = {},
): Promise<void> {
  const task = await db.harnessTask.findUnique({ where: { id: claim.taskId } });
  if (!task || task.status !== HARNESS_TASK_STATUS.RUNNING) return;

  let parsedInput: { v?: string; proposalId?: string; toolName?: string };
  try {
    parsedInput = JSON.parse(task.inputJson) as typeof parsedInput;
  } catch {
    parsedInput = {};
  }
  const proposal = parsedInput.proposalId
    ? await db.agentOperationProposal.findUnique({
        where: { id: parsedInput.proposalId },
      })
    : null;

  if (
    proposal &&
    proposal.userId === task.userId &&
    parsedInput.toolName &&
    isLocalProposalWriteTool(parsedInput.toolName)
  ) {
    await executeLocalAgentWriteTask(
      db,
      claim,
      task,
      parsedInput.toolName,
      proposal,
      opts,
    );
    return;
  }

  const spec = parsedInput.toolName
    ? DETACHED_WRITE_SPECS[parsedInput.toolName]
    : undefined;

  const verifyHint = spec?.verifyOf(
    (() => {
      try {
        return JSON.parse(proposal?.inputJson ?? "{}");
      } catch {
        return {};
      }
    })() as Record<string, unknown>,
  );

  const settle = (input: SettleInput) =>
    settleWrite(db, claim, proposal?.id ?? parsedInput.proposalId ?? "", input);

  if (!proposal || !spec || proposal.userId !== task.userId) {
    await settle({
      outcomeStatus: AGENT_PROPOSAL_OUTCOME.FAILED,
      outcome: {
        saved: false,
        tool: parsedInput.toolName ?? "unknown",
        status: "failed",
        code: "PROPOSAL_MISSING",
      },
      taskStatus: HARNESS_TASK_STATUS.FAILED,
      failureCode: "PROPOSAL_MISSING",
    });
    return;
  }

  // ---------------------------------------------------------------- VERIFY
  if (proposal.status !== AGENT_PROPOSAL_STATUS.APPROVED) {
    // The decision boundary moved under the task (withdrawn / superseded /
    // deleted) — cancel rather than execute.
    await settle({
      outcomeStatus: AGENT_PROPOSAL_OUTCOME.CANCELLED,
      outcome: {
        status: "cancelled",
        code: proposal.status,
      },
      taskStatus: HARNESS_TASK_STATUS.CANCELLED,
      failureCode: "PROPOSAL_NOT_EXECUTABLE",
    });
    return;
  }
  if (proposal.outcomeStatus !== null) {
    // Already settled — mirror the persisted outcome onto the task row.
    const mirror = (() => {
      try {
        return JSON.parse(proposal.outcomeJson!) as DetachedWriteResult;
      } catch {
        return {
          saved: false,
          tool: spec.toolName,
          status: "failed",
          code: "OUTCOME_CORRUPT",
        } as DetachedWriteResult;
      }
    })();
    await settle({
      outcomeStatus: proposal.outcomeStatus,
      outcome: mirror,
      taskStatus:
        proposal.outcomeStatus === AGENT_PROPOSAL_OUTCOME.SUCCEEDED
          ? HARNESS_TASK_STATUS.SUCCEEDED
          : proposal.outcomeStatus === AGENT_PROPOSAL_OUTCOME.CANCELLED
            ? HARNESS_TASK_STATUS.CANCELLED
            : HARNESS_TASK_STATUS.FAILED,
      failureCode:
        proposal.outcomeStatus === AGENT_PROPOSAL_OUTCOME.SUCCEEDED
          ? null
          : (mirror as { code?: string }).code ?? "OUTCOME_RECORDED",
    });
    return;
  }
  if (proposal.dispatchedAt !== null) {
    // A previous epoch crossed the dispatch boundary and died — the call
    // may already be out. Never resend; settle for manual reconcile.
    await settle({
      outcomeStatus: AGENT_PROPOSAL_OUTCOME.UNCERTAIN,
      outcome: {
        saved: false,
        tool: spec.toolName,
        status: "unknown",
        code: "DISPATCH_OUTCOME_UNKNOWN",
        verify: verifyHint,
        detail:
          "The operation was dispatched before a restart; whether it reached the remote service is unknown. Reconcile manually.",
      },
      taskStatus: HARNESS_TASK_STATUS.FAILED,
      failureCode: "DISPATCH_OUTCOME_UNKNOWN",
    });
    return;
  }
  const now = new Date();
  if (proposal.expiresAt <= now) {
    // Approved but never dispatched within the decision window — the
    // authorization expired; the approval stays as history.
    await settle({
      outcomeStatus: AGENT_PROPOSAL_OUTCOME.CANCELLED,
      outcome: {
        status: "cancelled",
        code: AGENT_PROPOSAL_REASON.AUTHORIZATION_EXPIRED,
      },
      taskStatus: HARNESS_TASK_STATUS.CANCELLED,
      failureCode: AGENT_PROPOSAL_REASON.AUTHORIZATION_EXPIRED,
    });
    return;
  }

  let immutableInput: Record<string, unknown>;
  try {
    immutableInput = JSON.parse(proposal.inputJson) as Record<string, unknown>;
  } catch {
    immutableInput = {};
  }
  const validated = spec.schema.safeParse(immutableInput);
  if (
    !validated.success ||
    detachedWriteInputHash(validated.data) !== proposal.inputHash
  ) {
    await settle({
      outcomeStatus: AGENT_PROPOSAL_OUTCOME.FAILED,
      outcome: {
        saved: false,
        tool: spec.toolName,
        status: "failed",
        code: "PROPOSAL_INPUT_CONFLICT",
      },
      taskStatus: HARNESS_TASK_STATUS.FAILED,
      failureCode: "PROPOSAL_INPUT_CONFLICT",
    });
    return;
  }
  const input = validated.data;
  const verify = spec.verifyOf(input);

  // Role/tool surface re-check: the conversation is gone or archived, or
  // the role no longer exposes the tool, the write does not silently run.
  if (!proposal.conversationId) {
    await settle({
      outcomeStatus: AGENT_PROPOSAL_OUTCOME.CANCELLED,
      outcome: { status: "cancelled", code: "PROPOSAL_SOURCE_DELETED" },
      taskStatus: HARNESS_TASK_STATUS.CANCELLED,
      failureCode: "PROPOSAL_SOURCE_DELETED",
    });
    return;
  }
  const conversation = await db.chatConversation.findUnique({
    where: { id: proposal.conversationId },
    select: { archivedAt: true, agentRole: true, chatMode: true, activeRole: true },
  });
  if (!conversation) {
    await settle({
      outcomeStatus: AGENT_PROPOSAL_OUTCOME.CANCELLED,
      outcome: { status: "cancelled", code: "PROPOSAL_SOURCE_DELETED" },
      taskStatus: HARNESS_TASK_STATUS.CANCELLED,
      failureCode: "PROPOSAL_SOURCE_DELETED",
    });
    return;
  }
  if (conversation.archivedAt) {
    await settle({
      outcomeStatus: AGENT_PROPOSAL_OUTCOME.FAILED,
      outcome: {
        saved: false,
        tool: spec.toolName,
        status: "failed",
        code: "PROPOSAL_SOURCE_ARCHIVED",
      },
      taskStatus: HARNESS_TASK_STATUS.FAILED,
      failureCode: "PROPOSAL_SOURCE_ARCHIVED",
    });
    return;
  }
  const approvalSurface = resolveProposalApprovalSurface(
    conversation,
    proposal.materialJson,
  );
  const effective = effectiveAgentToolNames({
    agentRole: approvalSurface.agentRole,
    voca: approvalSurface.voca,
    ...(spec.provider === "feishu"
      ? { feishuTools: [spec.toolName] }
      : { notionTools: [spec.toolName] }),
  });
  if (!effective.includes(spec.toolName)) {
    await settle({
      outcomeStatus: AGENT_PROPOSAL_OUTCOME.FAILED,
      outcome: {
        saved: false,
        tool: spec.toolName,
        status: "failed",
        code: "PROPOSAL_TOOL_FORBIDDEN",
      },
      taskStatus: HARNESS_TASK_STATUS.FAILED,
      failureCode: "PROPOSAL_TOOL_FORBIDDEN",
    });
    return;
  }

  // Prior unresolved same-input operations — proposals and the legacy
  // in-turn execution ledger both count as "may already be out". Blocking
  // is judged PER OPERATION, never per input: a NOT_HAPPENED attestation
  // releases only the proposal it was recorded on (and the legacy ledger
  // row of that same turnKey); HAPPENED, STILL_UNCERTAIN and unattested
  // rows keep blocking any re-send of the same input.
  const attestedTurnKeys = (
    await db.agentOperationProposal.findMany({
      where: {
        userId: task.userId,
        toolName: spec.toolName,
        inputHash: proposal.inputHash,
        manualResolution: "NOT_HAPPENED",
      },
      select: { turnKey: true },
    })
  ).map((r) => r.turnKey);
  const [unresolvedProposal, unresolvedExecution] = await Promise.all([
    db.agentOperationProposal.findFirst({
      where: {
        userId: task.userId,
        toolName: spec.toolName,
        inputHash: proposal.inputHash,
        id: { not: proposal.id },
        status: AGENT_PROPOSAL_STATUS.APPROVED,
        OR: [
          { outcomeStatus: null },
          { outcomeStatus: AGENT_PROPOSAL_OUTCOME.UNCERTAIN },
        ],
        AND: [
          {
            OR: [
              { manualResolution: null },
              { manualResolution: { in: ["HAPPENED", "STILL_UNCERTAIN"] } },
            ],
          },
        ],
      },
    }),
    db.agentToolExecution.findFirst({
      where: {
        userId: task.userId,
        toolName: spec.toolName,
        inputHash: proposal.inputHash,
        turnKey: { notIn: attestedTurnKeys },
        OR: [
          {
            status: {
              in: [
                AGENT_TOOL_EXECUTION_STATUS.PENDING,
                AGENT_TOOL_EXECUTION_STATUS.ABORTED,
              ],
            },
          },
          {
            failureCode: {
              in: [
                NOTION_ERROR.OUTCOME_UNKNOWN,
                NOTION_ERROR.VERIFICATION_REQUIRED,
                FEISHU_ERROR.OUTCOME_UNKNOWN,
                FEISHU_ERROR.VERIFICATION_REQUIRED,
              ],
            },
          },
        ],
      },
    }),
  ]);
  if (unresolvedProposal || unresolvedExecution) {
    const settled = settleOutcome(
      spec.toolName,
      spec.provider === "feishu"
        ? new FeishuError(FEISHU_ERROR.VERIFICATION_REQUIRED)
        : new NotionError(NOTION_ERROR.VERIFICATION_REQUIRED),
      verify,
    );
    await settle({
      outcomeStatus: settled.outcomeStatus,
      outcome: settled.outcome,
      taskStatus: HARNESS_TASK_STATUS.FAILED,
      failureCode: settled.code,
    });
    return;
  }

  const meta = await (spec.provider === "feishu"
    ? resolveFeishuRemoteMeta(task.userId, spec.remoteRequirementsTool, db)
    : resolveNotionRemoteMeta(task.userId, spec.remoteRequirementsTool, db)
  ).catch((error) => ({ error }));
  if ("error" in meta) {
    const settled = settleOutcome(spec.toolName, meta.error, verify);
    await settle({
      outcomeStatus: settled.outcomeStatus,
      outcome: settled.outcome,
      taskStatus: HARNESS_TASK_STATUS.FAILED,
      failureCode: settled.code,
    });
    return;
  }
  const material = (() => {
    try {
      return JSON.parse(proposal.materialJson ?? "{}") as {
        workspaceId?: string | null;
        appId?: string | null;
      };
    } catch {
      return {};
    }
  })();
  const metaAppId = "appId" in meta ? meta.appId : undefined;
  const metaWorkspaceId =
    "workspaceId" in meta ? meta.workspaceId : undefined;
  const connectionChanged =
    spec.provider === "feishu"
      ? material.appId &&
        metaAppId &&
        material.appId !== metaAppId
      : material.workspaceId &&
        metaWorkspaceId &&
        material.workspaceId !== metaWorkspaceId;
  if (connectionChanged) {
    await settle({
      outcomeStatus: AGENT_PROPOSAL_OUTCOME.FAILED,
      outcome: {
        saved: false,
        tool: spec.toolName,
        status: "failed",
        code: "WORKSPACE_CHANGED",
        detail:
          spec.provider === "feishu"
            ? "The Feishu connection now points at a different app; re-propose against the current connection."
            : "The Notion connection now points at a different workspace; re-propose against the current connection.",
      },
      taskStatus: HARNESS_TASK_STATUS.FAILED,
      failureCode: "WORKSPACE_CHANGED",
    });
    return;
  }
  // Feishu calls are built by the provider dispatch itself — there is no
  // remote tool schema to match; the validated input is the argument set.
  const metaInputSchema =
    "inputSchema" in meta ? meta.inputSchema : undefined;
  const args =
    spec.provider === "feishu"
      ? (spec.candidates(input)[0] ?? null)
      : pickRemoteArgs(metaInputSchema, spec.candidates(input));
  if (!args) {
    await settle({
      outcomeStatus: AGENT_PROPOSAL_OUTCOME.FAILED,
      outcome: {
        saved: false,
        tool: spec.toolName,
        status: "failed",
        code: NOTION_ERROR.TOOL_UNAVAILABLE,
      },
      taskStatus: HARNESS_TASK_STATUS.FAILED,
      failureCode: NOTION_ERROR.TOOL_UNAVAILABLE,
    });
    return;
  }
  try {
    await writeStepCheckpoint(db, claim, {
      step: AGENT_WRITE_TASK_STEP.DISPATCH,
      pinnedJson: JSON.stringify({
        remoteName: meta.remoteName,
        args,
        proposalId: proposal.id,
      }),
      payload: { remoteName: meta.remoteName },
    });
  } catch (error) {
    if (error instanceof HarnessOwnershipLost) return;
    throw error;
  }

  // --------------------------------------------------------------- DISPATCH
  // Claim boundary: the CAS writes "may already be out" before any remote
  // call; a concurrent withdraw/delete/expiry or a prior epoch's marker
  // makes the count miss and nothing is sent.
  const dispatchKey = `agent-write:${proposal.id}`;
  let dispatchClaimed = false;
  try {
    await db.$transaction(async (tx) => {
      await guardedTaskUpdate(tx, claim, {
        currentStep: AGENT_WRITE_TASK_STEP.SETTLE,
      });
      const claimed = await tx.agentOperationProposal.updateMany({
        where: {
          id: proposal.id,
          status: AGENT_PROPOSAL_STATUS.APPROVED,
          dispatchedAt: null,
          outcomeStatus: null,
          expiresAt: { gt: new Date() },
        },
        data: {
          dispatchKey,
          dispatchedAt: new Date(),
          revision: { increment: 1 },
        },
      });
      if (claimed.count !== 1) throw new HarnessOwnershipLost();
      await appendTaskEvent(tx, {
        taskId: claim.taskId,
        epoch: claim.epoch,
        type: HARNESS_TASK_EVENT.STEP_CHECKPOINT,
        payload: {
          step: AGENT_WRITE_TASK_STEP.DISPATCH,
          proposalId: proposal.id,
          dispatchKey,
          remoteName: meta.remoteName,
        },
      });
      dispatchClaimed = true;
    });
  } catch (error) {
    if (error instanceof HarnessOwnershipLost) {
      // Lost to a newer claim, a cancel flip, or a decision change — the
      // reload below decides whether a settle is still ours to write.
      const fresh = await db.agentOperationProposal.findUnique({
        where: { id: proposal.id },
      });
      if (
        fresh &&
        fresh.status === AGENT_PROPOSAL_STATUS.APPROVED &&
        fresh.expiresAt <= new Date() &&
        fresh.dispatchedAt === null
      ) {
        await settle({
          outcomeStatus: AGENT_PROPOSAL_OUTCOME.CANCELLED,
          outcome: {
            status: "cancelled",
            code: AGENT_PROPOSAL_REASON.AUTHORIZATION_EXPIRED,
          },
          taskStatus: HARNESS_TASK_STATUS.CANCELLED,
          failureCode: AGENT_PROPOSAL_REASON.AUTHORIZATION_EXPIRED,
        });
      }
      return;
    }
    throw error;
  }
  if (!dispatchClaimed) return;

  // Cancel observation between the claim commit and the call: this epoch
  // still owns the boundary, so not calling is a determinate decision.
  const live = await db.harnessTask.findUnique({
    where: { id: claim.taskId },
    select: { status: true },
  });
  if (!live || live.status !== HARNESS_TASK_STATUS.RUNNING || opts.signal?.aborted) {
    await settle({
      outcomeStatus: AGENT_PROPOSAL_OUTCOME.CANCELLED,
      outcome: { status: "cancelled", code: "CANCELLED" },
      taskStatus: HARNESS_TASK_STATUS.CANCELLED,
    });
    return;
  }

  // Credential resolution is provider-specific; a revoked or disconnected
  // connection fails here, before any remote call goes out.
  let accessToken = "";
  try {
    accessToken =
      spec.provider === "feishu"
        ? await resolveFeishuAccessToken(task.userId, { db, expectedAppId: metaAppId })
        : await resolveNotionAccessToken(task.userId, { db });
  } catch (error) {
    const settled = settleOutcome(spec.toolName, error, verify);
    await settle({
      outcomeStatus: settled.outcomeStatus,
      outcome: settled.outcome,
      taskStatus: HARNESS_TASK_STATUS.FAILED,
      failureCode: settled.code,
    });
    return;
  }

  // ---------------------------------------------------------------- SETTLE
  // Delete batches larger than the remote cap are several calls. The dispatch
  // marker already covers every slice: a crash mid-loop never resends.
  let result: DetachedWriteResult;
  try {
    result =
      spec.provider === "feishu"
        ? receiptFromCall(
            await executeFeishuWrite(task.userId, spec.toolName, input, {
              db,
              expectedAppId: metaAppId,
              signal: opts.signal,
            }),
            spec,
            input,
          )
        : spec.toolName === NOTION_TOOL.deletePages
          ? await callDeletePages(
              accessToken,
              meta.remoteName,
              args,
              spec,
              input,
              verify,
              opts.signal,
            )
          : receiptFromCall(
              await callNotionRemoteTool(accessToken, meta.remoteName, args, {
                signal: opts.signal,
              }),
              spec,
              input,
            );
  } catch (error) {
    const settled = settleOutcome(spec.toolName, error, verify);
    await settle({
      outcomeStatus: settled.outcomeStatus,
      outcome: settled.outcome,
      taskStatus: HARNESS_TASK_STATUS.FAILED,
      failureCode: settled.code,
    });
    return;
  }
  if (!result.saved && result.status === "unknown") {
    (result as { verify?: DetachedWriteVerify }).verify = verify;
  }
  await settle({
    outcomeStatus: result.saved
      ? AGENT_PROPOSAL_OUTCOME.SUCCEEDED
      : result.status === "unknown"
        ? AGENT_PROPOSAL_OUTCOME.UNCERTAIN
        : AGENT_PROPOSAL_OUTCOME.FAILED,
    outcome: result,
    taskStatus: result.saved
      ? HARNESS_TASK_STATUS.SUCCEEDED
      : HARNESS_TASK_STATUS.FAILED,
    failureCode: result.saved ? null : result.code,
  });
}

export function agentWriteLog(event: string, fields: Record<string, unknown>) {
  log.info(`[harness:agent-write] ${event}`, fields);
}
