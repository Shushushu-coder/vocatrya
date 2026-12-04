import "server-only";

import { tool } from "ai";
import prisma from "@/lib/db";
import { AgentUserMemorySchema, type AgentUserMemoryInput } from "@/models/agent.schema";
import {
  admittedApprovalToolCallIds,
  checkpointConversationTool,
  type ConversationRequest,
} from "../conversationRequest";
import { validateUserMemoryEntry } from "../longTermMemory";
import { optimisticUndoMetaOf } from "../optimisticUndo";
import {
  UserMemoryValidationError,
  writeUserMemoryFromAgent,
  writeUserMemoryFromAgentInTx,
} from "../longTermMemory.server";
import { AGENT_TOOL_DESCRIPTIONS } from "../prompt";
import type { PermissionMode } from "../preferences";

function validSlot(raw: unknown) {
  const input = (raw ?? {}) as Partial<AgentUserMemoryInput>;
  const valid = validateUserMemoryEntry({
    category: input.category,
    key: input.key,
    content: "memory",
  });
  return valid.ok ? valid : null;
}

/**
 * §4.5 hot-path explicit memory tool. It is deliberately small: one aggregate
 * write verb, deterministic validation/red lines in the service layer, and a
 * result receipt carrying enough pre-write state for one-click undo.
 */
export function buildUserMemoryTool(ctx: {
  userId: string;
  permissionMode?: PermissionMode;
  request?: ConversationRequest;
}) {
  return tool({
    description: AGENT_TOOL_DESCRIPTIONS.user_memory,
    inputSchema: AgentUserMemorySchema,
    needsApproval: async (raw) => {
      const input = (raw ?? {}) as Partial<AgentUserMemoryInput>;
      // Deletes and malformed/manual-lock writes always use the visible
      // confirmation path. In rules mode only an upsert into a non-manual or
      // empty slot is reversible enough to write optimistically.
      if (input.action !== "upsert" || ctx.permissionMode !== "rules") return true;
      const slot = validSlot(raw);
      if (!slot) return true;
      const existing = await prisma.userMemoryEntry.findUnique({
        where: {
          userId_category_key: {
            userId: ctx.userId,
            category: slot.category,
            key: slot.key,
          },
        },
        select: { source: true },
      });
      return existing?.source === "USER_MANUAL";
    },
    execute: async (raw, { toolCallId }) => {
      const input = (raw ?? {}) as AgentUserMemoryInput;
      const allowManualOverwrite =
        ctx.request?.operation === "approval" &&
        admittedApprovalToolCallIds(ctx.request).includes(toolCallId);
      try {
        if (ctx.request) {
          return await checkpointConversationTool(
            ctx.request,
            { toolName: "user_memory", toolCallId, input: raw },
            async (tx) =>
              writeUserMemoryFromAgentInTx(tx, {
                userId: ctx.userId,
                action: input.action,
                category: input.category,
                key: input.key,
                content: input.content,
                sourceConversationId: ctx.request?.conversationId ?? null,
                allowManualOverwrite,
              }),
          );
        }
        const output = await writeUserMemoryFromAgent({
          userId: ctx.userId,
          action: input.action,
          category: input.category,
          key: input.key,
          content: input.content,
        });
        const undo = optimisticUndoMetaOf("user_memory", raw, output);
        return undo
          ? { ...(output as Record<string, unknown>), undo }
          : output;
      } catch (error) {
        if (error instanceof UserMemoryValidationError) {
          return {
            status: "invalid",
            action: input.action,
            saved: false,
            deleted: false,
            created: false,
            issue: error.issue,
          };
        }
        throw error;
      }
    },
  });
}
