import "server-only";

import type { LanguageModel } from "ai";
import type {
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3FilePart,
  LanguageModelV3FinishReason,
  LanguageModelV3Prompt,
  LanguageModelV3StreamPart,
  LanguageModelV3ToolResultOutput,
  LanguageModelV3Usage,
} from "@ai-sdk/provider";
import { AI_BUSINESS_ERROR_CODES, AIBusinessError } from "@/lib/ai/connections";
import {
  executeManagedChatStream,
  executeManagedText,
  type ManagedDispatchInput,
} from "@/lib/ai/managed-dispatch";
import type {
  ManagedChatMessage,
  ManagedStreamEvent,
  ManagedToolChoice,
  ManagedToolDefinition,
  ManagedUserMessageContentPart,
} from "@/lib/ai/managed-contract";
import { HostedManagedClient } from "@/lib/ai/managed-client";
import type { StreamExecutionDeps } from "@/lib/ai/streaming-execution";
import type { ManagedTurnContext } from "./managedTurnTypes";

/**
 * Managed-gateway LanguageModel adapter.
 *
 * Unlike the account-CLI adapter this never flattens model history into a
 * transcript string. AI SDK v3 messages are projected onto the hosted
 * OpenAI-compatible `messages[]` contract, tool schemas stay structured, and
 * each real upstream model step receives its own durable invocation key.
 */
export type ManagedLanguageModelOptions = {
  userId: string;
  connectionId: string;
  modelName: string;
  timeoutMs?: number;
  managed: ManagedTurnContext;
  deps?: StreamExecutionDeps;
};

function emptyUsage(inputTokens?: number, outputTokens?: number): LanguageModelV3Usage {
  return {
    inputTokens: {
      total: inputTokens,
      noCache: inputTokens,
      cacheRead: undefined,
      cacheWrite: undefined,
    },
    outputTokens: {
      total: outputTokens,
      text: outputTokens,
      reasoning: undefined,
    },
  };
}

function finishReasonOf(raw: string | null | undefined, hasToolCalls: boolean): LanguageModelV3FinishReason {
  if (hasToolCalls) return { unified: "tool-calls", raw: raw ?? undefined };
  switch (raw) {
    case "stop":
      return { unified: "stop", raw };
    case "length":
      return { unified: "length", raw };
    case "content_filter":
      return { unified: "content-filter", raw };
    case "tool_calls":
    case "function_call":
      return { unified: "tool-calls", raw };
    default:
      return { unified: raw == null ? "stop" : "other", raw: raw ?? undefined };
  }
}

function base64Of(data: Uint8Array): string {
  return Buffer.from(data).toString("base64");
}

function dataUrlOf(data: Uint8Array | string | URL, mediaType: string): string {
  if (data instanceof URL) return data.toString();
  if (typeof data === "string") {
    if (data.startsWith("data:") || /^https?:\/\//i.test(data)) return data;
    return `data:${mediaType};base64,${data}`;
  }
  return `data:${mediaType};base64,${base64Of(data)}`;
}

function audioBase64Of(data: Uint8Array | string | URL): string {
  if (data instanceof URL) {
    throw new AIBusinessError("CAPABILITY_UNSUPPORTED", "Managed audio inputs must be inline data");
  }
  if (typeof data === "string") {
    if (/^https?:\/\//i.test(data)) {
      throw new AIBusinessError("CAPABILITY_UNSUPPORTED", "Managed audio inputs must be inline data");
    }
    const comma = data.indexOf(",");
    return data.startsWith("data:") && comma >= 0 ? data.slice(comma + 1) : data;
  }
  return base64Of(data);
}

function audioFormatOf(mediaType: string): string {
  switch (mediaType) {
    case "audio/mpeg": return "mp3";
    case "audio/wav": return "wav";
    case "audio/ogg": return "ogg";
    case "audio/flac": return "flac";
    case "audio/aac": return "aac";
    case "audio/mp4": return "m4a";
    case "audio/webm": return "webm";
    default: return "mp3";
  }
}

function filePartContent(part: LanguageModelV3FilePart, index: number): ManagedUserMessageContentPart {
  const mediaType = part.mediaType === "image/*" ? "image/jpeg" : part.mediaType;
  if (mediaType.startsWith("image/")) {
    return { type: "image_url", image_url: { url: dataUrlOf(part.data, mediaType) } };
  }
  if (mediaType.startsWith("audio/")) {
    return {
      type: "input_audio",
      input_audio: { data: audioBase64Of(part.data), format: audioFormatOf(mediaType) },
    };
  }
  if (mediaType.startsWith("video/")) {
    return { type: "video_url", video_url: { url: dataUrlOf(part.data, mediaType) } };
  }
  if (mediaType === "application/pdf") {
    return {
      type: "file",
      file: {
        filename: part.filename ?? `part-${index}.pdf`,
        file_data: dataUrlOf(part.data, mediaType),
      },
    };
  }
  throw new AIBusinessError(
    "CAPABILITY_UNSUPPORTED",
    `Managed gateway does not support file part media type ${part.mediaType}`,
  );
}

function stringifyToolOutputValue(value: unknown): string {
  return JSON.stringify(value) ?? "null";
}

function toolOutputText(output: LanguageModelV3ToolResultOutput): string {
  switch (output.type) {
    case "text":
    case "error-text":
      return output.value;
    case "execution-denied":
      return output.reason ?? "Tool execution denied.";
    case "content":
    case "json":
    case "error-json":
      return stringifyToolOutputValue(output.value);
  }
}

function managedMessagesFromPrompt(prompt: LanguageModelV3Prompt): ManagedChatMessage[] {
  const messages: ManagedChatMessage[] = [];
  for (const message of prompt) {
    switch (message.role) {
      case "system":
        messages.push({ role: "system", content: message.content });
        break;
      case "user": {
        const semanticParts = message.content.filter(part => part.type !== "text" || part.text.trim().length > 0);
        const contentParts = semanticParts.length > 0 ? semanticParts : message.content;
        if (contentParts.length === 1 && contentParts[0]?.type === "text") {
          messages.push({ role: "user", content: contentParts[0].text });
          break;
        }
        messages.push({
          role: "user",
          content: contentParts.map((part, index) => {
            if (part.type === "text") return { type: "text" as const, text: part.text };
            return filePartContent(part, index);
          }),
        });
        break;
      }
      case "assistant": {
        let text = "";
        let reasoning = "";
        const toolCalls: NonNullable<Extract<ManagedChatMessage, { role: "assistant" }>["tool_calls"]> = [];
        for (const part of message.content) {
          if (part.type === "text") {
            text += part.text;
          } else if (part.type === "reasoning") {
            reasoning += part.text;
          } else if (part.type === "tool-call") {
            toolCalls.push({
              id: part.toolCallId,
              type: "function",
              function: {
                name: part.toolName,
                arguments: JSON.stringify(part.input ?? {}) ?? "{}",
              },
            });
          }
        }
        messages.push({
          role: "assistant",
          content: text,
          ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
          ...(reasoning ? { reasoning_content: reasoning } : {}),
        });
        break;
      }
      case "tool": {
        for (const part of message.content) {
          if (part.type === "tool-approval-response") continue;
          messages.push({
            role: "tool",
            tool_call_id: part.toolCallId,
            content: toolOutputText(part.output),
          });
        }
        break;
      }
    }
  }
  return messages;
}

function managedToolsFromCallOptions(options: LanguageModelV3CallOptions): ManagedToolDefinition[] | undefined {
  if (!options.tools?.length) return undefined;
  const tools = [...options.tools].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return tools.map((tool) => {
    if (tool.type !== "function") {
      throw new AIBusinessError(
        "CAPABILITY_UNSUPPORTED",
        "Managed gateway supports client-side function tools only",
      );
    }
    if (!tool.inputSchema || typeof tool.inputSchema !== "object" || Array.isArray(tool.inputSchema)) {
      throw new AIBusinessError("CAPABILITY_UNSUPPORTED", `Managed tool ${tool.name} has no object input schema`);
    }
    return {
      type: "function" as const,
      function: {
        name: tool.name,
        ...(tool.description ? { description: tool.description } : {}),
        parameters: tool.inputSchema as Record<string, unknown>,
        ...(tool.strict !== undefined ? { strict: tool.strict } : {}),
      },
    };
  });
}

function managedToolChoice(choice: LanguageModelV3CallOptions["toolChoice"]): ManagedToolChoice | undefined {
  if (!choice) return undefined;
  if (choice.type === "tool") return { type: "function", function: { name: choice.toolName } };
  return choice.type;
}

function managedErrorWithAttribution(error: unknown, modelName: string, connectionId: string): unknown {
  if (error instanceof AIBusinessError && error.code === AI_BUSINESS_ERROR_CODES.TOOLS_NOT_SUPPORTED) {
    return new AIBusinessError(
      AI_BUSINESS_ERROR_CODES.TOOLS_NOT_SUPPORTED,
      `Managed AI / model ${modelName} does not support tools`,
      error.receipt,
      { connectionProvider: "VOCATRYA", connectionId, model: modelName },
    );
  }
  return error;
}

export function createManagedLanguageModel({
  userId,
  connectionId,
  modelName,
  timeoutMs,
  managed,
  deps,
}: ManagedLanguageModelOptions): LanguageModel {
  const client = deps?.managedClient ?? new HostedManagedClient();
  // Top-level model steps are numbered in the exact order the AI SDK invokes
  // this adapter. Nested generations carry a durable toolCallId instead and do
  // not consume the turn-step sequence.
  let nextTurnStepIndex = 0;

  const identity = (options: LanguageModelV3CallOptions) => {
    const vocatrya = options.providerOptions?.vocatrya as
      | { toolCallId?: unknown; turnMessageId?: unknown }
      | undefined;
    const base = {
      managedAiProvenance: managed.provenance,
      managedResource: {
        business: "CAREER_DIALOGUE" as const,
        resourceKey: managed.resourceKey,
      },
      operationId: managed.operationId,
    };
    const toolCallId = vocatrya?.toolCallId;
    if (typeof toolCallId === "string" && toolCallId.trim().length > 0) {
      return {
        ...base,
        invocationKey: `${managed.operationId}:nested:${toolCallId}:0`,
      };
    }
    const turnMessageId = vocatrya?.turnMessageId;
    if (typeof turnMessageId === "string" && turnMessageId.trim().length > 0) {
      const stepIndex = nextTurnStepIndex;
      nextTurnStepIndex += 1;
      return {
        ...base,
        invocationKey: `${managed.operationId}:turn:${turnMessageId}:step:${stepIndex}`,
      };
    }
    throw new AIBusinessError(
      "INVOCATION_ID_REQUIRED",
      "Managed calls require a durable tool call or turn identity",
    );
  };

  const dispatchInput = (options: LanguageModelV3CallOptions): ManagedDispatchInput => {
    const messages = managedMessagesFromPrompt(options.prompt);
    const tools = managedToolsFromCallOptions(options);
    const toolChoice = managedToolChoice(options.toolChoice);
    return {
      userId,
      model: modelName,
      messages,
      ...(tools?.length ? { tools } : {}),
      ...(toolChoice ? { toolChoice } : {}),
      timeoutMs,
      signal: options.abortSignal,
      ...identity(options),
    };
  };

  const adapter: LanguageModelV3 = {
    specificationVersion: "v3",
    provider: "vocatrya.managed",
    modelId: modelName,
    supportedUrls: {},

    async doGenerate(options) {
      const input = dispatchInput(options);
      try {
        const result = await executeManagedText(input, client);
        const content = [] as Array<
          | { type: "text"; text: string }
          | { type: "reasoning"; text: string }
          | { type: "tool-call"; toolCallId: string; toolName: string; input: string }
        >;
        if (result.reasoning) content.push({ type: "reasoning", text: result.reasoning });
        if (result.text.length > 0) content.push({ type: "text", text: result.text });
        for (const call of result.toolCalls ?? []) {
          content.push({
            type: "tool-call",
            toolCallId: call.id,
            toolName: call.function.name,
            input: call.function.arguments,
          });
        }
        return {
          content,
          finishReason: finishReasonOf(result.stopReason, !!result.toolCalls?.length),
          usage: emptyUsage(result.inputTokens, result.outputTokens),
          warnings: [],
        };
      } catch (error) {
        throw managedErrorWithAttribution(error, modelName, connectionId);
      }
    },

    async doStream(options) {
      const input = dispatchInput(options);
      const stream = new ReadableStream<LanguageModelV3StreamPart>({
        async start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          let terminal = false;
          let openTextId: string | null = null;
          let nextTextIndex = 1;
          const toolCalls: Extract<ManagedStreamEvent, { type: "tool-call" }>[] = [];
          let reasoningId: string | null = null;
          let nextReasoningIndex = 1;
          const closeReasoning = () => {
            if (!reasoningId) return;
            controller.enqueue({ type: "reasoning-end", id: reasoningId });
            reasoningId = null;
          };
          const closeText = () => {
            if (!openTextId) return;
            controller.enqueue({ type: "text-end", id: openTextId });
            openTextId = null;
          };
          try {
            for await (const event of executeManagedChatStream(input, client)) {
              if (terminal) break;
              switch (event.type) {
                case "reasoning-delta":
                  closeText();
                  if (!reasoningId) {
                    reasoningId = `managed-reasoning-${nextReasoningIndex++}`;
                    controller.enqueue({ type: "reasoning-start", id: reasoningId });
                  }
                  controller.enqueue({ type: "reasoning-delta", id: reasoningId, delta: event.delta });
                  break;
                case "text-delta": {
                  closeReasoning();
                  if (!openTextId) {
                    openTextId = `managed-text-${nextTextIndex}`;
                    nextTextIndex += 1;
                    controller.enqueue({ type: "text-start", id: openTextId });
                  }
                  controller.enqueue({ type: "text-delta", id: openTextId, delta: event.delta });
                  break;
                }
                case "tool-input-start":
                  closeReasoning();
                  closeText();
                  controller.enqueue({ type: "tool-input-start", id: event.toolCallId, toolName: event.toolName });
                  break;
                case "tool-input-delta":
                  controller.enqueue({ type: "tool-input-delta", id: event.toolCallId, delta: event.delta });
                  break;
                case "tool-input-end":
                  controller.enqueue({ type: "tool-input-end", id: event.toolCallId });
                  break;
                case "tool-call":
                  toolCalls.push(event);
                  break;
                case "completed":
                  terminal = true;
                  closeReasoning();
                  closeText();
                  for (const call of toolCalls) controller.enqueue(call);
                  controller.enqueue({
                    type: "finish",
                    finishReason: finishReasonOf(event.stopReason, toolCalls.length > 0),
                    usage: emptyUsage(event.inputTokens, event.outputTokens),
                  });
                  controller.close();
                  break;
              }
            }
            if (!terminal) {
              try {
                controller.error(new Error("Managed stream ended before completion"));
              } catch {
                // Consumer already cancelled.
              }
            }
          } catch (error) {
            if (!terminal) {
              try {
                controller.error(managedErrorWithAttribution(error, modelName, connectionId));
              } catch {
                // Consumer already cancelled.
              }
            }
          }
        },
      });
      return { stream, warnings: [] };
    },
  };

  return adapter as LanguageModel;
}
