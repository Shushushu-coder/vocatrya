/**
 * BYOK execution — the LOCAL_BYOK branch of the business execution seam.
 *
 * Runs the user's own provider key through the AI SDK in-process: the same
 * providers.ts factory surface the legacy path uses, but with the strict
 * credential binding of an explicit connection (resolveByokCredential —
 * no env-var or default fallback). Prompt/schema caps and the status gate
 * already ran in the caller; errors stay inside the business taxonomy —
 * never MANAGED_*, never *_RUNTIME codes.
 */
import "server-only";

import { generateText, streamText, type LanguageModel, type ModelMessage } from "ai";
import {
  AI_BUSINESS_ERROR_CODES,
  AIBusinessError,
  byokApiKeyProviderFor,
  classifyAIConnection,
  type AIBusinessErrorCode,
} from "@/lib/ai/connections";
import {
  AI_EXECUTION_DEFAULT_TIMEOUT_MS,
  AI_EXECUTION_MAX_TIMEOUT_MS,
} from "@/lib/ai/execution";
import { decodeBase64Bytes, AI_MEDIA_DATA_URL_RE, type AIMediaAttachment } from "@/lib/ai/media";
import { PROVIDER_FACTORIES } from "@/lib/ai/provider-registry.server";
import { resolveByokCredential } from "@/lib/ai/byok";
import type { CredentialStoreDeps } from "@/lib/ai/credential-store";
import prisma from "@/lib/db";
import type { PrismaClient } from "@prisma/client";

interface ByokConnectionRow {
  id: string;
  provider: string;
  credentialRef: string | null;
}

export interface ByokTextInput {
  userId: string;
  connection: ByokConnectionRow;
  model: string;
  prompt: string;
  /** Optional multimodal attachments (image / audio / video) for the turn. */
  attachments?: AIMediaAttachment[];
  structuredOutput?: { schema: Record<string, unknown>; schemaName: string };
  disableReasoning?: boolean;
  maxOutputTokens?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

// Converts prompt + optional media attachments into AI SDK input options.
// When no attachments are present, keeps `{ prompt }` untouched so existing
// call shapes and tests stay byte-identical.
export function buildByokModelInput(
  prompt: string,
  attachments?: AIMediaAttachment[],
): { prompt: string } | { messages: ModelMessage[] } {
  if (!attachments?.length) return { prompt };
  const parts: Array<
    | { type: "text"; text: string }
    | { type: "image"; image: Uint8Array | string; mediaType: string }
    | { type: "file"; data: Uint8Array | string; mediaType: string; filename?: string }
  > = [{ type: "text", text: prompt }];
  for (const item of attachments) {
    const match = AI_MEDIA_DATA_URL_RE.exec(item.dataUrl);
    const bytes = match ? decodeBase64Bytes(match[2]) : null;
    if (item.type === "image") {
      parts.push({
        type: "image",
        image: bytes ?? item.dataUrl,
        mediaType: item.mediaType,
      });
    } else {
      parts.push({
        type: "file",
        data: bytes ?? item.dataUrl,
        mediaType: item.mediaType,
        ...(item.name ? { filename: item.name } : {}),
      });
    }
  }
  return {
    messages: [{ role: "user", content: parts }],
  };
}

export interface ByokExecutionDeps {
  dbClient?: Pick<PrismaClient, "apiKey">;
  /** Credential-store seam (broker client overrides in tests). */
  credentialStore?: CredentialStoreDeps;
  /** Test seam for the AI SDK call. */
  generateTextImpl?: typeof generateText;
  streamTextImpl?: typeof streamText;
}

function fail(code: AIBusinessErrorCode, message: string): never {
  throw new AIBusinessError(code, message);
}

function combinedSignal(input: { timeoutMs?: number; signal?: AbortSignal }): AbortSignal {
  const timeoutMs = Math.min(
    Math.max(input.timeoutMs ?? AI_EXECUTION_DEFAULT_TIMEOUT_MS, 1_000),
    AI_EXECUTION_MAX_TIMEOUT_MS,
  );
  return AbortSignal.any([
    AbortSignal.timeout(timeoutMs),
    ...(input.signal ? [input.signal] : []),
  ]);
}

async function byokLanguageModel(
  input: Pick<ByokTextInput, "userId" | "connection" | "model">,
  deps: ByokExecutionDeps,
) {
  const apiKeyProvider = byokApiKeyProviderFor(input.connection.provider);
  const factory = apiKeyProvider ? PROVIDER_FACTORIES[apiKeyProvider] : null;
  if (!apiKeyProvider || !factory) {
    fail(
      AI_BUSINESS_ERROR_CODES.UNSUPPORTED_PROVIDER_RUNTIME_COMBINATION,
      "The BYOK connection's provider has no execution surface",
    );
  }
  const credential = await resolveByokCredential(
    { userId: input.userId, connection: input.connection },
    deps.dbClient,
    deps.credentialStore,
  );
  return factory(credential, input.model.trim());
}

/**
 * Resolves an AI SDK `LanguageModel` directly from an ownership-scoped BYOK
 * `AIConnection` row so the native Streaming Tool Loop can invoke `streamText`
 * with native `tools` and `ModelMessage[]` without flattening prompts.
 */
export async function resolveByokLanguageModel(
  input: { userId: string; connectionId: string; model: string },
  deps: ByokExecutionDeps & {
    dbClient?: Pick<PrismaClient, "aIConnection" | "apiKey">;
  } = {},
): Promise<{ model: LanguageModel; provider: string }> {
  if (typeof input.model !== "string" || input.model.trim().length === 0) {
    fail(AI_BUSINESS_ERROR_CODES.MODEL_UNAVAILABLE, "Model is required");
  }
  const db = deps.dbClient ?? prisma;
  const connection = await db.aIConnection.findFirst({
    where: { id: input.connectionId, userId: input.userId },
    select: {
      id: true,
      status: true,
      archivedAt: true,
      backendKind: true,
      provider: true,
      authType: true,
      credentialRef: true,
      runtimeProfileRef: true,
      accountIdentity: true,
    },
  });
  if (!connection || connection.archivedAt !== null) {
    fail(
      AI_BUSINESS_ERROR_CODES.ASSIGNED_CONNECTION_UNAVAILABLE,
      "The assigned AI connection is not available",
    );
  }
  if (classifyAIConnection(connection) !== "BYOK") {
    fail(
      AI_BUSINESS_ERROR_CODES.UNSUPPORTED_PROVIDER_RUNTIME_COMBINATION,
      "Connection is not a BYOK API-key connection",
    );
  }
  switch (connection.status) {
    case "CONNECTED":
      break;
    case "REAUTH_REQUIRED":
      fail(
        AI_BUSINESS_ERROR_CODES.REAUTH_REQUIRED,
        "The assigned AI connection needs re-authentication",
      );
    case "DISCONNECTED":
      fail(
        AI_BUSINESS_ERROR_CODES.CONNECTION_DISCONNECTED,
        "The assigned AI connection is disconnected",
      );
    default:
      fail(
        AI_BUSINESS_ERROR_CODES.CONNECTION_ERROR,
        "The assigned AI connection is in an error state",
      );
  }
  const lm = (await byokLanguageModel(
    { userId: input.userId, connection, model: input.model },
    deps,
  )) as LanguageModel;
  return { model: lm, provider: connection.provider };
}

function mapByokError(error: unknown, signal: AbortSignal): AIBusinessError {
  if (error instanceof AIBusinessError) return error;
  // A real deadline expiry aborts the combined signal with a TimeoutError
  // reason — it is a timeout, not a user cancel. `signal.reason` is `any`
  // (DOMException), so read the name defensively rather than instanceof.
  const reasonName =
    typeof signal.reason === "object" && signal.reason !== null
      ? (signal.reason as { name?: unknown }).name
      : undefined;
  if (
    (error instanceof Error && error.name === "TimeoutError") ||
    reasonName === "TimeoutError"
  ) {
    return new AIBusinessError(
      AI_BUSINESS_ERROR_CODES.AI_EXECUTION_TIMEOUT,
      "AI execution timed out",
    );
  }
  if (
    signal.aborted ||
    (error instanceof Error && error.name === "AbortError")
  ) {
    return new AIBusinessError(
      AI_BUSINESS_ERROR_CODES.AI_EXECUTION_FAILED,
      "Execution aborted",
    );
  }
  return new AIBusinessError(
    AI_BUSINESS_ERROR_CODES.AI_EXECUTION_FAILED,
    "BYOK provider request failed",
  );
}

/**
 * TEXT_ONLY one-shot through the user's own provider key. The structured
 * contract travels in the prompt (PROMPT_AND_VALIDATE) exactly like the
 * managed path — BYOK has no native schema transport to verify.
 */
export async function executeByokConnectionText(
  input: ByokTextInput,
  deps: ByokExecutionDeps = {},
): Promise<{
  text: string;
  structuredStrategy: "PROMPT_AND_VALIDATE";
  stopReason: string | null;
}> {
  const lm = await byokLanguageModel(input, deps);
  const signal = combinedSignal(input);
  const generate = deps.generateTextImpl ?? generateText;
  try {
    const providerOptions = input.disableReasoning
      ? {
          google: { thinkingConfig: { thinkingBudget: 0 } },
          openai: { reasoningEffort: "low" },
          deepseek: { thinking: { type: "disabled" } },
          ollama: { think: false },
        }
      : undefined;
    const result = await generate({
      model: lm,
      ...buildByokModelInput(input.prompt, input.attachments),
      abortSignal: signal,
      ...(typeof input.maxOutputTokens === "number" && input.maxOutputTokens > 0
        ? { maxOutputTokens: input.maxOutputTokens }
        : {}),
      ...(providerOptions ? { providerOptions } : {}),
    });
    return {
      text: typeof result.text === "string" ? result.text : "",
      // The prompt already embeds the schema — same strategy the managed
      // gateway reports; there is nothing else to claim.
      structuredStrategy: "PROMPT_AND_VALIDATE",
      stopReason:
        typeof result.finishReason === "string" ? result.finishReason : null,
    };
  } catch (error) {
    throw mapByokError(error, signal);
  }
}

/**
 * Streaming variant yielding the same normalized event shape the desktop
 * seam emits: text-delta events then a completed terminal event. A BYOK
 * stream is real provider streaming — a buffered one-shot is never
 * disguised as deltas.
 */
export async function* executeByokConnectionTextStream(
  input: ByokTextInput,
  deps: ByokExecutionDeps = {},
): AsyncGenerator<
  | { type: "text-delta"; delta: string }
  | { type: "completed"; text: string; model: string }
> {
  const lm = await byokLanguageModel(input, deps);
  const signal = combinedSignal(input);
  const stream = deps.streamTextImpl ?? streamText;
  let result: ReturnType<typeof streamText>;
  try {
    result = stream({
      model: lm,
      ...buildByokModelInput(input.prompt, input.attachments),
      abortSignal: signal,
    });
  } catch (error) {
    throw mapByokError(error, signal);
  }
  let text = "";
  try {
    for await (const delta of result.textStream) {
      if (typeof delta === "string" && delta.length > 0) {
        text += delta;
        yield { type: "text-delta", delta };
      }
    }
  } catch (error) {
    throw mapByokError(error, signal);
  }
  yield { type: "completed", text, model: input.model.trim() };
}
