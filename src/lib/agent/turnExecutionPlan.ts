import { normalizeAgentRole, type AgentRole } from "./agentRoles";
import { nativeBusinessAllowedTools, nativeBusinessToolCeiling } from "./nativeBusinessMcp.server";
import { isPermissionMode, type PermissionMode } from "./preferences";
import { agentToolApproval, effectiveAgentToolNames, visibleAgentToolNames } from "./toolPermissions";
import { normalizeToolGroupIds, type ToolGroupId } from "./toolGroups";

export type TurnExecutionPath = "APP_ORCHESTRATED" | "NATIVE_CODEX_V1" | string;

export type TurnExecutionPlanInput = {
  executionPath: TurnExecutionPath;
  freshNativeFull?: boolean;
  canonicalJobs?: boolean;
  agentRole?: string | null;
  voca?: boolean;
  permissionMode?: PermissionMode;
  notionTools?: readonly string[];
  feishuTools?: readonly string[];
  taskExtraTools?: readonly string[] | null;
  unified?: boolean;
  forceTodayPlanSuggestOnly?: boolean;
  pastConversationsSearchEnabled?: boolean;
  longTermMemoryEnabled?: boolean;
  unlockedToolGroups?: readonly ToolGroupId[];
};

export type TurnExecutionPlan = Readonly<{
  executionPath: TurnExecutionPath;
  canonicalJobs: boolean;
  freshNativeFull: boolean;
  agentRole: AgentRole | null;
  voca: boolean;
  permissionMode: PermissionMode;
  /** Currently visible core+unlocked surface for this step. */
  allowedToolNames: readonly string[];
  /** Broad role/connection ceiling used only to pre-register schemas that may unlock later in this turn. */
  unlockableToolNames: readonly string[];
  unlockedToolGroups: readonly ToolGroupId[];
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
  const unlockedToolGroups = Object.freeze(normalizeToolGroupIds(input.unlockedToolGroups));
  const voca = input.voca === true;
  const effectiveInput = {
    agentRole,
    voca,
    freshNativeFull,
    notionTools,
    feishuTools,
    taskExtraTools,
    unified,
    pastConversationsSearchEnabled: memoryFlags.pastConversationsSearchEnabled,
    longTermMemoryEnabled: memoryFlags.longTermMemoryEnabled,
    unlockedToolGroups,
  } as const;
  const nativeBusinessSurface =
    input.executionPath === "NATIVE_CODEX_V1" ||
    input.executionPath === "ACCOUNT_BUSINESS_MCP_V1";
  const allowedToolNames = Object.freeze(
    nativeBusinessSurface
      ? nativeBusinessAllowedTools(effectiveInput)
      : visibleAgentToolNames(effectiveInput),
  );
  const unlockableToolNames = Object.freeze(
    nativeBusinessSurface
      ? nativeBusinessToolCeiling(effectiveInput)
      : effectiveAgentToolNames(effectiveInput),
  );
  // Approval classes are static per tool/mode and must cover the whole
  // unlockable ceiling: a group unlocked mid-turn exposes its writes within
  // the same turn, and their gates must already be correct at that moment.
  const approvals: Record<string, "always" | "conditional" | "none"> = {};
  for (const name of unlockableToolNames) {
    approvals[name] = agentToolApproval(name, freshNativeFull, permissionMode);
  }

  return Object.freeze({
    executionPath: input.executionPath,
    canonicalJobs,
    freshNativeFull,
    agentRole,
    voca,
    permissionMode,
    allowedToolNames,
    unlockableToolNames,
    unlockedToolGroups,
    toolApprovalMap: Object.freeze(approvals),
    memoryFlags,
    taskExtraTools,
    notionTools,
    feishuTools,
    unified,
    forceTodayPlanSuggestOnly: input.forceTodayPlanSuggestOnly === true,
  });
}
