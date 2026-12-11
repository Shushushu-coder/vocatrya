import { MANAGED_MAX_MESSAGE_TEXT_CHARS, ManagedError, type ManagedInvocation, type ManagedStreamEvent, type ManagedTextResult, type ManagedToolCall } from "../../../src/lib/ai/managed-contract";
import { provenance, type ManagedAiBinding } from "./store";

export const VERIFIED_GATEWAY_CAPABILITIES = { text: true, streaming: true, structuredOutput: true, tools: true };
export interface GatewayConfig { baseUrl: string; apiKey: string; timeoutMs?: number; allowLoopbackForTests?: boolean }
type GatewayPayload = {
  model?: unknown;
  choices?: {
    message?: { content?: unknown; tool_calls?: unknown; reasoning_content?: unknown };
    delta?: { content?: unknown; tool_calls?: unknown; reasoning_content?: unknown };
    finish_reason?: unknown;
  }[];
  usage?: { prompt_tokens?: unknown; completion_tokens?: unknown };
  error?: unknown;
};

/**
 * Hosted-local settlement disposition. Not part of the public wire contract:
 * the admission layer uses it to decide RELEASED / COMMITTED / UNKNOWN.
 * RELEASED  — the gateway definitively rejected before generation.
 * COMMITTED — the gateway executed and the response is unusable/invalid.
 * UNKNOWN   — dispatch state cannot be confirmed (network/timeout/5xx).
 */
export type GatewayDisposition = "RELEASED" | "COMMITTED" | "UNKNOWN";
export class GatewayFailure extends ManagedError {
  constructor(code: ManagedError["code"], public readonly disposition: GatewayDisposition) { super(code); this.name = "GatewayFailure"; }
}

/** Generic HTTP statuses (400/401/403/408/409/425/429 included) do not
 * prove rejection before generation. Only adapter-controlled dispatch facts do. */
export function classifyGatewaySettlementRisk(facts: { dispatched: boolean; generated?: boolean }): GatewayDisposition {
  if (facts.generated) return "COMMITTED";
  return facts.dispatched ? "UNKNOWN" : "RELEASED";
}

type PendingToolCall = {
  id: string;
  toolName: string;
  arguments: string;
};

const MAX_TOOL_CALLS = 32;
const MAX_TOOL_ARGUMENT_CHARS = 256 * 1024;
const TOOLS_UNSUPPORTED_RE = /does not support tools|does not support tool use|tool (use|calling|calls)? (is )?(not supported|unsupported)|no endpoints found that support tool use|function calling (is )?(not supported|unsupported)|tools are not supported/i;

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function indicatesToolsUnsupported(raw: string): boolean {
  return TOOLS_UNSUPPORTED_RE.test(raw);
}

function usageNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function boundedString(value: unknown, max: number): string | undefined {
  return typeof value === "string" && value.length <= max ? value : undefined;
}

function parseCompleteToolCalls(raw: unknown): ManagedToolCall[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > MAX_TOOL_CALLS) throw new GatewayFailure("GATEWAY_RESPONSE", "COMMITTED");
  const parsed: ManagedToolCall[] = [];
  for (const item of raw) {
    if (!isObject(item) || item.type !== "function" || !isObject(item.function)) throw new GatewayFailure("GATEWAY_RESPONSE", "COMMITTED");
    const id = boundedString(item.id, 256);
    const name = boundedString(item.function.name, 128);
    const args = boundedString(item.function.arguments, MAX_TOOL_ARGUMENT_CHARS);
    if (!id || !name || args === undefined) throw new GatewayFailure("GATEWAY_RESPONSE", "COMMITTED");
    parsed.push({ id, type: "function", function: { name, arguments: args } });
  }
  return parsed;
}

async function readErrorSnippet(response: Response, limit = 16 * 1024): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  let size = 0;
  const chunks: Uint8Array[] = [];
  try {
    while (size < limit) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      chunks.push(chunk.value);
      if (size >= limit) break;
    }
    return Buffer.concat(chunks).toString("utf8");
  } catch {
    return "";
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export class ManagedGatewayRuntime {
  private readonly url: string;
  constructor(private readonly config: GatewayConfig, private readonly fetchImpl: typeof fetch = fetch) {
    const url = new URL(config.baseUrl);
    if ((url.protocol !== "https:" && !(config.allowLoopbackForTests && url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))) || url.username || url.password || url.search || url.hash || !config.apiKey.trim()) throw new Error("Invalid hosted gateway configuration");
    this.url = `${url.toString().replace(/\/$/, "")}/chat/completions`;
  }
  private actualModel(payload: GatewayPayload, binding: ManagedAiBinding): void {
    if (typeof payload.model !== "string" || ![binding.upstreamModelId, ...binding.allowedModelAliases].includes(payload.model)) throw new GatewayFailure("GATEWAY_RESPONSE", "COMMITTED");
  }
  private async request(binding: ManagedAiBinding, input: ManagedInvocation, stream: boolean, signal: AbortSignal): Promise<Response> {
    if (signal.aborted) throw new GatewayFailure("GATEWAY_NETWORK", classifyGatewaySettlementRisk({ dispatched: false }));
    try {
      const messages = input.messages ?? [{ role: "user", content: buildGatewayUserContent(input) }];
      const response = await this.fetchImpl(this.url, {
        method: "POST", redirect: "error", signal,
        headers: { "content-type": "application/json", authorization: `Bearer ${this.config.apiKey}` },
        // REAL_PROVIDER_VERIFICATION_PENDING: Qingyun support for stream_options.include_usage is unverified.
        body: JSON.stringify({
          model: binding.upstreamModelId,
          messages,
          stream,
          ...(stream ? { stream_options: { include_usage: true } } : {}),
          max_tokens: binding.maxOutputTokens,
          ...(input.tools?.length ? { tools: input.tools, ...(input.toolChoice ? { tool_choice: input.toolChoice } : {}) } : {}),
        }),
      });
      if (!response.ok) {
        const errorSnippet = await readErrorSnippet(response);
        const status = response.status;
        if (
          input.tools?.length &&
          [400, 404, 422].includes(status) &&
          indicatesToolsUnsupported(errorSnippet)
        ) {
          // An authoritative tool-capability rejection happens before token
          // generation; unlike a generic 400 it is safe to release the hold.
          throw new GatewayFailure("TOOLS_NOT_SUPPORTED", "RELEASED");
        }
        if (status === 401 || status === 403) throw new GatewayFailure("GATEWAY_AUTH", classifyGatewaySettlementRisk({ dispatched: true }));
        if (status === 429) throw new GatewayFailure("GATEWAY_RATE_LIMIT", classifyGatewaySettlementRisk({ dispatched: true }));
        throw new GatewayFailure("GATEWAY_RESPONSE", classifyGatewaySettlementRisk({ dispatched: true }));
      }
      return response;
    } catch (error) { throw this.normalize(error, signal); }
  }
  private normalize(error: unknown, signal: AbortSignal): GatewayFailure {
    if (error instanceof GatewayFailure) return error;
    if (signal.aborted) return new GatewayFailure(signal.reason?.name === "TimeoutError" ? "GATEWAY_TIMEOUT" : "GATEWAY_NETWORK", "UNKNOWN");
    return new GatewayFailure("GATEWAY_NETWORK", "UNKNOWN");
  }
  async generateText(binding: ManagedAiBinding, input: ManagedInvocation, signal?: AbortSignal): Promise<ManagedTextResult> {
    const combined = AbortSignal.any([AbortSignal.timeout(this.config.timeoutMs ?? 120_000), ...(signal ? [signal] : [])]);
    try {
      const response = await this.request(binding, input, false, combined);
      const raw = await readBounded(response, 4 * 1024 * 1024);
      let payload: GatewayPayload;
      try { payload = JSON.parse(raw); } catch { throw new GatewayFailure("GATEWAY_RESPONSE", "COMMITTED"); }
      if (!payload || typeof payload !== "object") throw new GatewayFailure("GATEWAY_RESPONSE", "COMMITTED");
      this.actualModel(payload, binding);
      if (!Array.isArray(payload.choices) || payload.choices.length !== 1) throw new GatewayFailure("GATEWAY_RESPONSE", "COMMITTED");
      const choice = payload.choices?.[0];
      const message = choice?.message;
      if (!message || typeof choice.finish_reason !== "string") throw new GatewayFailure("GATEWAY_RESPONSE", "COMMITTED");
      const toolCalls = parseCompleteToolCalls(message.tool_calls);
      const reasoning = input.returnReasoning ? message.reasoning_content : undefined;
      if (reasoning != null && (typeof reasoning !== "string" || reasoning.length > MANAGED_MAX_MESSAGE_TEXT_CHARS)) throw new GatewayFailure("GATEWAY_RESPONSE", "COMMITTED");
      if (typeof message.content !== "string" && !(message.content == null && toolCalls?.length)) throw new GatewayFailure("GATEWAY_RESPONSE", "COMMITTED");
      const text = typeof message.content === "string" ? message.content : "";
      return { text, model: binding.modelKey, provenance: provenance(binding),
        structuredStrategy: input.structuredOutput ? "PROMPT_AND_VALIDATE" : null, stopReason: choice.finish_reason,
        inputTokens: usageNumber(payload.usage?.prompt_tokens), outputTokens: usageNumber(payload.usage?.completion_tokens),
        ...(toolCalls?.length ? { toolCalls } : {}),
        ...(reasoning ? { reasoning } : {}) };
    } catch (error) { throw this.normalize(error, combined); }
  }
  generateStructured(binding: ManagedAiBinding, input: ManagedInvocation, signal?: AbortSignal): Promise<ManagedTextResult> {
    // Existing application validator owns schema prompting, parsing and one repair.
    return this.generateText(binding, input, signal);
  }
  async *streamText(binding: ManagedAiBinding, input: ManagedInvocation, signal?: AbortSignal): AsyncGenerator<ManagedStreamEvent> {
    const controller = new AbortController();
    const combined = AbortSignal.any([controller.signal, AbortSignal.timeout(this.config.timeoutMs ?? 120_000), ...(signal ? [signal] : [])]);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const response = await this.request(binding, input, true, combined);
      if (!response.headers.get("content-type")?.includes("text/event-stream") || !response.body) throw new GatewayFailure("GATEWAY_RESPONSE", "COMMITTED");
      reader = response.body.getReader();
      const decoder = new TextDecoder("utf-8", { fatal: true });
      let buffer = "", finished = false, total = 0;
      let stopReason: string | undefined;
      let streamUsage: { inputTokens: number; outputTokens: number } | undefined;
      let generated = false;
      let reasoningChars = 0;
      const toolCalls = new Map<number, PendingToolCall>();
      const finishToolInputs = function* (): Generator<ManagedStreamEvent> {
        for (const [, call] of [...toolCalls.entries()].sort(([a], [b]) => a - b)) {
          yield { type: "tool-input-end", toolCallId: call.id };
          yield { type: "tool-call", toolCallId: call.id, toolName: call.toolName, input: call.arguments };
        }
      };
      while (true) {
        const chunk = await reader.read();
        if (combined.aborted) throw this.normalize(null, combined);
        if (chunk.done) throw new GatewayFailure("GATEWAY_RESPONSE", "COMMITTED");
        total += chunk.value.byteLength;
        if (total > 4 * 1024 * 1024) throw new GatewayFailure("GATEWAY_RESPONSE", "COMMITTED");
        try { buffer += decoder.decode(chunk.value, { stream: true }); } catch { throw new GatewayFailure("GATEWAY_RESPONSE", "COMMITTED"); }
        let match: RegExpExecArray | null;
        while ((match = /\r?\n\r?\n/.exec(buffer))) {
          if (combined.aborted) throw this.normalize(null, combined);
          const frame = buffer.slice(0, match.index); buffer = buffer.slice(match.index + match[0].length);
          const data = frame.split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
          if (!data) continue;
          if (data === "[DONE]") {
            if (!finished || buffer.trim()) throw new GatewayFailure("GATEWAY_RESPONSE", "COMMITTED");
            yield* finishToolInputs();
            yield { type: "completed", model: binding.modelKey, provenance: provenance(binding), stopReason, ...streamUsage };
            return;
          }
          let payload: GatewayPayload;
          try { payload = JSON.parse(data); } catch { throw new GatewayFailure("GATEWAY_RESPONSE", "COMMITTED"); }
          if (!payload || typeof payload !== "object") throw new GatewayFailure("GATEWAY_RESPONSE", "COMMITTED");
          if (payload.error != null) {
            const serialized = JSON.stringify(payload.error);
            if (input.tools?.length && !generated && indicatesToolsUnsupported(serialized)) {
              throw new GatewayFailure("TOOLS_NOT_SUPPORTED", "RELEASED");
            }
            throw new GatewayFailure("GATEWAY_RESPONSE", generated ? "COMMITTED" : "UNKNOWN");
          }
          this.actualModel(payload, binding);
          // Upstream may carry total usage on the terminal content chunk (exactly one
          // choice, non-null finish_reason, no new content); an OpenAI-style
          // usage-only choices:[] frame is equally valid after finish, before DONE.
          // Usage may appear at most once; any other placement fails closed.
          // Accepted SSE usage shapes: REAL_PROVIDER_VERIFICATION_PENDING (Qingyun).
          let frameUsage: { inputTokens: number; outputTokens: number } | undefined;
          if (payload.usage != null) {
            const inputTokens = usageNumber(payload.usage.prompt_tokens);
            const outputTokens = usageNumber(payload.usage.completion_tokens);
            if (inputTokens === undefined || outputTokens === undefined || streamUsage) throw new GatewayFailure("GATEWAY_RESPONSE", "COMMITTED");
            frameUsage = { inputTokens, outputTokens };
          }
          if (Array.isArray(payload.choices) && payload.choices.length === 0) {
            if (!finished || !frameUsage) throw new GatewayFailure("GATEWAY_RESPONSE", "COMMITTED");
            streamUsage = frameUsage;
            continue;
          }
          if (!Array.isArray(payload.choices) || payload.choices.length !== 1) throw new GatewayFailure("GATEWAY_RESPONSE", "COMMITTED");
          const choice = payload.choices?.[0];
          if (!choice || !choice.delta || typeof choice.delta !== "object" || (choice.delta.content != null && typeof choice.delta.content !== "string")) throw new GatewayFailure("GATEWAY_RESPONSE", "COMMITTED");
          if (finished) throw new GatewayFailure("GATEWAY_RESPONSE", "COMMITTED");
          if (frameUsage && choice.finish_reason == null) throw new GatewayFailure("GATEWAY_RESPONSE", "COMMITTED");
          const reasoning = input.returnReasoning ? choice.delta.reasoning_content : undefined;
          if (typeof choice.delta.reasoning_content === "string" && choice.delta.reasoning_content) generated = true;
          if (reasoning != null && typeof reasoning !== "string") throw new GatewayFailure("GATEWAY_RESPONSE", "COMMITTED");
          if (reasoning) {
            reasoningChars += reasoning.length;
            if (reasoningChars > MANAGED_MAX_MESSAGE_TEXT_CHARS) throw new GatewayFailure("GATEWAY_RESPONSE", "COMMITTED");
            yield { type: "reasoning-delta", delta: reasoning };
          }
          if (choice.delta.content) {
            generated = true;
            yield { type: "text-delta", delta: choice.delta.content as string };
          }
          if (choice.delta.tool_calls != null) {
            if (!Array.isArray(choice.delta.tool_calls) || choice.delta.tool_calls.length > MAX_TOOL_CALLS) throw new GatewayFailure("GATEWAY_RESPONSE", "COMMITTED");
            for (const item of choice.delta.tool_calls) {
              if (!isObject(item) || !Number.isSafeInteger(item.index) || (item.index as number) < 0 || (item.index as number) >= MAX_TOOL_CALLS) throw new GatewayFailure("GATEWAY_RESPONSE", "COMMITTED");
              const index = item.index as number;
              const fn = item.function === undefined ? undefined : item.function;
              if (fn !== undefined && !isObject(fn)) throw new GatewayFailure("GATEWAY_RESPONSE", "COMMITTED");
              let pending = toolCalls.get(index);
              if (!pending) {
                if (item.type !== "function" || typeof item.id !== "string" || !item.id || item.id.length > 256 || typeof fn?.name !== "string" || !fn.name || fn.name.length > 128) {
                  throw new GatewayFailure("GATEWAY_RESPONSE", "COMMITTED");
                }
                pending = { id: item.id, toolName: fn.name, arguments: "" };
                toolCalls.set(index, pending);
                generated = true;
                yield { type: "tool-input-start", toolCallId: pending.id, toolName: pending.toolName };
              } else {
                if ((item.id != null && item.id !== pending.id) || (item.type != null && item.type !== "function") || (fn?.name != null && fn.name !== pending.toolName)) {
                  throw new GatewayFailure("GATEWAY_RESPONSE", "COMMITTED");
                }
              }
              if (fn?.arguments != null) {
                if (typeof fn.arguments !== "string") throw new GatewayFailure("GATEWAY_RESPONSE", "COMMITTED");
                pending.arguments += fn.arguments;
                if (pending.arguments.length > MAX_TOOL_ARGUMENT_CHARS) throw new GatewayFailure("GATEWAY_RESPONSE", "COMMITTED");
                if (fn.arguments.length > 0) yield { type: "tool-input-delta", toolCallId: pending.id, delta: fn.arguments };
              }
            }
          }
          if (choice.finish_reason != null) {
            if (typeof choice.finish_reason !== "string") throw new GatewayFailure("GATEWAY_RESPONSE", "COMMITTED");
            stopReason = choice.finish_reason;
            if ((stopReason === "tool_calls") !== (toolCalls.size > 0)) throw new GatewayFailure("GATEWAY_RESPONSE", "COMMITTED");
            finished = true;
          }
          if (frameUsage) streamUsage = frameUsage;
        }
        if (buffer.length > 256 * 1024) throw new GatewayFailure("GATEWAY_RESPONSE", "COMMITTED");
      }
    } catch (error) { throw this.normalize(error, combined); }
    finally { controller.abort(); await reader?.cancel().catch(() => undefined); reader?.releaseLock(); }
  }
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
function buildGatewayUserContent(input: ManagedInvocation): string | Record<string, unknown>[] {
  const prompt = input.prompt ?? "";
  if (!input.attachments?.length) return prompt;
  const parts: Record<string, unknown>[] = [{ type: "text", text: prompt }];
  for (const item of input.attachments) {
    if (item.type === "image") {
      parts.push({ type: "image_url", image_url: { url: item.dataUrl } });
    } else if (item.type === "audio") {
      const comma = item.dataUrl.indexOf(",");
      const data = comma >= 0 ? item.dataUrl.slice(comma + 1) : item.dataUrl;
      parts.push({ type: "input_audio", input_audio: { data, format: audioFormatOf(item.mediaType) } });
    } else if (item.type === "video") {
      parts.push({ type: "video_url", video_url: { url: item.dataUrl } });
    }
  }
  return parts;
}
async function readBounded(response: Response, limit: number): Promise<string> {
  if (!response.body) throw new GatewayFailure("GATEWAY_RESPONSE", "COMMITTED");
  const reader = response.body.getReader();
  let size = 0; const chunks: Uint8Array[] = [];
  try {
    while (true) { const chunk = await reader.read(); if (chunk.done) break; size += chunk.value.byteLength; if (size > limit) throw new GatewayFailure("GATEWAY_RESPONSE", "COMMITTED"); chunks.push(chunk.value); }
    try { return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)); } catch { throw new GatewayFailure("GATEWAY_RESPONSE", "COMMITTED"); }
  } finally { await reader.cancel().catch(() => undefined); reader.releaseLock(); }
}
