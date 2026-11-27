import { tool } from "ai";
import { AGENT_TOOL_DESCRIPTIONS } from "@/lib/agent/prompt";
import { searchPastConversations } from "@/lib/agent/conversationSearch.server";
import { AgentSearchPastConversationsSchema } from "@/models/agent.schema";
import { log } from "@/lib/telemetry";

/**
 * M3 search_past_conversations (contract 3C): read-only, no approval. The
 * current conversation is always excluded — the model searches OTHER past
 * sessions and saved interview debriefs.
 */
export function buildSearchPastConversationsTool(input: {
  userId: string;
  /** The conversation this turn runs in — excluded from hits (3C). */
  conversationId?: string | null;
}) {
  return tool({
    description: AGENT_TOOL_DESCRIPTIONS.search_past_conversations,
    inputSchema: AgentSearchPastConversationsSchema,
    execute: async (args) => {
      try {
        return await searchPastConversations({
          userId: input.userId,
          query: args.query,
          scope: args.scope,
          jobId: args.jobId,
          limit: args.limit,
          excludeConversationId: input.conversationId ?? null,
        });
      } catch (error) {
        log.error("[agent-chat] search_past_conversations failed", { error: String(error) });
        return {
          status: "unavailable",
          reason: "Searching past conversations failed. Try again later.",
        };
      }
    },
  });
}
