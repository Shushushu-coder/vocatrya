import { tool, type UIMessage } from "ai";
import type { Prisma } from "@prisma/client";
import {
  checkpointConversationTool,
  ConversationRequestError,
  type ConversationRequest,
} from "../conversationRequest";
import { AGENT_TOOL_DESCRIPTIONS } from "@/lib/agent/prompt";
import {
  executeQuestionsWrite,
  validateQuestionsWriteInput,
} from "@/lib/agent/questionWrite";
import {
  consumeWriteDiffPreview,
  previewQuestionsWrite,
  rememberWriteDiffPreview,
} from "../writeDiffPreview.server";
import { AgentQuestionsWriteSchema } from "@/models/agent.schema";
import { log } from "@/lib/telemetry";
import type { AgentQuestionsWriteResult } from "@/models/agent.model";
import { isApprovedApprovalResume } from "../beforeWriteVerify";
import { readAgentWriteOriginalVersions } from "../writeDiffs";

/** The persisted approval card is the restart-durable carrier of the
 * freeze-time originals. AI SDK execution options only retain model-message
 * approval state, so the builder's UIMessage history is the trustworthy place
 * to recover that evidence after the in-memory preview cache is gone. */
function frozenOriginalVersionsFromMessages(
  messages: readonly UIMessage[] | undefined,
  toolCallId: string,
) {
  if (!messages || !toolCallId) return null;
  for (let messageIndex = messages.length - 1; messageIndex >= 0; messageIndex -= 1) {
    const parts = (messages[messageIndex] as { parts?: unknown[] }).parts ?? [];
    for (let partIndex = parts.length - 1; partIndex >= 0; partIndex -= 1) {
      const part = parts[partIndex];
      if (!part || typeof part !== "object" || Array.isArray(part)) continue;
      const row = part as Record<string, unknown>;
      if (row.toolCallId !== toolCallId) continue;
      const metadata = row.toolMetadata;
      if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return null;
      const vocatrya = (metadata as Record<string, unknown>).vocatrya;
      if (!vocatrya || typeof vocatrya !== "object" || Array.isArray(vocatrya)) return null;
      return readAgentWriteOriginalVersions(
        (vocatrya as Record<string, unknown>).originalVersions,
      );
    }
  }
  return null;
}

/**
 * Pilot's question-bank writer. userId is captured from the authenticated
 * session; the model cannot supply or override it. The bare tool gate is
 * conservative: updates stay approval-gated in every permission mode, while
 * the shared rules-mode mediation may lift only low-risk create calls.
 */
export function buildQuestionsWriteTool(
  userId: string,
  options?: { request?: ConversationRequest; messages?: readonly UIMessage[] },
) {
  return tool({
    description: AGENT_TOOL_DESCRIPTIONS.questions_write,
    inputSchema: AgentQuestionsWriteSchema,
    needsApproval: async (raw, approval) => {
      // The AI SDK declares the options object, but regression tests and some
      // mediation paths probe the gate with input alone. Treat missing options
      // as a fresh call instead of throwing before validation can produce the
      // corrective no-op/invalid-input outcome.
      const toolCallId = typeof approval?.toolCallId === "string" ? approval.toolCallId : "";
      const approvedResume = toolCallId
        ? isApprovedApprovalResume(approval, toolCallId)
        : false;
      const schemaValid = validateQuestionsWriteInput(raw).ok;
      const preview = await previewQuestionsWrite({
        userId,
        rawInput: (raw ?? {}) as Record<string, unknown>,
      });
      // Schema-invalid input must execute immediately so the executor returns
      // its corrective validation error; freezing it into an approval card
      // would waste the user's confirmation on a write that cannot succeed.
      if (!schemaValid && !approvedResume) return false;
      // An approved resume re-evaluates this hook before execution. Do not
      // overwrite the original freeze cache with that later re-preview: the
      // whole point of the cache/metadata pair is to preserve the pre-wait
      // original values until the execution consumes them.
      if (toolCallId && !approvedResume) rememberWriteDiffPreview(toolCallId, raw ?? {}, preview);
      return approvedResume || (!preview.noChanges && !preview.inputError);
    },
    execute: async (raw, exec): Promise<AgentQuestionsWriteResult> => {
      const prevalidated = validateQuestionsWriteInput(raw);
      if (!prevalidated.ok) {
        // Returned, not thrown, so the model can see the actionable correction
        // and retry. No write was attempted.
        const action = prevalidated.error && raw && typeof raw === "object" && (raw as { action?: unknown }).action === "update"
          ? "update"
          : "create";
        return action === "update"
          ? {
              action,
              status: "failed",
              saved: false,
              validationError: prevalidated.error,
            }
          : {
              action,
              status: "failed",
              saved: false,
              createdCount: 0,
              duplicateCount: 0,
              failedCount: 0,
              items: [],
              newTags: [],
              validationError: prevalidated.error,
            };
      }

      // The freeze-time preview carries the original-value version basis for
      // waiting-period overwrite protection. The in-memory cache is only a
      // same-process fast path; the persisted approval part is the restart-
      // durable carrier. Without either, fail closed instead of minting a
      // fresh execution-time basis and silently overwriting a waiting edit.
      const toolCallId = typeof exec?.toolCallId === "string" && exec.toolCallId
        ? exec.toolCallId
        : `questions-write-${Date.now()}`;
      const messageOriginals = frozenOriginalVersionsFromMessages(options?.messages, toolCallId);
      const cachedPreview = consumeWriteDiffPreview(toolCallId, raw ?? {});
      // Approval admission canonicalizes the persisted input, so the exact
      // input-key cache lookup can miss even though this is still the same
      // toolCallId and target. The original freeze preview remains valid CAS
      // evidence (never as the edited execution input); consume it keyed only
      // by toolCallId so terminal execution cannot reuse it later.
      const cachedFreezePreview = cachedPreview ?? consumeWriteDiffPreview(toolCallId);
      const writePreview = cachedPreview ?? await previewQuestionsWrite({
        userId,
        rawInput: (raw ?? {}) as Record<string, unknown>,
      });
      // Approval edits may change the proposed value, never the original
      // freeze basis. On an approved resume, only the persisted approval part
      // or the original same-process preview cache is trustworthy; a fresh
      // execution-time re-preview must not become a retroactive freeze basis,
      // or a waiting-period edit would be silently re-approved. Direct
      // low-level execution (unit probes and non-approval creates) may still
      // use the immediate preview because there is no approval waiting period.
      const approvedResume = isApprovedApprovalResume(exec, toolCallId);
      const cachedOriginals = cachedFreezePreview?.originalVersions ?? null;
      const expectedOriginals = approvedResume
        ? messageOriginals ?? cachedOriginals ?? null
        : messageOriginals ?? cachedOriginals ?? writePreview.originalVersions ?? null;
      // Execute the storage-semantics input from the shared preview, not the
      // raw model/edit payload: fields that already matched at approval time
      // are not part of the approved write. The all-no-op fallback remains
      // schema-valid and settles as the honest noChanges receipt.
      const executionInput = writePreview.noChanges ? prevalidated.data : writePreview.input;

      const started = Date.now();
      try {
        const mutate = (tx?: Prisma.TransactionClient) =>
          executeQuestionsWrite({
            userId,
            rawInput: executionInput,
            ...(tx ? { db: tx } : {}),
            expectedOriginals,
          });
        if (options?.request) {
          return await checkpointConversationTool(
            options.request,
            {
              toolName: "questions_write",
              toolCallId,
              input: executionInput,
            },
            (tx) => mutate(tx),
          );
        }
        return await mutate();
      } catch (error) {
        if (error instanceof ConversationRequestError) throw error;
        log.error("[agent-chat] questions_write failed", {
          tool: "questions_write",
          result: "failed",
          elapsedMs: Date.now() - started,
          error: error instanceof Error ? error.name : "error",
        });
        const action = prevalidated.data.action;
        return action === "update"
          ? {
              action,
              status: "failed",
              saved: false,
              questionId: prevalidated.data.questionId,
              detail: "Saving the question failed. Try again, or edit it from the Questions page.",
            }
          : {
              action,
              status: "failed",
              saved: false,
              createdCount: 0,
              duplicateCount: 0,
              failedCount: prevalidated.data.items?.length ?? 0,
              items: (prevalidated.data.items ?? []).map((item, index) => ({
                index,
                question: item.question,
                status: "failed" as const,
                detail: "This item could not be saved.",
              })),
              newTags: [],
            };
      }
    },
  });
}
