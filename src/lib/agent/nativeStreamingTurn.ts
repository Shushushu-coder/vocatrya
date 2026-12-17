import "server-only";

import {
  asSchema,
  generateId,
  InvalidToolInputError,
  NoSuchToolError,
  stepCountIs,
  streamText,
  type LanguageModel,
  type LanguageModelUsage,
  type ModelMessage,
  type StopCondition,
  type ToolCallRepairFunction,
  type ToolSet,
  type UIMessageChunk,
} from "ai";
import { APP_CONSTANTS } from "@/lib/constants";
import {
  AI_BUSINESS_ERROR_CODES,
  AIBusinessError,
  BYOK_BACKEND_KIND,
} from "@/lib/ai/connections";
import { resolveByokLanguageModel } from "@/lib/ai/byok-execution";
import { TEMPERATURES } from "@/lib/ai/config";
import { log } from "@/lib/telemetry";
import {
  addJobSettled,
  AGENT_CHAT_TERMINAL_TOOLS,
  deckWriteSettled,
  questionsWriteSettled,
} from "@/models/agent.model";
import { createManagedLanguageModel } from "./managedLanguageModel";
import { ConversationRequestError } from "./conversationRequest";
import { rememberConversationSummaryForkSnapshot } from "./conversationSummaryForkCache";
import { isToolsUnsupportedError } from "./errors";
import {
  AGENT_PROTOCOL_ERROR_CODES,
  type NativeAgentTurnInput,
  type NativeAgentTurnResult,
} from "./managedTurnTypes";
import {
  applyAnthropicCacheBreakpoints,
  buildNativeModelMessages,
  buildNativeSystemPrompt,
  markOperationProposalReceiptsDelivered,
  prepareNativeTurnTailDelivery,
  isAnthropicRoutedModel,
  sortToolsDeterministically,
} from "./nativeContextBuilder";
import { buildAgentTools } from "./tools";
import { measureTurnPrefix } from "./turnMetrics";
import { peekWriteDiffPreview } from "./writeDiffPreview.server";
import { peekBeforeWriteVerificationForDisplay } from "./beforeWriteVerify";
import { visibleAgentToolNames } from "./toolPermissions";
import { mergeToolGroupIds, normalizeToolGroupIds, toolGroupUnlockState as createToolGroupUnlockState } from "./toolGroups";
import {
  activeSkillActivationFromMessages,
  declarativeSkillById,
} from "./skills/registry";

const MAX_TOOL_REPAIR_ATTEMPTS = 2;

// Authoritative write diffs are computed inside the tool's needsApproval
// hook. AI SDK v6 emits tool-input-available before it awaits that hook, so
// these inputs are held briefly and flushed once the approval request (or a
// terminal tool event) proves the preview computation has settled.
const PRE_APPROVAL_DIFF_TOOLS = new Set([
  "add_job",
  "update_job",
  "update_application_status",
  "interview_write",
  "task_write",
  "reminder_write",
  "update_application_profile",
  "questions_write",
  "deck_write",
]);

const lastPagePointerByConversation = new Map<string, string>();
const MAX_TRACKED_CONVERSATIONS = 500;

function rememberPagePointer(conversationId: string | undefined, pointerKey: string): void {
  if (!conversationId) return;
  if (lastPagePointerByConversation.size >= MAX_TRACKED_CONVERSATIONS) {
    const oldest = lastPagePointerByConversation.keys().next().value;
    if (oldest) lastPagePointerByConversation.delete(oldest);
  }
  lastPagePointerByConversation.set(conversationId, pointerKey);
}

export function resetPagePointerCacheForTests(): void {
  lastPagePointerByConversation.clear();
}

const addJobSettledStop: StopCondition<ToolSet> = ({ steps }) =>
  addJobSettled(steps[steps.length - 1] ?? {});

const questionsWriteSettledStop: StopCondition<ToolSet> = ({ steps }) =>
  questionsWriteSettled(steps[steps.length - 1] ?? {});

const deckWriteSettledStop: StopCondition<ToolSet> = ({ steps }) =>
  deckWriteSettled(steps[steps.length - 1] ?? {});

function terminalStopConditions(options: { continueAfterTodayPlan?: boolean } = {}): StopCondition<ToolSet>[] {
  const terminalTools = options.continueAfterTodayPlan
    ? AGENT_CHAT_TERMINAL_TOOLS.filter((name) => name !== "today_plan")
    : AGENT_CHAT_TERMINAL_TOOLS;
  return [
    stepCountIs(APP_CONSTANTS.AGENT_CHAT_MAX_STEPS),
    ...terminalTools.map((name) => {
      if (name === "add_job") return addJobSettledStop;
      if (name === "questions_write") return questionsWriteSettledStop;
      if (name === "deck_write") return deckWriteSettledStop;
      return (({ steps }) => {
        const step = steps[steps.length - 1];
        if (!step?.toolCalls.some((tc) => tc.toolName === name)) return false;
        const result = step.toolResults?.find((tc) => tc.toolName === name);
        // A backgrounded heavy tool has a settled lightweight receipt, but the
        // loop gets one final model step to tell the user it moved backstage.
        return (result?.output as { status?: unknown } | undefined)?.status !== "backgrounded";
      }) as StopCondition<ToolSet>;
    }),
  ];
}

/**
 * Wraps each tool's execute handler so concurrent tool calls in the same step
 * isolate non-abort runtime errors (returning structured error payloads rather
 * than aborting sibling parallel tool calls).
 */
function wrapToolsForConcurrentIsolation(tools: ToolSet): ToolSet {
  const wrapped: ToolSet = {};
  for (const [name, definition] of Object.entries(tools)) {
    const originalExecute = definition.execute;
    if (!originalExecute) {
      wrapped[name] = definition;
      continue;
    }
    wrapped[name] = {
      ...definition,
      execute: async (args: unknown, execOptions: Parameters<typeof originalExecute>[1]) => {
        if (execOptions.abortSignal?.aborted) {
          throw Object.assign(new Error("Execution aborted"), { name: "AbortError" });
        }
        try {
          return await originalExecute(args as never, execOptions);
        } catch (error) {
          if (
            execOptions.abortSignal?.aborted ||
            (error instanceof Error && error.name === "AbortError") ||
            error instanceof ConversationRequestError
          ) {
            throw error;
          }
          const message =
            error instanceof Error ? error.message : "Tool execution failed";
          log.info("[agent-chat] tool execution error isolated", {
            tool: name,
            error: message,
          });
          return {
            status: "tool_error",
            tool: name,
            error: message,
          };
        }
      },
    };
  }
  return wrapped;
}

function tryCleanMalformedJsonInput(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return "{}";
  const unfenced = trimmed
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .replace(/,\s*([}\]])/g, "$1")
    .trim();
  try {
    JSON.parse(unfenced);
    return unfenced;
  } catch {
    return null;
  }
}

function createToolRepairHandler(
  maxAttempts = MAX_TOOL_REPAIR_ATTEMPTS,
): {
  repairToolCall: ToolCallRepairFunction<ToolSet>;
  getAttempts: () => number;
} {
  let attempts = 0;
  const repairToolCall: ToolCallRepairFunction<ToolSet> = async ({
    toolCall,
    tools,
    error,
  }) => {
    attempts += 1;
    if (attempts > maxAttempts) {
      throw new AIBusinessError(
        NoSuchToolError.isInstance(error)
          ? AGENT_PROTOCOL_ERROR_CODES.TOOL_NOT_ALLOWED
          : AGENT_PROTOCOL_ERROR_CODES.TOOL_ARGUMENT_INVALID,
        `Tool call repair budget (${maxAttempts}) exceeded for ${toolCall.toolName}`,
      );
    }

    // Attempt deterministic cleanup of malformed JSON syntax (fences / trailing commas).
    if (InvalidToolInputError.isInstance(error) && typeof toolCall.input === "string") {
      const cleaned = tryCleanMalformedJsonInput(toolCall.input);
      if (cleaned !== null && tools[toolCall.toolName]) {
        try {
          const parsed = JSON.parse(cleaned);
          const validated = await asSchema(tools[toolCall.toolName].inputSchema).validate?.(
            parsed,
          );
          if (validated?.success) {
            return {
              ...toolCall,
              input: cleaned,
            };
          }
        } catch {
          // Fall through to in-loop model self-repair via tool-error feedback.
        }
      }
    }

    // Returning null causes ai@6 streamText to mark the call invalid and feed
    // a readable `tool-error` result back to the model in the next step.
    return null;
  };

  return {
    repairToolCall,
    getAttempts: () => attempts,
  };
}

export async function runNativeStreamingTurn(
  input: NativeAgentTurnInput,
): Promise<NativeAgentTurnResult> {
  const {
    userId,
    conversationId,
    connectionId,
    provider,
    backendKind,
    modelName,
    messages,
    writer,
    signal,
  } = input;

  if (signal.aborted) {
    throw Object.assign(new Error("Execution aborted"), { name: "AbortError" });
  }

  let resolvedModel: LanguageModel;
  let toolsEnabled: boolean;
  let managedNativeToolLoop = false;
  let resolvedProvider = provider;

  if (input.deps?.languageModel) {
    resolvedModel = input.deps.languageModel;
    toolsEnabled = true;
  } else if (backendKind === BYOK_BACKEND_KIND) {
    const byok = await resolveByokLanguageModel({
      userId,
      connectionId,
      model: modelName,
    });
    resolvedModel = byok.model;
    resolvedProvider = byok.provider;
    toolsEnabled = true;
  } else if (input.managed) {
    // Managed gateways speak the native messages[]/tools[] contract. Keep the
    // structured prompt intact so append-only history preserves the upstream
    // KV-cache prefix, and expose the permission-filtered business tools.
    resolvedModel = createManagedLanguageModel({
      userId,
      connectionId,
      modelName,
      timeoutMs: APP_CONSTANTS.AGENT_CHAT_TIMEOUT_MS,
      managed: input.managed,
      deps: input.deps,
    });
    toolsEnabled = true;
    // Managed tool calling must complete the model-visible loop: the direct
    // today_plan receipt has to go back into the next upstream step so the
    // model can stream the user-facing close-out instead of being cut off by
    // the legacy settled-card terminal optimization.
    managedNativeToolLoop = true;
  } else {
    throw new AIBusinessError(
      AI_BUSINESS_ERROR_CODES.PERMISSION_BOUNDARY_NOT_READY,
      "Account CLI foreground turns require the single-turn business MCP orchestration path",
    );
  }

  const metadataSkill = declarativeSkillById(activeSkillActivationFromMessages(messages)?.skillId);
  const initialUnlockGroups = metadataSkill
    ? mergeToolGroupIds(
        input.executionPlan?.unlockedToolGroups ?? input.conversationContext?.unlockedToolGroups,
        metadataSkill.recommendedToolGroups,
      ).unlockedToolGroups
    : input.executionPlan?.unlockedToolGroups ?? input.conversationContext?.unlockedToolGroups;
  const toolGroupUnlocks = createToolGroupUnlockState(initialUnlockGroups);

  // Tail deltas/receipts are appended only to a fresh user-turn tail by
  // buildNativeModelMessages. Approval continuations end on the assistant
  // message, so selecting them here would mark receipts delivered without
  // ever putting them on the model wire.
  const tailCanBeInjected = messages.at(-1)?.role === "user";
  const turnTail = conversationId && input.conversationContext && tailCanBeInjected
    ? await prepareNativeTurnTailDelivery({
        userId,
        conversationId,
        conversationContext: input.conversationContext,
        path: "api",
      })
    : { proposalReceipts: [] };
  if (turnTail.context && input.conversationContext) {
    input.conversationContext.observedEntityState = turnTail.context.observedEntityState;
  }

  const rawTools: ToolSet = toolsEnabled
    ? wrapToolsForConcurrentIsolation(
        sortToolsDeterministically(
          buildAgentTools({
            userId,
            pastedText: input.pastedText,
            fileTexts: input.fileTexts,
            pageContext: input.pageContext,
            messages,
            conversationContext: input.conversationContext,
            model: resolvedModel,
            provider: resolvedProvider,
            modelName,
            writer,
            freshNativeFull: input.freshNativeFull,
            canonicalJobs:
              input.canonicalJobs === true || input.freshNativeFull === true,
            request: input.request,
            agentRole: input.agentRole,
            voca: input.voca,
            notionTools: input.notionTools,
            feishuTools: input.feishuTools,
            taskExtraTools: input.taskExtraTools,
            permissionMode: input.permissionMode,
            unified: input.unified,
            forceTodayPlanSuggestOnly: input.forceTodayPlanSuggestOnly,
            pastConversationsSearchEnabled: input.pastConversationsSearchEnabled,
            longTermMemoryEnabled: input.longTermMemoryEnabled,
            executionPlan: input.executionPlan,
            unlockedToolGroups: toolGroupUnlocks.unlockedToolGroups,
            toolGroupUnlockState: toolGroupUnlocks,
            backgroundTasks: {
              connectionId,
              provider: resolvedProvider,
              modelName,
              managed: input.managed,
            },
          }),
        ),
      )
    : {};

  const activeToolNames = (): string[] =>
    visibleAgentToolNames({
      agentRole: input.agentRole,
      voca: input.voca,
      freshNativeFull: input.freshNativeFull,
      notionTools: input.notionTools,
      feishuTools: input.feishuTools,
      taskExtraTools: input.taskExtraTools,
      unified: input.unified,
      pastConversationsSearchEnabled: input.pastConversationsSearchEnabled,
      longTermMemoryEnabled: input.longTermMemoryEnabled,
      unlockedToolGroups: toolGroupUnlocks.unlockedToolGroups,
    }).filter((name) => rawTools[name] !== undefined);

  const activeToolSubset = (): ToolSet => {
    const subset: ToolSet = {};
    for (const name of activeToolNames()) subset[name] = rawTools[name];
    return subset;
  };
  const initialActiveTools = activeToolNames();
  const initialActiveToolSet = activeToolSubset();

  const system = buildNativeSystemPrompt({
    baseSystemPrompt: input.systemPrompt,
    longTermMemoryLine: input.longTermMemoryLine,
    toolsEnabled,
    hasVerifiedFeishuCapabilities: Boolean(input.feishuTools?.length),
  });

  const previousPagePointerKey =
    input.previousPagePointerKey !== undefined
      ? input.previousPagePointerKey
      : conversationId
        ? lastPagePointerByConversation.get(conversationId) ?? null
        : null;

  const built = await buildNativeModelMessages({
    systemPrompt: system,
    messages,
    pageContext: input.pageContext,
    conversationContext: turnTail.context ?? input.conversationContext,
    workspaceTruthDeltaBlock: turnTail.workspaceTruthDeltaBlock,
    operationProposalReceiptBlock: turnTail.operationProposalReceiptBlock,
    previousPagePointerKey,
    pastedText: input.pastedText,
    fileTexts: input.fileTexts,
    mediaAttachments: input.mediaAttachments,
    summary: input.summary,
    businessAnchorLine: input.businessAnchorLine,
    longTermMemoryLine: input.longTermMemoryLine,
    handoffLine: input.handoffLine,
    agentTaskId: input.agentTaskId,
    budgets: input.budgets,
    autoCompactTriggerTokens: input.autoCompactTriggerTokens,
    lastAssistantTimestampMs: input.lastAssistantTimestampMs,
    nowMs: input.nowMs,
    freshNativeFull: input.freshNativeFull,
    agentRole: input.agentRole,
    request: input.request,
  });

  // §4.4 hot-prefix snapshot: remember the exact system, sorted tool schema
  // and pre-cache-breakpoint messages for a near-term forked compaction. The
  // snapshot is process-local only and is never written into the transcript.
  rememberConversationSummaryForkSnapshot({
    conversationId,
    connectionId,
    provider: resolvedProvider,
    backendKind,
    modelName,
    system,
    tools: initialActiveToolSet,
    modelMessages: built.modelMessages,
    sourceMessages: messages,
    nowMs: input.nowMs,
  });

  const anthropicRouted = isAnthropicRoutedModel({
    provider: resolvedProvider,
    modelName,
    upstreamModelId: input.managed?.provenance.upstreamModelId,
  });
  const finalMessages = anthropicRouted
    ? applyAnthropicCacheBreakpoints(built.modelMessages)
    : built.modelMessages;

  const prefixMetrics = measureTurnPrefix({
    userId,
    conversationId,
    system,
    tools: initialActiveToolSet,
    modelMessages: finalMessages,
    nowMs: input.nowMs,
  });
  if (prefixMetrics.prefixChanged || prefixMetrics.cacheBreakWarning) {
    log.info("[agent-chat] prefix_cache_diagnostic", {
      conversationId,
      systemHash: prefixMetrics.systemHash,
      toolsHash: prefixMetrics.toolsHash,
      systemChanged: prefixMetrics.systemChanged,
      toolsChanged: prefixMetrics.toolsChanged,
      cacheBreakWarning: prefixMetrics.cacheBreakWarning,
    });
  }

  const lastMessage = messages[messages.length - 1];
  const messageId =
    input.request?.responseMessageId ??
    (lastMessage?.role === "assistant" ? lastMessage.id : generateId());

  const systemParam = anthropicRouted
    ? {
        role: "system" as const,
        content: system,
        providerOptions: {
          anthropic: { cacheControl: { type: "ephemeral" } },
        },
      }
    : system;

  const { repairToolCall } = createToolRepairHandler(MAX_TOOL_REPAIR_ATTEMPTS);
  const runStreamText = input.deps?.streamTextImpl ?? streamText;

  let turnUsage: LanguageModelUsage | undefined;
  let capturedError: unknown;
  let hasCapturedError = false;

  const reorderToolResultsInStep = ({
    messages: stepMessages,
  }: {
    messages: ModelMessage[];
  }): { messages: ModelMessage[] } | undefined => {
    if (stepMessages.length < 2) return undefined;
    const last = stepMessages[stepMessages.length - 1];
    const prev = stepMessages[stepMessages.length - 2];
    if (
      last?.role !== "tool" ||
      prev?.role !== "assistant" ||
      !Array.isArray(last.content) ||
      !Array.isArray(prev.content)
    ) {
      return undefined;
    }
    const callOrder = prev.content
      .filter(
        (p) =>
          typeof p === "object" &&
          p !== null &&
          p.type === "tool-call" &&
          "toolCallId" in p &&
          typeof p.toolCallId === "string",
      )
      .map((p) => (p as { toolCallId: string }).toolCallId);
    if (callOrder.length <= 1) return undefined;
    const orderIndex = new Map(callOrder.map((id, idx) => [id, idx]));
    const sorted = [...last.content].sort((a, b) => {
      const aId = "toolCallId" in a && typeof a.toolCallId === "string" ? orderIndex.get(a.toolCallId) : undefined;
      const bId = "toolCallId" in b && typeof b.toolCallId === "string" ? orderIndex.get(b.toolCallId) : undefined;
      return (aId ?? Number.MAX_SAFE_INTEGER) - (bId ?? Number.MAX_SAFE_INTEGER);
    });
    const updated = [...stepMessages];
    updated[updated.length - 1] = { ...last, content: sorted } as ModelMessage;
    return { messages: updated };
  };

  const providerOptions: Record<string, Record<string, unknown>> = {};
  if (input.managed) {
    // The response message id is the durable turn identity minted with the
    // conversation request row. The managed adapter appends the real model
    // step index (`:turn:<id>:step:<n>`); nested generations instead carry a
    // durable toolCallId and keep their `:nested:` key.
    providerOptions.vocatrya = { turnMessageId: messageId };
  }
  if (resolvedProvider.toUpperCase() === "OLLAMA") {
    providerOptions.ollama = {
      think: true,
      options: { num_ctx: APP_CONSTANTS.AGENT_CHAT_NUM_CTX },
    };
  }

  const streamResult = runStreamText({
    model: resolvedModel,
    system: systemParam,
    messages: finalMessages,
    ...(toolsEnabled ? { tools: rawTools } : {}),
    ...(toolsEnabled ? { stopWhen: terminalStopConditions({ continueAfterTodayPlan: managedNativeToolLoop }) } : {}),
    ...(toolsEnabled ? { experimental_repairToolCall: repairToolCall } : {}),
    ...(toolsEnabled
      ? {
          activeTools: initialActiveTools,
          prepareStep: (options: { messages: ModelMessage[] }) => ({
            ...(reorderToolResultsInStep(options) ?? {}),
            activeTools: activeToolNames(),
          }),
        }
      : {}),
    temperature: TEMPERATURES.ANALYSIS,
    abortSignal: signal,
    ...(Object.keys(providerOptions).length > 0 ? { providerOptions: providerOptions as never } : {}),
    onError: ({ error }) => {
      if (!hasCapturedError) {
        hasCapturedError = true;
        capturedError = error;
      }
    },
    onFinish: ({ totalUsage }) => {
      turnUsage = totalUsage;
      if (totalUsage?.inputTokens !== undefined) {
        const cachedTokens = totalUsage.inputTokenDetails?.cacheReadTokens;
        if (typeof cachedTokens === "number") {
          const postMetrics = measureTurnPrefix({
            userId,
            conversationId,
            system,
            tools: activeToolSubset(),
            modelMessages: finalMessages,
            cacheReadInputTokens: cachedTokens,
            nowMs: input.nowMs,
          });
          if (postMetrics.cacheBreakWarning) {
            log.info("[agent-chat] cache_read_drop_detected", {
              conversationId,
              cachedTokens,
              systemHash: postMetrics.systemHash,
              toolsHash: postMetrics.toolsHash,
            });
          }
        }
      }
    },
  });

  const uiStream = streamResult.toUIMessageStream({
    sendReasoning: true,
    generateMessageId: () => messageId,
    ...(input.messageMetadata
      ? { messageMetadata: () => input.messageMetadata }
      : {}),
    onError: (error) => (error instanceof Error ? error.message : String(error ?? "")),
  });

  let paused = false;
  let answerChars = 0;
  let steps = 0;
  let stepToolOrder: string[] = [];
  let nextFlushIdx = 0;
  const bufferedToolOutputs = new Map<string, UIMessageChunk>();
  const reasoningStartedAt = new Map<string, number>();
  const toolInputStartedAt = new Map<string, number>();

  const withReasoningTiming = (
    chunk: Extract<UIMessageChunk, { type: "reasoning-start" | "reasoning-end" }>,
    values: Record<string, number>,
  ): UIMessageChunk => {
    const providerMetadata = (chunk.providerMetadata ?? {}) as Record<
      string,
      Record<string, unknown>
    >;
    return {
      ...chunk,
      providerMetadata: {
        ...providerMetadata,
        vocatrya: {
          ...(providerMetadata.vocatrya ?? {}),
          ...values,
        },
      },
    } as UIMessageChunk;
  };

  const withToolTiming = (
    chunk: Extract<
      UIMessageChunk,
      { type: "tool-input-available" | "tool-output-available" | "tool-output-error" }
    >,
    values: Record<string, unknown>,
  ): UIMessageChunk => {
    const toolMetadata = (chunk.toolMetadata ?? {}) as Record<string, unknown>;
    const prior =
      typeof toolMetadata.vocatrya === "object" && toolMetadata.vocatrya !== null
        ? (toolMetadata.vocatrya as Record<string, unknown>)
        : {};
    return {
      ...chunk,
      toolMetadata: {
        ...toolMetadata,
        vocatrya: { ...prior, ...values },
      },
    } as UIMessageChunk;
  };

  const writePreviewAwareInputChunk = (
    chunk: Extract<UIMessageChunk, { type: "tool-input-available" }>,
    inputAvailableAtMs: number,
  ): UIMessageChunk => {
    const grounding = peekBeforeWriteVerificationForDisplay(chunk.toolCallId, chunk.input);
    const verifiedInput = grounding?.ok ? grounding.input : undefined;
    const writePreview = peekWriteDiffPreview(chunk.toolCallId, verifiedInput ?? chunk.input);
    const displayInput = writePreview?.input ?? verifiedInput ?? chunk.input;
    const displayChunk = displayInput === chunk.input ? chunk : { ...chunk, input: displayInput };
    const derivedEvidence = grounding?.ok && Object.keys(grounding.derivedEvidence).length > 0
      ? grounding.derivedEvidence
      : undefined;
    return withToolTiming(displayChunk, {
      inputAvailableAtMs,
      ...(writePreview?.fieldDiffs.length ? { fieldDiffs: writePreview.fieldDiffs } : {}),
      ...(writePreview?.originalVersions ? { originalVersions: writePreview.originalVersions } : {}),
      ...(writePreview?.target ? { writeTarget: writePreview.target } : {}),
      ...((writePreview as unknown as { createItems?: unknown } | undefined)?.createItems
        ? { createItems: (writePreview as unknown as { createItems: unknown }).createItems }
        : {}),
      ...(derivedEvidence ? { derivedEvidence } : {}),
    });
  };

  const timedChunk = (chunk: UIMessageChunk): UIMessageChunk => {
    const now = Date.now();
    if (chunk.type === "reasoning-start") {
      reasoningStartedAt.set(chunk.id, now);
      return withReasoningTiming(chunk, { startedAtMs: now });
    }
    if (chunk.type === "reasoning-end") {
      const startedAt = reasoningStartedAt.get(chunk.id);
      reasoningStartedAt.delete(chunk.id);
      return withReasoningTiming(chunk, {
        ...(startedAt ? { startedAtMs: startedAt } : {}),
        endedAtMs: now,
        ...(startedAt ? { durationMs: Math.max(0, now - startedAt) } : {}),
      });
    }
    if (chunk.type === "tool-input-available") {
      toolInputStartedAt.set(chunk.toolCallId, now);
      return writePreviewAwareInputChunk(chunk, now);
    }
    if (chunk.type === "tool-output-available" || chunk.type === "tool-output-error") {
      const startedAt = toolInputStartedAt.get(chunk.toolCallId);
      toolInputStartedAt.delete(chunk.toolCallId);
      return withToolTiming(chunk, {
        ...(startedAt ? { inputAvailableAtMs: startedAt } : {}),
        outputAtMs: now,
        ...(startedAt ? { durationMs: Math.max(0, now - startedAt) } : {}),
      });
    }
    return chunk;
  };

  const deferredDiffInputs = new Map<
    string,
    {
      chunk: Extract<UIMessageChunk, { type: "tool-input-available" }>;
      inputAvailableAtMs: number;
    }
  >();
  const flushDeferredDiffInput = (toolCallId: string): void => {
    const deferred = deferredDiffInputs.get(toolCallId);
    if (!deferred) return;
    deferredDiffInputs.delete(toolCallId);
    writer.write(writePreviewAwareInputChunk(deferred.chunk, deferred.inputAvailableAtMs));
  };
  const flushAllDeferredDiffInputs = (): void => {
    for (const toolCallId of [...deferredDiffInputs.keys()]) {
      flushDeferredDiffInput(toolCallId);
    }
  };

  const flushOrderedToolOutputs = (flushAll = false) => {
    while (nextFlushIdx < stepToolOrder.length) {
      const id = stepToolOrder[nextFlushIdx]!;
      const queued = bufferedToolOutputs.get(id);
      if (!queued) break;
      bufferedToolOutputs.delete(id);
      writer.write(queued);
      nextFlushIdx += 1;
    }
    if (flushAll && bufferedToolOutputs.size > 0) {
      for (const queued of bufferedToolOutputs.values()) {
        writer.write(queued);
      }
      bufferedToolOutputs.clear();
    }
  };

  try {
    for await (const chunk of uiStream) {
      if (signal.aborted) {
        throw Object.assign(new Error("Execution aborted"), { name: "AbortError" });
      }
      if (chunk.type === "error" && hasCapturedError) {
        continue;
      }
      if (chunk.type === "start-step") {
        flushAllDeferredDiffInputs();
        steps += 1;
        stepToolOrder = [];
        nextFlushIdx = 0;
        bufferedToolOutputs.clear();
      } else if (chunk.type === "tool-input-available") {
        stepToolOrder.push(chunk.toolCallId);
        if (PRE_APPROVAL_DIFF_TOOLS.has(chunk.toolName)) {
          const inputAvailableAtMs = Date.now();
          toolInputStartedAt.set(chunk.toolCallId, inputAvailableAtMs);
          deferredDiffInputs.set(chunk.toolCallId, { chunk, inputAvailableAtMs });
          continue;
        }
      } else if (
        chunk.type === "tool-output-available" ||
        chunk.type === "tool-output-error" ||
        chunk.type === "tool-output-denied"
      ) {
        flushDeferredDiffInput(chunk.toolCallId);
        if (stepToolOrder.includes(chunk.toolCallId)) {
          // Stamp timing at arrival: the ordering buffer may hold a finished
          // concurrent tool while an earlier sibling still runs, and flush-time
          // stamping would inflate its duration by that wait.
          bufferedToolOutputs.set(chunk.toolCallId, timedChunk(chunk));
          flushOrderedToolOutputs(false);
          continue;
        }
      } else if (chunk.type === "finish-step") {
        flushAllDeferredDiffInputs();
        flushOrderedToolOutputs(true);
      } else if (chunk.type === "finish" || chunk.type === "error") {
        flushAllDeferredDiffInputs();
      } else if (chunk.type === "text-delta") {
        answerChars += chunk.delta.length;
      } else if (chunk.type === "tool-approval-request") {
        flushDeferredDiffInput(chunk.toolCallId);
        paused = true;
      }
      writer.write(timedChunk(chunk));
    }
    flushAllDeferredDiffInputs();
  } catch (error) {
    if (!hasCapturedError) {
      hasCapturedError = true;
      capturedError = error;
    }
  }

  if (hasCapturedError) {
    if (isToolsUnsupportedError(capturedError)) {
      if (
        capturedError instanceof AIBusinessError &&
        capturedError.code === AI_BUSINESS_ERROR_CODES.TOOLS_NOT_SUPPORTED
      ) {
        throw capturedError;
      }
      throw new AIBusinessError(
        AI_BUSINESS_ERROR_CODES.TOOLS_NOT_SUPPORTED,
        "The selected model does not support native tool calling",
      );
    }
    throw capturedError;
  }

  // AWR-S3 two-phase delivery: the assembled receipt tail has now completed
  // one real model request without an upstream/abort error. An approval pause
  // still proves that request was submitted and consumed, so it is delivered;
  // errors, aborts and marker-write failure leave the batch eligible to resend.
  if (conversationId && turnTail.proposalReceipts.length > 0) {
    await markOperationProposalReceiptsDelivered({
      userId,
      conversationId,
      path: "api",
      receipts: turnTail.proposalReceipts,
    }).catch(() => false);
  }

  if (!paused && built.pointerKey) {
    rememberPagePointer(conversationId, built.pointerKey);
  }

  return {
    paused,
    answerChars,
    steps,
    contextSize: built.contextSize,
    pagePointerKey: built.pointerKey,
    prefixMetrics,
    usage: turnUsage,
  };
}
