import "server-only";

import { generateText, type ModelMessage, type ToolSet } from "ai";
import { APP_CONSTANTS } from "@/lib/constants";
import { BYOK_BACKEND_KIND } from "@/lib/ai/connections";
import { resolveByokLanguageModel } from "@/lib/ai/byok-execution";
import { TEMPERATURES } from "@/lib/ai/config";
import type { ManagedTurnContext } from "./managedTurnTypes";
import { createAccountRuntimeLanguageModel } from "./accountLanguageModel";
import {
  applyAnthropicCacheBreakpoints,
  isAnthropicRoutedModel,
} from "./nativeContextBuilder";

export type ForkedSummaryExecutionInput = {
  userId: string;
  connectionId: string;
  provider: string;
  backendKind: string;
  model: string;
  system: string;
  /** Hot conversation prefix, with no temporary summary instruction appended yet. */
  messages: ModelMessage[];
  /** Schema-only clone of the exact sorted tool registry exposed on the hot path. */
  tools: ToolSet;
  /** Temporary no-tools user instruction appended after the hot prefix. */
  prompt: string;
  maxOutputTokens?: number;
  managed?: ManagedTurnContext;
};

export type ForkedSummaryExecutionDeps = {
  generateTextImpl?: typeof generateText;
};

/**
 * Execute the §4.4 cache-sharing fork. The caller owns fallback policy: any
 * unsupported upstream feature or provider error must propagate so the
 * scheduler can deterministically use the independent summary channel.
 */
export async function executeCacheSharingForkedSummary(
  input: ForkedSummaryExecutionInput,
  deps: ForkedSummaryExecutionDeps = {},
): Promise<{ text: string }> {
  let resolvedProvider = input.provider;
  let languageModel;
  if (input.backendKind === BYOK_BACKEND_KIND) {
    const byok = await resolveByokLanguageModel({
      userId: input.userId,
      connectionId: input.connectionId,
      model: input.model,
    });
    languageModel = byok.model;
    resolvedProvider = byok.provider;
  } else {
    languageModel = createAccountRuntimeLanguageModel({
      userId: input.userId,
      connectionId: input.connectionId,
      modelName: input.model,
      timeoutMs: APP_CONSTANTS.AGENT_CHAT_TIMEOUT_MS,
      managed: input.managed,
    });
  }

  const toolsEnabled = Object.keys(input.tools).length > 0;
  const temporaryInstruction = [
    input.prompt,
    "Temporary summarization fork: tools are disabled for this call. Do not call any tool; output only the requested six-section summary as plain text.",
  ].join("\n\n");
  const forkMessages: ModelMessage[] = [
    ...input.messages,
    { role: "user", content: temporaryInstruction },
  ];
  const anthropicRouted = isAnthropicRoutedModel({
    provider: resolvedProvider,
    modelName: input.model,
    upstreamModelId: input.managed?.provenance.upstreamModelId,
  });
  const finalMessages = anthropicRouted
    ? applyAnthropicCacheBreakpoints(forkMessages, { skipCacheWrite: true })
    : forkMessages;
  const systemParam = anthropicRouted
    ? {
        role: "system" as const,
        content: input.system,
        providerOptions: {
          anthropic: { cacheControl: { type: "ephemeral" } },
        },
      }
    : input.system;

  const providerOptions: Record<string, Record<string, unknown>> = {};
  if (!toolsEnabled && input.managed) {
    // The text-only account/managed adapter attributes non-tool generations
    // through this nested identity. `summary-fork` is stable within the
    // caller's deterministic operationId, so retries replay the same invocation.
    providerOptions.vocatrya = { turnMessageId: "summary-fork" };
  }

  const runGenerateText = deps.generateTextImpl ?? generateText;
  const result = await runGenerateText({
    model: languageModel,
    system: systemParam,
    messages: finalMessages,
    ...(toolsEnabled ? { tools: input.tools, toolChoice: "none" as const } : {}),
    temperature: TEMPERATURES.ANALYSIS,
    ...(input.maxOutputTokens ? { maxOutputTokens: input.maxOutputTokens } : {}),
    ...(Object.keys(providerOptions).length > 0 ? { providerOptions: providerOptions as never } : {}),
  });
  return { text: result.text ?? "" };
}
