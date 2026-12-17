"use server";

import prisma from "@/lib/db";
import {
  decideOperationProposal,
  getOperationProposal,
  getOperationProposals,
  listAttentionProposals,
  OperationProposalError,
  reproposeOperation,
  resolveUncertainProposal,
  withdrawOperationProposal,
} from "@/lib/agent/operationProposal";
import { unarchiveOwnedChatConversation } from "@/lib/agent/chatConversationStore";
import { decodeHistory } from "@/lib/agent/historyCodec";
import { optimisticUndoMetaFromOutput } from "@/lib/agent/optimisticUndo";
import { undoTodayPlanOperationInTx } from "@/lib/todayPlan/service";
import { isToolUIPart, type UIMessage } from "ai";
import { requireUser } from "./shared";

type Result<T> =
  | { success: true; data: T }
  | { success: false; message: string; code?: string };

function fail<T>(error: unknown, fallback: string): Result<T> {
  if (error instanceof OperationProposalError) {
    return { success: false, message: error.message, code: error.code };
  }
  return { success: false, message: fallback };
}

/** One durable proposal by id / approvalId / toolCallId. */
export async function getOperationProposalAction(input: {
  proposalId?: string;
  approvalId?: string;
  toolCallId?: string;
}): Promise<Result<unknown>> {
  try {
    const user = await requireUser();
    const dto = await getOperationProposal(prisma, {
      userId: user.id,
      proposalId: input.proposalId,
      approvalId: input.approvalId,
      toolCallId: input.toolCallId,
    });
    return { success: true, data: dto };
  } catch (error) {
    return fail(error, "Failed to load the operation proposal.");
  }
}

/** Bounded batch read used by the shared transcript proposal-state layer. */
export async function getOperationProposalsAction(input: {
  proposalIds?: string[];
  approvalIds?: string[];
}): Promise<Result<unknown[]>> {
  try {
    const user = await requireUser();
    const rows = await getOperationProposals(prisma, {
      userId: user.id,
      proposalIds: Array.isArray(input.proposalIds) ? input.proposalIds.slice(0, 50) : [],
      approvalIds: Array.isArray(input.approvalIds) ? input.approvalIds.slice(0, 50) : [],
    });
    return { success: true, data: rows };
  } catch (error) {
    return fail(error, "Failed to load operation proposals.");
  }
}

/** Pending + needs-attention proposals for the chat panel entry. */
export async function listOperationProposalsAction(): Promise<Result<unknown[]>> {
  try {
    const user = await requireUser();
    const rows = await listAttentionProposals(prisma, user.id);
    return { success: true, data: rows };
  } catch (error) {
    return fail(error, "Failed to list operation proposals.");
  }
}

/**
 * Decide a durable proposal outside the chat HTTP round — the approval
 * lifecycle no longer depends on a live chat request. APPROVED mints the
 * harness task in the same commit.
 */
export async function decideOperationProposalAction(input: {
  proposalId: string;
  decision: "approve" | "reject";
  reason?: string;
  editedInput?: Record<string, unknown>;
}): Promise<Result<unknown>> {
  try {
    const user = await requireUser();
    const result = await decideOperationProposal(prisma, {
      userId: user.id,
      proposalId: input.proposalId,
      decision: input.decision,
      reason: input.reason,
      editedInput: input.editedInput,
    });
    if (result.state === "approved") {
      void import("@/lib/harness/runner")
        .then((m) => m.kickHarnessRunner(prisma))
        .catch(() => undefined);
    }
    const dto = await getOperationProposal(prisma, {
      userId: user.id,
      proposalId: input.proposalId,
    });
    return { success: true, data: { state: result.state, proposal: dto } };
  } catch (error) {
    return fail(error, "Failed to decide the operation proposal.");
  }
}

/** Withdraw an undecided or approved-but-undispatched proposal. */
export async function withdrawOperationProposalAction(input: {
  proposalId: string;
}): Promise<Result<unknown>> {
  try {
    const user = await requireUser();
    const result = await withdrawOperationProposal(prisma, {
      userId: user.id,
      proposalId: input.proposalId,
    });
    const dto = await getOperationProposal(prisma, {
      userId: user.id,
      proposalId: input.proposalId,
    });
    return { success: true, data: { state: result.state, proposal: dto } };
  } catch (error) {
    return fail(error, "Failed to withdraw the operation proposal.");
  }
}

/** Re-execution is always a new proposal linked to the old one's history. */
export async function reproposeOperationAction(input: {
  proposalId: string;
}): Promise<Result<unknown>> {
  try {
    const user = await requireUser();
    const { proposalId } = await reproposeOperation(prisma, {
      userId: user.id,
      proposalId: input.proposalId,
    });
    const dto = await getOperationProposal(prisma, {
      userId: user.id,
      proposalId,
    });
    return { success: true, data: { proposalId, proposal: dto } };
  } catch (error) {
    return fail(error, "Failed to re-propose the operation.");
  }
}

/** The user's own attestation after checking Notion — evidence only. */
export async function resolveUncertainProposalAction(input: {
  proposalId: string;
  resolution: "HAPPENED" | "NOT_HAPPENED" | "STILL_UNCERTAIN";
}): Promise<Result<unknown>> {
  try {
    const user = await requireUser();
    await resolveUncertainProposal(prisma, {
      userId: user.id,
      proposalId: input.proposalId,
      resolution: input.resolution,
    });
    const dto = await getOperationProposal(prisma, {
      userId: user.id,
      proposalId: input.proposalId,
    });
    return { success: true, data: dto };
  } catch (error) {
    return fail(error, "Failed to record the manual reconciliation.");
  }
}

/** Restore an archived source conversation so its proposal can be approved. */
export async function restoreProposalSourceAction(input: {
  conversationId: string;
}): Promise<Result<{ conversationId: string }>> {
  try {
    const user = await requireUser();
    await unarchiveOwnedChatConversation(user.id, input.conversationId);
    return { success: true, data: { conversationId: input.conversationId } };
  } catch (error) {
    return fail(error, "Failed to restore the source conversation.");
  }
}


/** Idempotently roll back one low-risk optimistic write whose undo receipt is
 * embedded in the durable transcript. The transcript receipt is the ownership
 * boundary and the single-use marker; entity state is re-checked in the same
 * transaction so a later user edit is never clobbered. */
export async function undoOptimisticAgentWriteAction(input: {
  conversationId: string;
  toolCallId: string;
}): Promise<Result<unknown>> {
  try {
    const user = await requireUser();
    const result = await prisma.$transaction(async (tx) => {
      const row = await tx.chatConversation.findFirst({
        where: { id: input.conversationId, userId: user.id, archivedAt: null, activeRequestId: null },
        select: { id: true, revision: true, messages: true },
      });
      if (!row) throw new OperationProposalError("CONVERSATION_UNAVAILABLE");
      const messages = JSON.parse(decodeHistory(row.messages)) as UIMessage[];
      let targetMessage: UIMessage | undefined;
      let targetPart: UIMessage["parts"][number] | undefined;
      for (const message of messages) {
        for (const part of message.parts ?? []) {
          if (isToolUIPart(part) && part.toolCallId === input.toolCallId && part.state === "output-available") {
            targetMessage = message;
            targetPart = part;
          }
        }
      }
      if (!targetMessage || !targetPart || !isToolUIPart(targetPart)) {
        throw new OperationProposalError("UNDO_RECEIPT_NOT_FOUND");
      }
      const output = targetPart.output as Record<string, unknown>;
      const undo = optimisticUndoMetaFromOutput(output);
      if (!undo) throw new OperationProposalError("UNDO_NOT_AVAILABLE");
      if (undo.status === "undone") {
        return {
          status: "already_undone",
          toolCallId: input.toolCallId,
          revision: row.revision,
          undoneAt: undo.undoneAt,
        };
      }

      let rollbackStatus = "ok";
      let detail: string | undefined;
      if (undo.toolName === "today_plan" && undo.operationId) {
        const undone = await undoTodayPlanOperationInTx(tx, { userId: user.id, conversationId: row.id }, undo.operationId);
        rollbackStatus = undone.status;
      } else if (undo.toolName === "add_job" && undo.entityId) {
        if (undo.canonical) {
          const updated = await tx.jobOpportunity.updateMany({
            where: { id: undo.entityId, userId: user.id, archivedAt: null },
            data: { archivedAt: new Date() },
          });
          rollbackStatus = updated.count === 1 ? "ok" : "already_undone";
        } else {
          const archived = await tx.jobStatus.findFirst({ where: { value: "archived" }, select: { id: true } });
          if (!archived) throw new OperationProposalError("UNDO_FAILED");
          const updated = await tx.job.updateMany({
            where: { id: undo.entityId, userId: user.id, statusId: { not: archived.id } },
            data: { statusId: archived.id },
          });
          rollbackStatus = updated.count === 1 ? "ok" : "already_undone";
        }
      } else if (undo.toolName === "job_note_write" && undo.entityId) {
        const deleted = undo.canonical
          ? await tx.jobOpportunityNote.deleteMany({ where: { id: undo.entityId, userId: user.id } })
          : await tx.note.deleteMany({ where: { id: undo.entityId, userId: user.id } });
        rollbackStatus = deleted.count > 0 ? "ok" : "already_undone";
      } else if (undo.toolName === "task_write" && undo.entityId) {
        if (undo.action === "create") {
          const deleted = await tx.task.deleteMany({ where: { id: undo.entityId, userId: user.id } });
          rollbackStatus = deleted.count === 1 ? "ok" : "already_undone";
        } else {
          const current = await tx.task.findFirst({ where: { id: undo.entityId, userId: user.id }, select: { status: true } });
          if (!current) rollbackStatus = "already_undone";
          else if (current.status === undo.previousStatus) rollbackStatus = "already_undone";
          else if (
            (undo.action === "complete" && current.status !== "complete") ||
            (undo.action === "cancel" && current.status !== "cancelled")
          ) {
            rollbackStatus = "conflict";
            detail = "The task changed after this write; undo was not applied.";
          } else {
            await tx.task.update({
              where: { id: undo.entityId },
              data: {
                status: undo.previousStatus ?? "in-progress",
                ...(undo.previousPercentComplete !== undefined ? { percentComplete: undo.previousPercentComplete } : {}),
              },
            });
            rollbackStatus = "ok";
          }
        }
      } else if (undo.toolName === "reminder_write" && undo.entityId) {
        const deleted = await tx.reminder.deleteMany({ where: { id: undo.entityId, userId: user.id } });
        rollbackStatus = deleted.count === 1 ? "ok" : "already_undone";
      } else if (undo.toolName === "questions_write" && undo.entityIds?.length) {
        const updated = await tx.question.updateMany({
          where: { id: { in: undo.entityIds }, createdBy: user.id, isActive: true, deletedAt: null },
          data: { isActive: false, deletedAt: new Date() },
        });
        rollbackStatus = updated.count > 0 ? "ok" : "already_undone";
      } else if (
        undo.toolName === "user_memory" &&
        undo.entityId &&
        undo.category &&
        undo.key &&
        undo.content
      ) {
        const current = await tx.userMemoryEntry.findFirst({
          where: { id: undo.entityId, userId: user.id },
        });
        if (undo.action === "delete") {
          if (current) {
            rollbackStatus = "conflict";
            detail = "The memory entry changed after this write; undo was not applied.";
          } else {
            const slotConflict = await tx.userMemoryEntry.findFirst({
              where: { userId: user.id, category: undo.category, key: undo.key },
              select: { id: true },
            });
            if (slotConflict) {
              rollbackStatus = "conflict";
              detail = "The memory slot changed after this write; undo was not applied.";
            } else {
              await tx.userMemoryEntry.create({
                data: {
                  id: undo.entityId,
                  userId: user.id,
                  category: undo.category,
                  key: undo.key,
                  content: undo.previousContent ?? undo.content,
                  source: undo.previousSource ?? undo.source ?? "AI_EXTRACTED",
                },
              });
              rollbackStatus = "ok";
            }
          }
        } else if (undo.created === true) {
          if (!current) rollbackStatus = "already_undone";
          else if (
            current.category !== undo.category ||
            current.key !== undo.key ||
            current.content !== undo.content
          ) {
            rollbackStatus = "conflict";
            detail = "The memory entry changed after this write; undo was not applied.";
          } else {
            await tx.userMemoryEntry.delete({ where: { id: current.id } });
            rollbackStatus = "ok";
          }
        } else {
          if (
            !current ||
            current.category !== undo.category ||
            current.key !== undo.key ||
            current.content !== undo.content
          ) {
            rollbackStatus = "conflict";
            detail = "The memory entry changed after this write; undo was not applied.";
          } else {
            await tx.userMemoryEntry.update({
              where: { id: current.id },
              data: {
                content: undo.previousContent ?? undo.content,
                source: undo.previousSource ?? undo.source ?? current.source,
              },
            });
            rollbackStatus = "ok";
          }
        }
      } else {
        throw new OperationProposalError("UNDO_NOT_AVAILABLE");
      }
      if (rollbackStatus === "conflict") {
        return { status: "conflict", message: detail ?? "The entity changed after this write; undo was not applied." };
      }

      // Mark the durable receipt single-use inside the same transaction. Even
      // when the entity was already absent/archived, this makes retries
      // explicitly idempotent instead of repeatedly probing state.
      const undoneAt = new Date().toISOString();
      for (const message of messages) {
        for (const part of message.parts ?? []) {
          if (isToolUIPart(part) && part.toolCallId === input.toolCallId && part.state === "output-available") {
            const out = part.output as Record<string, unknown>;
            part.output = {
              ...out,
              undo: { ...undo, status: "undone", undoneAt },
            };
          }
        }
      }
      const saved = await tx.chatConversation.updateMany({
        where: { id: row.id, userId: user.id, revision: row.revision, activeRequestId: null },
        data: { messages: JSON.stringify(messages), revision: { increment: 1 } },
      });
      if (saved.count !== 1) throw new OperationProposalError("CONVERSATION_STALE_WRITE");
      return {
        status: rollbackStatus,
        toolCallId: input.toolCallId,
        revision: row.revision + 1,
        undoneAt,
      };
    });
    return { success: true, data: result };
  } catch (error) {
    return fail(error, "Failed to undo the write.");
  }
}
