import type { UIMessage } from "ai";
import { isAgentRole, type AgentRole } from "./agentRoles";

export const AGENT_UNIFIED_STATUS_PART_TYPE = "data-unified-status" as const;

export type UnifiedStepStatus =
  | "PENDING"
  | "RUNNING"
  | "COMPLETED"
  | "FAILED"
  | "CANCELLED"
  | "SKIPPED"
  | "BLOCKED_APPROVAL";

export type UnifiedMessageMetadata = {
  /** Historical three-role attribution. New global-assistant messages omit it. */
  agentRole?: AgentRole;
  /** VOCA-S3 global-assistant attribution marker. */
  assistantIdentity?: "voca";
  turnId?: string;
  stepIndex?: number;
  stepCount?: number;
  model?: string | null;
  connectionId?: string | null;
  executionPath?: string;
  configSource?: string;
  stepStatus?: UnifiedStepStatus;
  errorCode?: string | null;
  skippedNextRole?: AgentRole | null;
  skippedNextObjective?: string | null;
  reanswerOfMessageId?: string | null;
  /** User-stopped partial generation marker persisted with the response. */
  stopped?: boolean;
  stoppedAt?: string;
};

export function markStoppedAssistantMessages(
  incoming: UIMessage[],
  baseline: UIMessage[],
  options?: { stoppedAt?: string; responseMessageIds?: readonly string[] },
): UIMessage[] {
  const stoppedAt = options?.stoppedAt ?? new Date().toISOString();
  const baselineIds = new Set(baseline.map((message) => message.id));
  // Approval continuations and regenerations reuse the trailing assistant id,
  // so a pure baseline diff would never mark them. The turn's response ids
  // identify the interrupted message regardless of whether it is new.
  const responseIds = new Set(options?.responseMessageIds ?? []);
  let index = -1;
  for (let i = incoming.length - 1; i >= 0; i -= 1) {
    const message = incoming[i];
    if (message?.role !== "assistant") continue;
    if (responseIds.has(message.id) || !baselineIds.has(message.id)) {
      index = i;
      break;
    }
  }
  if (index < 0) return incoming;
  return incoming.map((message, i) =>
    i === index
      ? {
          ...message,
          metadata: {
            ...(readMessageMetadata(message) ?? {}),
            stopped: true,
            stoppedAt,
          },
        }
      : message,
  );
}

export type AgentUnifiedStatusData = {
  phase:
    | "routing"
    | "step_running"
    | "step_handoff"
    | "step_blocked"
    | "step_failed"
    | "done";
  turnId?: string;
  stepIndex?: number;
  stepCount?: number;
  role?: AgentRole;
  nextRole?: AgentRole;
  message?: string;
  errorCode?: string;
};

export type StepHandoffPayload = {
  step1Role: AgentRole;
  step1Objective: string;
  step2Objective: string;
  verifiedEntities: {
    jobIds: string[];
    matchAnalysisIds: string[];
    resumeVersionIds: string[];
    outcomes: Array<{ tool: string; status: string }>;
  };
};

export function readMessageMetadata(
  message: { metadata?: unknown } | null | undefined,
): UnifiedMessageMetadata | null {
  const raw = message?.metadata;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  return raw as UnifiedMessageMetadata;
}

export function readMessageAgentRole(
  message: { metadata?: unknown } | null | undefined,
  fallback?: AgentRole | null,
): AgentRole | null {
  const meta = readMessageMetadata(message);
  if (meta && isAgentRole(meta.agentRole)) return meta.agentRole;
  return fallback && isAgentRole(fallback) ? fallback : null;
}

export function roleAttributionTag(role: AgentRole | null | undefined): string {
  switch (role) {
    case "pilot":
      return "[执行助手 Pilot]";
    case "insight":
      return "[职业顾问 Insight]";
    case "reflect":
      return "[复盘教练 Reflect]";
    default:
      return "";
  }
}
