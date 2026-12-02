import { tool } from "ai";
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
import { AgentQuestionsWriteSchema } from "@/models/agent.schema";
import { log } from "@/lib/telemetry";
import type { AgentQuestionsWriteResult } from "@/models/agent.model";

/**
 * Pilot's question-bank writer. userId is captured from the authenticated
 * session; the model cannot supply or override it. The approval gate is
 * unconditional in every permission mode — rules/full only change how other
 * tools behave.
 */
export function buildQuestionsWriteTool(
  userId: string,
  options?: { request?: ConversationRequest },
) {
  return tool({
    description: AGENT_TOOL_DESCRIPTIONS.questions_write,
    inputSchema: AgentQuestionsWriteSchema,
    needsApproval: () => true,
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

      const started = Date.now();
      try {
        const mutate = (tx?: Prisma.TransactionClient) =>
          executeQuestionsWrite({
            userId,
            rawInput: prevalidated.data,
            ...(tx ? { db: tx } : {}),
          });
        if (options?.request) {
          return await checkpointConversationTool(
            options.request,
            {
              toolName: "questions_write",
              toolCallId: exec.toolCallId,
              input: prevalidated.data,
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
