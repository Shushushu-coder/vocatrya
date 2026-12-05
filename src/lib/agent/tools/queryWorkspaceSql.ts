import { tool } from "ai";
import type { PrismaClient } from "@prisma/client";
import { AGENT_TOOL_DESCRIPTIONS } from "@/lib/agent/prompt";
import {
  executeWorkspaceSqlQuery,
  type WorkspaceSqlResult,
} from "@/lib/agent/workspaceSql.server";
import { AgentQueryWorkspaceSqlSchema } from "@/models/agent.schema";
import { log } from "@/lib/telemetry";

export function buildQueryWorkspaceSqlTool(
  userId: string,
  deps: {
    db?: PrismaClient;
    databasePath?: string;
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
  } = {},
) {
  return tool({
    description: AGENT_TOOL_DESCRIPTIONS.query_workspace_sql,
    inputSchema: AgentQueryWorkspaceSqlSchema,
    execute: async (raw): Promise<WorkspaceSqlResult> => {
      try {
        return await executeWorkspaceSqlQuery({
          userId,
          sql: raw.sql,
          ...deps,
        });
      } catch (error) {
        // The engine is expected to return structured failures. This final
        // boundary prevents an unexpected runtime failure from becoming an
        // uncontrolled tool exception in either execution path.
        log.error("[agent-chat] query_workspace_sql failed", { error: String(error) });
        return {
          status: "unavailable",
          reason: "Workspace SQL search failed closed. No data was returned; try a narrower read tool or retry the query.",
        };
      }
    },
  });
}
