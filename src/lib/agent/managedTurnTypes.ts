import type { LanguageModel, LanguageModelUsage, streamText, UIMessage, UIMessageStreamWriter } from "ai";
import { AI_BUSINESS_ERROR_CODES } from "@/lib/ai/connections";
import type { ManagedAiProvenanceV1 } from "@/lib/ai/managed-provenance";
import type { AIMediaAttachment } from "@/lib/ai/media";
import type { StreamExecutionDeps } from "@/lib/ai/streaming-execution";
import type { PageContext } from "@/models/agent.model";
import type {
  CareerDialogueContextBudgets,
  CareerDialogueContextInput,
  CareerDialogueContextSize,
} from "./contextBudget";
import type { AgentConversationContextV1 } from "./conversationContext";
import type { ConversationRequest } from "./conversationRequest";
import type { PermissionMode } from "./preferences";
import type { TurnPrefixMetrics } from "./turnMetrics";
import type { UnifiedMessageMetadata } from "./unifiedChatTypes";
import type { TurnExecutionPlan } from "./turnExecutionPlan";

export const AGENT_PROTOCOL_ERROR_CODES = {
  TOOL_NOT_ALLOWED: AI_BUSINESS_ERROR_CODES.AGENT_TOOL_NOT_ALLOWED,
  TOOL_ARGUMENT_INVALID: AI_BUSINESS_ERROR_CODES.AGENT_TOOL_ARGUMENT_INVALID,
  PROTOCOL_FAILED: AI_BUSINESS_ERROR_CODES.AGENT_TOOL_PROTOCOL_FAILED,
  STEP_LIMIT: AI_BUSINESS_ERROR_CODES.AGENT_STEP_LIMIT_REACHED,
} as const;

/**
 * Managed (Hosted) execution context for a conversation-locked turn. The
 * provenance pins the binding the creation flow minted; operationId names
 * the durable business operation (`dialogue:<conversationId>:<requestId>`)
 * so every sub-call — nested tool generation or native execution —
 * carries a derived invocationKey and retries replay instead of
 * double-billing.
 */
export type ManagedTurnContext = {
  provenance: ManagedAiProvenanceV1;
  /** `conversation:<id>` — identical to the creation-time bind key. */
  resourceKey: string;
  /** Turn-level durable operation identity. */
  operationId: string;
};

export type NativeTurnDeps = StreamExecutionDeps & {
  languageModel?: LanguageModel;
  streamTextImpl?: typeof streamText;
};

export type NativeAgentTurnInput = {
  permissionMode?: PermissionMode;
  request?: ConversationRequest;
  userId: string;
  conversationId?: string;
  connectionId: string;
  provider: string;
  backendKind: string;
  /** Managed execution context — present only on Managed-locked turns. */
  managed?: ManagedTurnContext;
  modelName: string;
  systemPrompt: string;
  /** Windowed client messages. */
  messages: UIMessage[];
  pastedText?: string;
  /** Extracted file texts attached to the current send (AWU-FILES). */
  fileTexts?: { name: string; text: string }[];
  /** Wire-only multimodal attachments (image / audio / video) for the current turn. */
  mediaAttachments?: AIMediaAttachment[];
  pageContext?: PageContext;
  conversationContext?: AgentConversationContextV1;
  previousPagePointerKey?: string | null;
  /** Timestamp of the latest assistant message in ms (for TTL cold-start microcompaction). */
  lastAssistantTimestampMs?: number | null;
  nowMs?: number;
  /** Fresh summary text. Missing, stale, and legacy conversations omit it. */
  summary?: CareerDialogueContextInput["summary"];
  writer: UIMessageStreamWriter;
  signal: AbortSignal;
  freshNativeFull?: boolean;
  canonicalJobs?: boolean;
  agentRole?: string | null;
  voca?: boolean;
  notionTools?: readonly string[];
  feishuTools?: readonly string[];
  agentTaskId?: string | null;
  handoffLine?: string;
  taskExtraTools?: readonly string[] | null;
  /** L3 post-compaction SQLite-verified business anchors (only when summary is active). */
  businessAnchorLine?: string;
  /** M2 cross-session long-term memory block (session-frozen prefix). */
  longTermMemoryLine?: string;
  /** Dynamic per-model budgets and proactive auto-compact trigger. */
  budgets?: Partial<CareerDialogueContextBudgets>;
  autoCompactTriggerTokens?: number;
  unified?: boolean;
  forceTodayPlanSuggestOnly?: boolean;
  messageMetadata?: UnifiedMessageMetadata;
  pastConversationsSearchEnabled?: boolean;
  longTermMemoryEnabled?: boolean;
  /** D10 precompiled execution plan for this single step/turn. */
  executionPlan?: Readonly<TurnExecutionPlan>;
  /** Injected for tests; production uses the default clients. */
  deps?: NativeTurnDeps;
};

export type NativeAgentTurnResult = {
  paused: boolean;
  answerChars: number;
  steps: number;
  contextSize?: CareerDialogueContextSize;
  pagePointerKey?: string | null;
  prefixMetrics?: TurnPrefixMetrics;
  usage?: LanguageModelUsage;
};

export type AccountAgentTurnInput = NativeAgentTurnInput;
export type AccountAgentTurnResult = NativeAgentTurnResult;
