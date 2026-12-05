import { normalizeAgentRole, type AgentRole } from "./agentRoles";
import { nativeBusinessAllowedTools } from "./nativeBusinessMcp.server";
import { isPermissionMode, type PermissionMode } from "./preferences";
import { agentToolApproval, effectiveAgentToolNames } from "./toolPermissions";

export type TurnExecutionPath = "APP_ORCHESTRATED" | "NATIVE_CODEX_V1" | string;

export type TurnExecutionPlanInput = {
  executionPath: TurnExecutionPath;
  freshNativeFull?: boolean;
  canonicalJobs?: boolean;
  agentRole?: string | null;
  permissionMode?: PermissionMode;
  notionTools?: readonly string[];
  feishuTools?: readonly string[];
  taskExtraTools?: readonly string[] | null;
  unified?: boolean;
  forceTodayPlanSuggestOnly?: boolean;
  pastConversationsSearchEnabled?: boolean;
  longTermMemoryEnabled?: boolean;
};

export type TurnExecutionPlan = Readonly<{
  executionPath: TurnExecutionPath;
  canonicalJobs: boolean;
  freshNativeFull: boolean;
  agentRole: AgentRole | null;
  permissionMode: PermissionMode;
  allowedToolNames: readonly string[];
  toolApprovalMap: Readonly<Record<string, "always" | "conditional" | "none">>;
  memoryFlags: Readonly<{
    pastConversationsSearchEnabled: boolean;
    longTermMemoryEnabled: boolean;
  }>;
  taskExtraTools: readonly string[] | null;
  notionTools: readonly string[];
  feishuTools: readonly string[];
  unified: boolean;
  forceTodayPlanSuggestOnly: boolean;
}>;

/**
 * D10 / §8.4.8: single deterministic pre-compilation of one step's execution
 * surface. This function is deliberately pure — no database, clock, network,
 * randomness or mutable module state — so the API tool registry and the
 * native MCP ticket cannot drift into separately reasoned booleans.
 */
export function resolveTurnExecutionPlan(
  input: TurnExecutionPlanInput,
): Readonly<TurnExecutionPlan> {
  const freshNativeFull = input.freshNativeFull === true;
  const canonicalJobs = input.canonicalJobs === true || freshNativeFull;
  const agentRole = normalizeAgentRole(input.agentRole);
  const permissionMode = isPermissionMode(input.permissionMode)
    ? input.permissionMode
    : "ask";
  const notionTools = Object.freeze([...(input.notionTools ?? [])]);
  const feishuTools = Object.freeze([...(input.feishuTools ?? [])]);
  const taskExtraTools = input.taskExtraTools
    ? Object.freeze([...input.taskExtraTools])
    : null;
  const unified = input.unified === true;
  const memoryFlags = Object.freeze({
    pastConversationsSearchEnabled: input.pastConversationsSearchEnabled !== false,
    longTermMemoryEnabled: input.longTermMemoryEnabled !== false,
  });
  const effectiveInput = {
    agentRole,
    freshNativeFull,
    notionTools,
    feishuTools,
    taskExtraTools,
    unified,
    pastConversationsSearchEnabled: memoryFlags.pastConversationsSearchEnabled,
    longTermMemoryEnabled: memoryFlags.longTermMemoryEnabled,
  } as const;
  const allowedToolNames = Object.freeze(
    input.executionPath === "NATIVE_CODEX_V1"
      ? nativeBusinessAllowedTools(effectiveInput)
      : effectiveAgentToolNames(effectiveInput),
  );
  const approvals: Record<string, "always" | "conditional" | "none"> = {};
  for (const name of allowedToolNames) {
    approvals[name] = agentToolApproval(name, freshNativeFull, permissionMode);
  }

  return Object.freeze({
    executionPath: input.executionPath,
    canonicalJobs,
    freshNativeFull,
    agentRole,
    permissionMode,
    allowedToolNames,
    toolApprovalMap: Object.freeze(approvals),
    memoryFlags,
    taskExtraTools,
    notionTools,
    feishuTools,
    unified,
    forceTodayPlanSuggestOnly: input.forceTodayPlanSuggestOnly === true,
  });
}
