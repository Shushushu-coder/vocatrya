import "server-only";
import { AIBusinessError } from "./connections";
import { ManagedError, type ManagedChatMessage, type ManagedInvocation, type ManagedMediaAttachment, type ManagedStreamEvent, type ManagedToolChoice, type ManagedToolDefinition } from "./managed-contract";
import { HostedManagedClient } from "./managed-client";
import { managedAiProvenanceV1Schema, type ManagedAiProvenanceV1 } from "./managed-provenance";
import { invalidateManagedPreflightCacheForUser } from "./managed-preflight-cache";

export interface ManagedDispatchInput {
  userId: string; model: string;
  /** Legacy TEXT_ONLY lane. Exactly one of `prompt` or `messages` is sent. */
  prompt?: string;
  /** Native structured chat lane for the managed LanguageModel adapter. */
  messages?: ManagedChatMessage[];
  tools?: ManagedToolDefinition[];
  toolChoice?: ManagedToolChoice;
  signal?: AbortSignal; timeoutMs?: number;
  attachments?: ManagedMediaAttachment[];
  managedAiProvenance?: ManagedAiProvenanceV1;
  managedResource?: { business: string; resourceKey: string };
  structuredOutput?: { schema: Record<string, unknown>; schemaName: string };
  /** Durable business operation identity. M3 requires a stable id; text calls without one fail closed. */
  operationId?: string;
  invocationKey?: string;
  attemptIndex?: number;
}

function operationIdentity(input: ManagedDispatchInput): { operationId: string; attemptIndex: number; invocationKey: string } {
  const operationId = input.operationId;
  const validId = (value: unknown): value is string => typeof value === "string" && !!value.trim() && value.length <= 256;
  if (!validId(operationId)) throw new ManagedError("INVOCATION_ID_REQUIRED");
  const attemptIndex = input.attemptIndex ?? 0;
  const invocationKey = input.invocationKey ?? `${operationId}:${attemptIndex}`;
  if (!Number.isSafeInteger(attemptIndex) || attemptIndex < 0 || !validId(invocationKey)) throw new ManagedError("INVOCATION_ID_REQUIRED");
  return { operationId, attemptIndex, invocationKey };
}

export async function prepareManagedInvocation(input: ManagedDispatchInput, client: HostedManagedClient): Promise<ManagedInvocation> {
  const { operationId, attemptIndex, invocationKey } = operationIdentity(input);
  let snapshot: ManagedAiProvenanceV1;
  if (input.managedAiProvenance !== undefined) {
    const parsed = managedAiProvenanceV1Schema.safeParse(input.managedAiProvenance);
    if (!parsed.success || parsed.data.requestedModelKey !== input.model.trim()) throw new AIBusinessError("MANAGED_PROVENANCE_INVALID", "Invalid Managed provenance");
    snapshot = parsed.data;
  } else {
    snapshot = await client.bind(input.userId, { modelKey: input.model.trim(), business: input.managedResource?.business ?? "TEXT_EXECUTION", resourceKey: input.managedResource?.resourceKey ?? operationId }, input.signal);
  }
  return {
    bindingId: snapshot.managedBindingId,
    modelKey: input.model.trim(),
    ...(input.prompt !== undefined ? { prompt: input.prompt } : {}),
    ...(input.messages !== undefined ? { messages: input.messages } : {}),
    ...(input.tools?.length ? { tools: input.tools } : {}),
    ...(input.toolChoice !== undefined ? { toolChoice: input.toolChoice } : {}),
    operationId,
    invocationKey,
    attemptIndex,
    ...(input.attachments?.length ? { attachments: input.attachments } : {}),
    ...(input.structuredOutput ? { structuredOutput: input.structuredOutput } : {}),
  };
}
export function managedBusinessError(error: unknown): AIBusinessError {
  if (error instanceof AIBusinessError) return error;
  const code = error instanceof ManagedError ? error.code : "MANAGED_RUNTIME_UNAVAILABLE";
  return new AIBusinessError(code, code, error instanceof ManagedError ? error.receipt : undefined);
}
const PREFLIGHT_INVALIDATING_CODES = new Set<string>([
  "MANAGED_AUTH_REQUIRED",
  "MANAGED_BINDING_UNAVAILABLE",
  "MANAGED_AI_DISABLED",
  "MANAGED_PROVENANCE_INVALID",
  "MODEL_DISABLED",
  "MODEL_NOT_ALLOWED",
  "CAPABILITY_UNSUPPORTED",
  "TOOLS_NOT_SUPPORTED",
  "NOT_ENTITLED",
]);

function maybeInvalidatePreflightCache(userId: string, error: unknown): void {
  const code =
    error instanceof ManagedError || error instanceof AIBusinessError
      ? error.code
      : null;
  if (code && PREFLIGHT_INVALIDATING_CODES.has(code)) {
    invalidateManagedPreflightCacheForUser(userId);
  }
}

export async function executeManagedText(input: ManagedDispatchInput, client = new HostedManagedClient()) {
  const signal = AbortSignal.any([AbortSignal.timeout(Math.min(Math.max(input.timeoutMs ?? 120_000, 1000), 300_000)), ...(input.signal ? [input.signal] : [])]);
  try {
    const invocation = await prepareManagedInvocation({ ...input, signal }, client);
    const result = await client.generateText(input.userId, invocation, signal);
    if (input.managedAiProvenance && JSON.stringify(result.provenance) !== JSON.stringify(managedAiProvenanceV1Schema.parse(input.managedAiProvenance))) throw new AIBusinessError("MANAGED_PROVENANCE_INVALID", "Managed provenance does not match hosted authority");
    return result;
  }
  catch (error) { maybeInvalidatePreflightCache(input.userId, error); throw managedBusinessError(error); }
}
export async function* executeManagedChatStream(input: ManagedDispatchInput, client = new HostedManagedClient()): AsyncGenerator<ManagedStreamEvent> {
  const signal = AbortSignal.any([AbortSignal.timeout(Math.min(Math.max(input.timeoutMs ?? 120_000, 1000), 300_000)), ...(input.signal ? [input.signal] : [])]);
  try {
    const invocation = await prepareManagedInvocation({ ...input, signal }, client);
    for await (const event of client.streamText(input.userId, invocation, signal)) {
      if (event.type === "completed" && input.managedAiProvenance && JSON.stringify(event.provenance) !== JSON.stringify(managedAiProvenanceV1Schema.parse(input.managedAiProvenance))) throw new AIBusinessError("MANAGED_PROVENANCE_INVALID", "Managed provenance does not match hosted authority");
      yield event;
    }
  }
  catch (error) { maybeInvalidatePreflightCache(input.userId, error); throw managedBusinessError(error); }
}

/**
 * Legacy TEXT_ONLY stream. It intentionally exposes only the historical
 * text/completed event shape consumed by the desktop execution seam; tool
 * events are impossible for a conformant no-tools request and are treated as
 * a malformed gateway response if an upstream misbehaves.
 */
export async function* executeManagedStream(input: ManagedDispatchInput, client = new HostedManagedClient()): AsyncGenerator<Extract<ManagedStreamEvent, { type: "text-delta" | "completed" }>> {
  for await (const event of executeManagedChatStream(input, client)) {
    if (event.type !== "text-delta" && event.type !== "completed") throw new ManagedError("GATEWAY_RESPONSE");
    yield event;
  }
}
