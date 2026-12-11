import { ConversationRequestError } from "./conversationRequest";
import {
  InvalidToolApprovalError,
  InvalidToolInputError,
  NoSuchToolError,
  ToolCallNotFoundForApprovalError,
} from "ai";
import { AIUnavailableError } from "@/lib/ai/tools/errors";
import { AIBusinessError } from "@/lib/ai/connections";
import { log } from "@/lib/telemetry";
import { STREAM_ERROR_PREFIX } from "./streamError";

export { parseAgentStreamError } from "./streamError";

type ErrorContext = {
  provider?: string;
  model?: string;
  connectionDisplayName?: string;
  conversationId?: string | null;
  requestId?: string | null;
  turnKey?: string | null;
  executionPath?: string | null;
  aborted?: boolean;
};

export const AGENT_ERROR_CATEGORY = {
  TRANSIENT_UPSTREAM: "TRANSIENT_UPSTREAM",
  AUTH_QUOTA_CONFIG: "AUTH_QUOTA_CONFIG",
  USER_ABORTED: "USER_ABORTED",
} as const;
export type AgentErrorCategory =
  (typeof AGENT_ERROR_CATEGORY)[keyof typeof AGENT_ERROR_CATEGORY];

const TRANSIENT_BUSINESS_CODES = new Set([
  "GATEWAY_NETWORK",
  "GATEWAY_RESPONSE",
  "GATEWAY_TIMEOUT",
  "AI_EXECUTION_TIMEOUT",
  "BACKEND_UNAVAILABLE",
]);

/**
 * D10 three-way error taxonomy. Unknown failures intentionally fall into the
 * non-retryable AUTH_QUOTA_CONFIG bucket: fail-closed honesty is safer than
 * treating an unrecognized upstream shape as replayable.
 */
export function classifyAgentError(error: unknown): AgentErrorCategory {
  const name = nameOf(error);
  const message = messageOf(error);
  if (
    name === "AbortError" ||
    (/aborted|abort signal/i.test(message) && name !== "TimeoutError")
  ) {
    return AGENT_ERROR_CATEGORY.USER_ABORTED;
  }
  if (error instanceof AIBusinessError && TRANSIENT_BUSINESS_CODES.has(error.code)) {
    return AGENT_ERROR_CATEGORY.TRANSIENT_UPSTREAM;
  }
  if (
    name === "TimeoutError" ||
    /fetch failed|ECONNREFUSED|ENOTFOUND|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up|\b50[234]\b|bad gateway|service unavailable|gateway timeout/i.test(message)
  ) {
    return AGENT_ERROR_CATEGORY.TRANSIENT_UPSTREAM;
  }
  return AGENT_ERROR_CATEGORY.AUTH_QUOTA_CONFIG;
}

function boundedCorrelationId(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= 256
    ? value
    : undefined;
}

/** D10 correlation identity: the user message id when present, requestId as fallback. */
export function turnKeyForConversationRequest(request: {
  requestId: string;
  messages?: Array<{ role?: string; id?: string }>;
}): string {
  const messages = request.messages ?? [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === "user" && typeof messages[i]?.id === "string") {
      return messages[i]!.id!;
    }
  }
  return request.requestId;
}

/** Small structured-log projection. IDs only — never prompts, cookies, tokens or credentials. */
export function agentTurnCorrelationFields(input: {
  conversationId?: string | null;
  requestId?: string | null;
  turnKey?: string | null;
  executionPath?: string | null;
  error?: unknown;
  aborted?: boolean;
}): Record<string, string> {
  const fields: Record<string, string> = {};
  const conversationId = boundedCorrelationId(input.conversationId);
  const requestId = boundedCorrelationId(input.requestId);
  const turnKey = boundedCorrelationId(input.turnKey);
  const executionPath = boundedCorrelationId(input.executionPath);
  if (conversationId) fields.conversationId = conversationId;
  if (requestId) fields.requestId = requestId;
  if (turnKey) fields.turnKey = turnKey;
  if (executionPath) fields.executionPath = executionPath;
  if (input.aborted === true) {
    fields.errorCategory = AGENT_ERROR_CATEGORY.USER_ABORTED;
  } else if (input.error !== undefined) {
    fields.errorCategory = classifyAgentError(input.error);
  }
  return fields;
}

// The single fixed fallback. Never interpolate error.message into what the
// client sees — provider SDKs leak request context into their messages.
const GENERIC = "Something went wrong on that turn. Try asking again.";

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error ?? "");
}

function nameOf(error: unknown): string {
  return error instanceof Error ? error.name : "";
}

export function isToolsUnsupportedError(error: unknown): boolean {
  const message = messageOf(error);
  return /does not support tools|tool (use|calling) (is )?not supported|no tools support|no endpoints found that support tool use|function calling (is )?not supported|tools are not supported/i.test(
    message,
  );
}

function connectionDisplayNameOf(error: unknown, context: ErrorContext): string | null {
  if (typeof context.connectionDisplayName === "string" && context.connectionDisplayName.trim()) {
    return context.connectionDisplayName.trim().slice(0, 160);
  }
  if (error instanceof AIBusinessError && error.details && typeof error.details === "object" && !Array.isArray(error.details)) {
    const value = (error.details as Record<string, unknown>).connectionDisplayName;
    if (typeof value === "string" && value.trim()) return value.trim().slice(0, 160);
  }
  return null;
}

function namedConnectionCopy(error: unknown, context: ErrorContext, fallback: string): {
  connectionCopy: string;
  connectionSuffix: string;
} {
  const displayName = connectionDisplayNameOf(error, context);
  if (!displayName) return { connectionCopy: fallback, connectionSuffix: "" };
  return {
    connectionCopy: `AI connection "${displayName}"`,
    connectionSuffix: ` on AI connection "${displayName}"`,
  };
}

/**
 * One mapping shared by the route's pre-stream catch and by
 * toUIMessageStreamResponse's onError, so the same failure reads the same on
 * either side of the 200-response boundary.
 */
export function mapAgentError(
  error: unknown,
  context: ErrorContext = {},
): string {
  if (error instanceof ConversationRequestError && error.code === "CONVERSATION_ARCHIVED_CONTENT") {
    return "This conversation references archived content and is unavailable to AI. Restore the referenced record or start a new conversation.";
  }
  if (error instanceof ConversationRequestError) return error.code === "CONVERSATION_PERSISTENCE_FAILED" ? "The conversation could not be saved. Reload before continuing." : "This conversation has changed. Reload and try your action again.";
  const provider = context.provider ?? "the AI provider";
  const model = context.model;
  const message = messageOf(error);
  const name = nameOf(error);

  // Always log the real error; only the mapped string crosses the wire.
  log.error("[agent-chat] error", {
    error: String(error),
    stack: error instanceof Error ? error.stack : undefined,
    ...agentTurnCorrelationFields({
      conversationId: context.conversationId,
      requestId: context.requestId,
      turnKey: context.turnKey,
      executionPath: context.executionPath,
      error,
      aborted: context.aborted,
    }),
  });

  if (error instanceof AIUnavailableError) return error.message;

  // Managed account-runtime failures — stable codes only, never the raw
  // message (runtime stderr and model output must not reach the client).
  if (error instanceof AIBusinessError) {
    const named = namedConnectionCopy(error, context, "This AI connection");
    switch (error.code) {
      case "AI_NOT_CONFIGURED":
        return "No AI connection is assigned for Career Dialogue. Pick one in Settings → AI Connections.";
      case "ASSIGNED_CONNECTION_UNAVAILABLE":
        return "The AI connection this conversation is bound to is no longer available. Clear the conversation to pick another, or fix the assignment in Settings.";
      case "REAUTH_REQUIRED":
        return "The AI connection this conversation uses needs you to sign in again. Open Settings → AI Connections.";
      case "CONNECTION_DISCONNECTED":
        return "The AI connection this conversation uses is disconnected. Reconnect it in Settings → AI Connections.";
      case "CONNECTION_ERROR":
        return "The AI connection this conversation uses is in an error state. Check it in Settings → AI Connections.";
      case "BYOK_CREDENTIAL_UNAVAILABLE":
        return "The API key bound to this conversation's AI connection cannot be read. Re-enter it in Settings → Custom API Key (BYOK).";
      case "RUNTIME_NOT_AVAILABLE":
      case "RUNTIME_NOT_INSTALLED":
      case "RUNTIME_BROKEN":
        return "The managed AI runtime is not available right now. Check the connection in Settings → AI Connections.";
      case "MODEL_UNAVAILABLE":
        return "The AI assignment for this conversation has no usable model. Fix it in Settings → AI Connections.";
      case "STREAMING_NOT_SUPPORTED":
        return "The assigned AI runtime cannot stream responses, so it cannot run Career Dialogue.";
      case "STREAMING_NOT_VERIFIED":
        return "The assigned AI runtime's streaming has not been verified for the installed version. Verify or update it in Settings → AI Connections.";
      case "STRUCTURED_OUTPUT_NOT_VERIFIED":
      case "STRUCTURED_OUTPUT_UNSUPPORTED":
        return "The assigned AI runtime is not verified for the structured decisions Career Dialogue needs.";
      case "MANAGED_AUTH_REQUIRED":
        return "Managed AI requires a Hosted sign-in. Open Settings → AI Connections.";
      case "MANAGED_BINDING_UNAVAILABLE":
      case "MANAGED_PROVENANCE_INVALID":
        return "This conversation's Managed AI binding is no longer valid. Start a new conversation or fix the assignment in Settings.";
      case "MANAGED_AI_DISABLED":
      case "MANAGED_RUNTIME_UNAVAILABLE":
      case "GATEWAY_NETWORK":
      case "GATEWAY_RESPONSE":
        return "Managed AI is unavailable right now. Try again in a moment.";
      case "GATEWAY_AUTH":
        return "Managed AI authorization failed. Sign in again in Settings → AI Connections.";
      case "GATEWAY_RATE_LIMIT":
      case "GATEWAY_TIMEOUT":
        return "Managed AI is busy or timed out. Ask again to retry.";
      case "NOT_ENTITLED":
        return "This Managed AI model is not included in the current plan. Pick another model in Settings.";
      case "QUOTA_EXCEEDED":
        return "The Managed AI quota is exhausted. Try again after it resets or pick another model.";
      case "MODEL_NOT_ALLOWED":
      case "MODEL_DISABLED":
        return "This Managed AI model is not enabled for this account. Pick another model in Settings.";
      case "CAPABILITY_UNSUPPORTED":
        return "This Managed AI model lacks a capability Career Dialogue needs. Pick another model in Settings.";
      case "TOOLS_NOT_SUPPORTED":
        return `${connectionDisplayNameOf(error, context) ? named.connectionCopy : "This model"} does not support tool calling. Switch this connection to a tool-capable model in Settings → AI Connections.`;
      case "TOOL_BRIDGE_UNAVAILABLE":
        return `The controlled business tool bridge failed${named.connectionSuffix} during this turn. Reconnect the CLI connection or try again; the conversation was not downgraded to text-only mode.`;
      case "RUNTIME_UPDATE_REQUIRED":
        return `${named.connectionCopy} needs a newer CLI version before Vocatrya business tools can run safely. Update the CLI, then verify the connection in Settings → AI Connections.`;
      case "PERMISSION_BOUNDARY_NOT_READY":
        return `${named.connectionCopy} is not ready for the controlled business-tool boundary. Verify the CLI installation and connection isolation in Settings → AI Connections.`;
      case "INVOCATION_ID_REQUIRED":
      case "INVOCATION_CONFLICT":
      case "INVOCATION_STATUS_UNKNOWN":
      case "INVOCATION_IN_PROGRESS":
        return "That request is still being settled by Managed AI. Wait a moment, then retry.";
      case "INVOCATION_REPLAYED":
        return "That request was already completed by Managed AI. Reload the conversation to see it.";
      case "NATIVE_CONTEXT_LOST":
        return "Native context was not restored. No message was resent. Explicitly restart native context to continue.";
      case "NATIVE_SESSION_UNAVAILABLE": {
        const reason =
          error.details && typeof error.details === "object" && !Array.isArray(error.details)
            ? (error.details as Record<string, unknown>).reason
            : undefined;
        if (reason === "APP_ORCHESTRATED_UNSUPPORTED") {
          return "This Codex conversation is bound to the removed legacy text-only path. Start a new unified conversation with the Codex connection; no silent fallback was used.";
        }
        return `${named.connectionCopy === "This AI connection" ? "This connection, model or runtime version" : named.connectionCopy} is not ready for native sessions. Check the CLI version and selected model in Settings → AI Connections, or start a new unified conversation.`;
      }
      case "NATIVE_TEXT_ONLY":
        return "Native sessions currently accept plain text, without page context, files, regeneration or tools.";
      case "AI_EXECUTION_TIMEOUT":
        return "That response took too long. Ask again to retry.";
      case "AI_REQUEST_TOO_LARGE":
        return "That request was too large for the AI runtime. Shorten the pasted content and try again.";
      case "AGENT_TOOL_NOT_ALLOWED":
      case "AGENT_TOOL_ARGUMENT_INVALID":
      case "AGENT_TOOL_PROTOCOL_FAILED":
        return "The assistant produced something it could not act on. Try rephrasing, or Clear the conversation and ask again.";
      case "AGENT_STEP_LIMIT_REACHED":
        return "The assistant stopped after reaching its step limit for this turn.";
      default:
        return GENERIC;
    }
  }

  if (
    name === "AbortError" ||
    name === "TimeoutError" ||
    /aborted|abort signal/i.test(message)
  ) {
    return "That response was stopped or took too long. Ask again to retry.";
  }

  if (
    InvalidToolApprovalError.isInstance?.(error) ||
    ToolCallNotFoundForApprovalError.isInstance?.(error) ||
    /ToolCallNotFoundForApproval|InvalidToolApproval/i.test(name)
  ) {
    return "That proposal has expired — the server no longer recognizes it. Use Clear and ask again.";
  }

  if (/fetch failed|ECONNREFUSED|ENOTFOUND|ECONNRESET/i.test(message)) {
    return `Cannot reach ${provider}. Make sure the service is running, or switch provider in Settings.`;
  }

  if (isToolsUnsupportedError(error)) {
    return `${provider}${model ? ` / ${model}` : ""} does not support native tool calling. Switch to a tool-capable model (such as DeepSeek, Claude, GPT, or Gemini) in Settings.`;
  }

  if (NoSuchToolError.isInstance?.(error) || /NoSuchTool/i.test(name)) {
    return "The model asked for a tool that does not exist here. It only has one: adding a job.";
  }

  if (
    InvalidToolInputError.isInstance?.(error) ||
    /InvalidToolInput/i.test(name)
  ) {
    return "The model sent arguments that did not fit the tool. Try rephrasing your request.";
  }

  if (/maximum number of steps|step limit|stopWhen/i.test(message)) {
    return "The assistant stopped after reaching its step limit for this turn.";
  }

  return GENERIC;
}

/**
 * Stable wire code. Reuses AIBusinessError codes. Request-level codes
 * (NOT_AUTHENTICATED, RATE_LIMITED, INVALID_REQUEST, GENERIC) are not a
 * second runtime taxonomy — they only label failures that are not
 * AIBusinessError.
 */
export function agentErrorCode(error: unknown): string {
  if (error instanceof ConversationRequestError) return error.code;
  if (error instanceof AIBusinessError) return error.code;
  const name = nameOf(error);
  const message = messageOf(error);
  if (name === "ChatConversationNotFoundError") return "CONVERSATION_NOT_FOUND";
  if (
    name === "AbortError" ||
    name === "TimeoutError" ||
    /aborted|abort signal/i.test(message)
  ) {
    return "AI_EXECUTION_TIMEOUT";
  }
  if (/rate limit/i.test(message)) return "RATE_LIMITED";
  if (/fetch failed|ECONNREFUSED|ENOTFOUND|ECONNRESET/i.test(message)) {
    return "BACKEND_UNAVAILABLE";
  }
  if (isToolsUnsupportedError(error)) {
    return "TOOLS_NOT_SUPPORTED";
  }
  if (
    InvalidToolApprovalError.isInstance?.(error) ||
    ToolCallNotFoundForApprovalError.isInstance?.(error) ||
    /ToolCallNotFoundForApproval|InvalidToolApproval/i.test(name) ||
    NoSuchToolError.isInstance?.(error) ||
    /NoSuchTool/i.test(name) ||
    InvalidToolInputError.isInstance?.(error) ||
    /InvalidToolInput/i.test(name)
  ) {
    return "AGENT_TOOL_ARGUMENT_INVALID";
  }
  if (/maximum number of steps|step limit|stopWhen/i.test(message)) {
    return "AGENT_STEP_LIMIT_REACHED";
  }
  if (/not authenticated/i.test(message)) return "NOT_AUTHENTICATED";
  if (/no ai model is configured/i.test(message)) return "AI_NOT_CONFIGURED";
  if (/invalid chat request/i.test(message)) return "INVALID_REQUEST";
  return "GENERIC";
}

export function agentErrorEnvelope(
  error: unknown,
  context: ErrorContext = {},
): { error: string; code: string; details?: unknown } {
  const details =
    error instanceof AIBusinessError && error.details !== undefined
      ? error.details
      : undefined;
  return {
    error: mapAgentError(error, context),
    code: agentErrorCode(error),
    ...(details !== undefined ? { details } : {}),
  };
}

export function formatAgentStreamError(
  error: unknown,
  context: ErrorContext = {},
): string {
  const body = agentErrorEnvelope(error, context);
  return `${STREAM_ERROR_PREFIX}${body.code}\n${body.error}`;
}
