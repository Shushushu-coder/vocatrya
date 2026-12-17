import { tool, type UIMessage } from "ai";
import type { Prisma } from "@prisma/client";
import {
  checkpointConversationTool,
  ConversationRequestError,
  type ConversationRequest,
} from "../conversationRequest";
import { AGENT_TOOL_DESCRIPTIONS } from "@/lib/agent/prompt";
import {
  executeDeckWrite,
  getDeckForAgent,
  listDecksForAgent,
  validateDeckWriteInput,
} from "@/lib/agent/deckWrite";
import {
  consumeWriteDiffPreview,
  previewDeckWrite,
  rememberWriteDiffPreview,
} from "../writeDiffPreview.server";
import {
  AgentDeckWriteSchema,
  AgentGetDeckSchema,
  AgentListDecksSchema,
} from "@/models/agent.schema";
import { log } from "@/lib/telemetry";
import { isApprovedApprovalResume } from "../beforeWriteVerify";
import { readAgentWriteOriginalVersions } from "../writeDiffs";
import type { AgentConversationContextV1 } from "../conversationContext";

/**
 * DECK-STUDIO-S3 API-path tools. The write tool mirrors the questions_write
 * approval/CAS architecture: freeze-time preview cache + persisted approval
 * part metadata carry the original-value versions, execution re-verifies them
 * against the live row so a canvas edit during the approval wait can never be
 * silently overwritten. Reads stay plain executors; archive isolation lives
 * inside deckWrite.ts query filters, not in these builders.
 */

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

export function buildListDecksTool(userId: string) {
  return tool({
    description: AGENT_TOOL_DESCRIPTIONS.list_decks,
    inputSchema: AgentListDecksSchema,
    execute: async (raw) => {
      try {
        return await listDecksForAgent(userId, raw ?? {});
      } catch (error) {
        log.error("[agent-chat] list_decks failed", { error: String(error) });
        return {
          status: "unavailable",
          reason: "Listing decks failed. Try again, or open the Decks page.",
        };
      }
    },
  });
}

export function buildGetDeckTool(userId: string) {
  return tool({
    description: AGENT_TOOL_DESCRIPTIONS.get_deck,
    inputSchema: AgentGetDeckSchema,
    execute: async (raw) => {
      try {
        return await getDeckForAgent(userId, raw ?? {});
      } catch (error) {
        log.error("[agent-chat] get_deck failed", { error: String(error) });
        return {
          status: "unavailable",
          reason: "Reading the deck failed. Try again, or open it from the Decks page.",
        };
      }
    },
  });
}

export function buildDeckWriteTool(
  userId: string,
  options?: {
    request?: ConversationRequest;
    messages?: readonly UIMessage[];
    observedEntityState?: () => AgentConversationContextV1["observedEntityState"];
  },
) {
  return tool({
    description: AGENT_TOOL_DESCRIPTIONS.deck_write,
    inputSchema: AgentDeckWriteSchema,
    needsApproval: async (raw, approval) => {
      const toolCallId = typeof approval?.toolCallId === "string" ? approval.toolCallId : "";
      const approvedResume = toolCallId
        ? isApprovedApprovalResume(approval, toolCallId)
        : false;
      const schemaValid = validateDeckWriteInput(raw).ok;
      const preview = await previewDeckWrite({
        userId,
        rawInput: (raw ?? {}) as Record<string, unknown>,
        observedEntityState: options?.observedEntityState?.(),
      });
      // Schema-invalid input must execute immediately so the executor returns
      // its corrective validation error; freezing it into an approval card
      // would waste the user's confirmation on a write that cannot succeed.
      if (!schemaValid && !approvedResume) return false;
      if (toolCallId && !approvedResume) rememberWriteDiffPreview(toolCallId, raw ?? {}, preview);
      return approvedResume || (!preview.noChanges && !preview.inputError);
    },
    execute: async (raw, exec): Promise<Record<string, unknown>> => {
      const prevalidated = validateDeckWriteInput(raw);
      if (!prevalidated.ok) {
        return {
          action: raw && typeof raw === "object" && (raw as { action?: unknown }).action === "update" ? "update" : "create",
          status: "failed",
          saved: false,
          validationError: prevalidated.error,
        };
      }

      const toolCallId = typeof exec?.toolCallId === "string" && exec.toolCallId
        ? exec.toolCallId
        : `deck-write-${Date.now()}`;
      const messageOriginals = frozenOriginalVersionsFromMessages(options?.messages, toolCallId);
      const cachedPreview = consumeWriteDiffPreview(toolCallId, raw ?? {});
      // Approval admission canonicalizes the persisted input, so the exact
      // input-key cache lookup can miss even though this is still the same
      // toolCallId and target. The original freeze preview remains valid CAS
      // evidence (never as the edited execution input); consume it keyed only
      // by toolCallId so terminal execution cannot reuse it later.
      const cachedFreezePreview = cachedPreview ?? consumeWriteDiffPreview(toolCallId);
      const writePreview = cachedPreview ?? await previewDeckWrite({
        userId,
        rawInput: (raw ?? {}) as Record<string, unknown>,
        observedEntityState: options?.observedEntityState?.(),
      });
      // Approval edits may change the proposed value, never the original
      // freeze basis. On an approved resume, only the persisted approval part
      // or the original same-process preview cache is trustworthy; a fresh
      // execution-time re-preview must not become a retroactive freeze basis,
      // or a waiting-period edit would be silently re-approved. Direct
      // low-level execution may still use the immediate preview because there
      // is no approval waiting period.
      const approvedResume = isApprovedApprovalResume(exec, toolCallId);
      const cachedOriginals = cachedFreezePreview?.originalVersions ?? null;
      const expectedOriginals = approvedResume
        ? messageOriginals ?? cachedOriginals ?? null
        : messageOriginals ?? cachedOriginals ?? writePreview.originalVersions ?? null;
      if (writePreview.casConflict) {
        return {
          action: prevalidated.data.action === "update" ? "update" : "create",
          status: "failed",
          saved: false,
          ...writePreview.casConflict,
        };
      }
      const executionInput = writePreview.noChanges ? prevalidated.data : writePreview.input;

      const started = Date.now();
      try {
        const mutate = (tx?: Prisma.TransactionClient) =>
          executeDeckWrite({
            userId,
            rawInput: executionInput,
            ...(tx ? { db: tx } : {}),
            // Create carries no frozen basis and the executor only verifies
            // updates, so the same value is correct for both actions.
            expectedOriginals,
          });
        if (options?.request) {
          return await checkpointConversationTool(
            options.request,
            {
              toolName: "deck_write",
              toolCallId,
              input: executionInput,
            },
            (tx) => mutate(tx),
          );
        }
        return await mutate();
      } catch (error) {
        if (error instanceof ConversationRequestError) throw error;
        log.error("[agent-chat] deck_write failed", {
          tool: "deck_write",
          result: "failed",
          elapsedMs: Date.now() - started,
          error: error instanceof Error ? error.name : "error",
        });
        return {
          action: prevalidated.data.action === "update" ? "update" : "create",
          status: "failed",
          saved: false,
          ...(prevalidated.data.action === "update" ? { deckId: prevalidated.data.deckId } : {}),
          validationError: "Saving the deck failed. Try again, or edit it in the deck editor.",
        };
      }
    },
  });
}
