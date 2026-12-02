import { tool } from "ai";
import type { PrismaClient } from "@prisma/client";
import { AGENT_TOOL_DESCRIPTIONS } from "@/lib/agent/prompt";
import { listInterviewsForAgent } from "@/lib/agent/interviewRead";
import { AgentListInterviewsSchema } from "@/models/agent.schema";
import { log } from "@/lib/telemetry";
import type { AgentListInterviewsResult } from "@/models/agent.model";

export function buildListInterviewsTool(
  userId: string,
  pageJobId?: string,
  toolOptions?: { db?: PrismaClient },
) {
  return tool({
    description: AGENT_TOOL_DESCRIPTIONS.list_interviews,
    inputSchema: AgentListInterviewsSchema,
    execute: async (raw): Promise<AgentListInterviewsResult> => {
      try {
        const options: { jobId?: string; limit?: number } = {};
        const jobId =
          typeof raw?.jobId === "string" && raw.jobId.trim()
            ? raw.jobId
            : pageJobId;
        if (jobId) options.jobId = jobId;
        if (typeof raw?.limit === "number") options.limit = raw.limit;
        return await listInterviewsForAgent(userId, options, toolOptions?.db);
      } catch (error) {
        log.error("[agent-chat] list_interviews failed", {
          error: String(error),
        });
        return {
          status: "unavailable",
          reason: "Listing interviews failed. Try again, or open the job page.",
        };
      }
    },
  });
}
