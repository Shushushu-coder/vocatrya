import { tool } from "ai";
import { AGENT_TOOL_DESCRIPTIONS } from "@/lib/agent/prompt";
import {
  listQuestionsForAgent,
  type AgentListQuestionsOptions,
} from "@/lib/agent/questionRead";
import { AgentListQuestionsSchema } from "@/models/agent.schema";
import { log } from "@/lib/telemetry";
import type { AgentListQuestionsResult } from "@/models/agent.model";

export function buildListQuestionsTool(userId: string) {
  return tool({
    description: AGENT_TOOL_DESCRIPTIONS.list_questions,
    inputSchema: AgentListQuestionsSchema,
    execute: async (raw): Promise<AgentListQuestionsResult> => {
      try {
        const options: AgentListQuestionsOptions = {};
        if (typeof raw?.query === "string" && raw.query.trim()) {
          options.query = raw.query;
        }
        if (typeof raw?.tag === "string" && raw.tag.trim()) {
          options.tag = raw.tag;
        }
        if (typeof raw?.folder === "string" && raw.folder.trim()) {
          options.folder = raw.folder;
        }
        if (Array.isArray(raw?.questionIds) && raw.questionIds.length > 0) {
          options.questionIds = raw.questionIds;
        }
        if (typeof raw?.includeAnswers === "boolean") {
          options.includeAnswers = raw.includeAnswers;
        }
        if (typeof raw?.limit === "number") {
          options.limit = raw.limit;
        }
        if (typeof raw?.offset === "number") {
          options.offset = raw.offset;
        }
        return Object.keys(options).length > 0
          ? await listQuestionsForAgent(userId, options)
          : await listQuestionsForAgent(userId);
      } catch (error) {
        log.error("[agent-chat] list_questions failed", { error: String(error) });
        return {
          status: "unavailable",
          reason: "Listing questions failed. Try again, or open the Questions page.",
        };
      }
    },
  });
}
