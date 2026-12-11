/** Public wire contract. Contains no deployment configuration or credentials. */
export const MANAGED_ADAPTER_REVISION = "managed-gateway-v1";
export const MANAGED_REASONING_HEADER = "x-vocatrya-reasoning";
export const MANAGED_MAX_MESSAGE_TEXT_CHARS = 256 * 1024;
export const MANAGED_ERROR_CODES = [
  "MANAGED_AI_DISABLED", "MANAGED_AUTH_REQUIRED", "MANAGED_BINDING_UNAVAILABLE",
  "MANAGED_RUNTIME_UNAVAILABLE", "MODEL_DISABLED", "CAPABILITY_UNSUPPORTED", "TOOLS_NOT_SUPPORTED",
  "GATEWAY_AUTH", "GATEWAY_RATE_LIMIT", "GATEWAY_TIMEOUT", "GATEWAY_NETWORK", "GATEWAY_RESPONSE",
  "NOT_ENTITLED", "QUOTA_EXCEEDED", "MODEL_NOT_ALLOWED",
  "INVOCATION_ID_REQUIRED", "INVOCATION_CONFLICT", "INVOCATION_STATUS_UNKNOWN",
  "INVOCATION_REPLAYED", "INVOCATION_IN_PROGRESS",
] as const;
export type ManagedErrorCode = typeof MANAGED_ERROR_CODES[number];
export class ManagedError extends Error {
  constructor(public readonly code: ManagedErrorCode, public readonly receipt?: ManagedInvocationReceipt) { super(code); this.name = "ManagedError"; }
}
/** Receipts contain no model output. Callers retain identity and must not retry a new key. */
export interface ManagedInvocationReceipt {
  executionState: "REPLAYED" | "IN_PROGRESS" | "UNKNOWN";
  invocationKey: string;
  status: "RESERVED" | "RUNNING" | "SUCCEEDED" | "FAILED" | "UNKNOWN";
  settlement: "RESERVED" | "COMMITTED" | "RELEASED";
}
export interface ManagedCapabilities {
  text: boolean; streaming: boolean; structuredOutput: boolean; tools: boolean;
}
export interface ManagedModelDTO {
  modelKey: string; displayName: string; enabled: boolean; available: boolean;
  capabilities: ManagedCapabilities;
}
export interface ManagedProvenance {
  schemaVersion: 1; managedBindingId: string; requestedModelKey: string;
  upstreamModelId: string; mappingRevision: string; adapterContractRevision: string;
}
export interface ManagedMediaAttachment {
  type: "image" | "audio" | "video";
  mediaType: string;
  dataUrl: string;
  name?: string;
}

/** OpenAI-compatible structured chat wire shapes. The hosted gateway passes
 * these through verbatim after validation; it never inspects prompts/tools. */
export type ManagedUserMessageContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string; detail?: string } }
  | { type: "input_audio"; input_audio: { data: string; format: string } }
  | { type: "video_url"; video_url: { url: string } }
  | { type: "file"; file: { filename?: string; file_data: string } };

export interface ManagedToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export type ManagedChatMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string | ManagedUserMessageContentPart[] }
  | {
      role: "assistant";
      content: string | null;
      tool_calls?: ManagedToolCall[];
      /** Reasoning summaries preserved across append-only model history when the upstream family accepts them. */
      reasoning_content?: string;
    }
  | { role: "tool"; tool_call_id: string; content: string };

export interface ManagedToolDefinition {
  type: "function";
  function: {
    name: string;
    description?: string;
    parameters: Record<string, unknown>;
    strict?: boolean;
  };
}

export type ManagedToolChoice =
  | "auto"
  | "none"
  | "required"
  | { type: "function"; function: { name: string } };

export interface ManagedInvocation {
  bindingId: string; modelKey: string;
  /** Legacy TEXT_ONLY lane: exactly one of `prompt` or `messages` is present. */
  prompt?: string;
  /** Native structured chat lane, including assistant tool_calls and role=tool results. */
  messages?: ManagedChatMessage[];
  tools?: ManagedToolDefinition[];
  toolChoice?: ManagedToolChoice;
  /** Hosted gateway flag set from the client's response capability header. */
  returnReasoning?: true;
  /** Optional multimodal attachments (image / audio / video), legacy prompt lane only. */
  attachments?: ManagedMediaAttachment[];
  /** Durable business operation identity — Hosted validates it, never trusts client cost data. */
  operationId: string;
  /** One concrete model attempt within `operationId`; stable across transport retries. */
  invocationKey: string;
  /** 0 = primary, 1 = first repair, and so on. */
  attemptIndex: number;
  structuredOutput?: { schema: Record<string, unknown>; schemaName: string };
}
export interface ManagedTextResult {
  executionState?: "EXECUTED";
  text: string; model: string; provenance: ManagedProvenance;
  structuredStrategy: "PROMPT_AND_VALIDATE" | null; stopReason: string | null;
  inputTokens?: number; outputTokens?: number;
  toolCalls?: ManagedToolCall[];
  reasoning?: string;
}
export type ManagedStreamEvent =
  | { type: "text-delta"; delta: string }
  | { type: "reasoning-delta"; delta: string }
  | { type: "tool-input-start"; toolCallId: string; toolName: string }
  | { type: "tool-input-delta"; toolCallId: string; delta: string }
  | { type: "tool-input-end"; toolCallId: string }
  | { type: "tool-call"; toolCallId: string; toolName: string; input: string }
  | { type: "completed"; model: string; provenance: ManagedProvenance; executionState?: "EXECUTED"; stopReason?: string; inputTokens?: number; outputTokens?: number }
  | { type: "error"; code: ManagedErrorCode };
