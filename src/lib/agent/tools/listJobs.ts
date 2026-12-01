import { tool } from "ai";
import { AGENT_TOOL_DESCRIPTIONS } from "@/lib/agent/prompt";
import {
  listJobsForAgent,
  type AgentListJobsOptions,
} from "@/lib/agent/canonicalJobRead";
import { AgentListJobsSchema } from "@/models/agent.schema";
import { log } from "@/lib/telemetry";
import type { AgentListJobsResult } from "@/models/agent.model";

export function buildListJobsTool(userId: string) {
  return tool({
    description: AGENT_TOOL_DESCRIPTIONS.list_jobs,
    inputSchema: AgentListJobsSchema,
    execute: async (raw): Promise<AgentListJobsResult> => {
      try {
        const options: AgentListJobsOptions = {};
        if (typeof raw?.query === "string" && raw.query.trim()) {
          options.query = raw.query;
        }
        if (typeof raw?.status === "string" && raw.status.trim()) {
          options.status = raw.status;
        }
        if (typeof raw?.limit === "number") {
          options.limit = raw.limit;
        }
        if (typeof raw?.offset === "number") {
          options.offset = raw.offset;
        }
        return Object.keys(options).length > 0
          ? await listJobsForAgent(userId, options)
          : await listJobsForAgent(userId);
      } catch (error) {
        log.error("[agent-chat] list_jobs failed", { error: String(error) });
        return {
          status: "unavailable",
          reason: "Listing jobs failed. Try again, or open My Jobs.",
        };
      }
    },
  });
}
