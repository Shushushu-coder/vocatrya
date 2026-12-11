import { createHash } from "node:crypto";
import {
  MANAGED_ADAPTER_REVISION,
  MANAGED_MAX_MESSAGE_TEXT_CHARS as MAX_MESSAGE_TEXT_CHARS,
  MANAGED_REASONING_HEADER,
  ManagedError,
  type ManagedChatMessage,
  type ManagedInvocation,
  type ManagedMediaAttachment,
  type ManagedStreamEvent,
  type ManagedToolCall,
  type ManagedToolChoice,
  type ManagedToolDefinition,
  type ManagedUserMessageContentPart,
} from "../../../src/lib/ai/managed-contract";
import { ModelCatalog, type ManagedModel } from "./catalog";
import { GatewayFailure, ManagedGatewayRuntime } from "./gateway";
import { HostedStore, provenance, type ManagedAiBinding } from "./store";
import { PlanAuthority } from "./plan";
import type { ManagedAiUsageRow, UsageReceipt } from "./types";

const DEFAULT_UNKNOWN_GRACE_MS = 60_000;
const MIN_UNKNOWN_GRACE_MS = 1_000;
const MAX_UNKNOWN_GRACE_MS = 3_600_000;
const MAX_MESSAGES = 512;
const MAX_TOOL_CALLS_PER_MESSAGE = 32;
const MAX_TOOLS = 128;
const MAX_TOOL_SCHEMA_BYTES = 64 * 1024;
const MAX_TOOL_SCHEMA_TOTAL_BYTES = 512 * 1024;
const MAX_MEDIA_CHARS = 28 * 1024 * 1024;
const MAX_STRUCTURED_MEDIA_PARTS = 8;
const DATA_URL_RE = /^data:[a-z]+\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/]+={0,2}$/;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

function record(raw: unknown, keys: string[]): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).some(key => !keys.includes(key))) throw new ManagedError("GATEWAY_RESPONSE");
  return raw as Record<string, unknown>;
}
function string(value: unknown, max = 256): string {
  if (typeof value !== "string" || !value.trim() || value.length > max) throw new ManagedError("GATEWAY_RESPONSE");
  return value;
}
function boundedText(value: unknown, max: number, allowEmpty = false): string {
  if (typeof value !== "string" || value.length > max || (!allowEmpty && !value.trim())) throw new ManagedError("GATEWAY_RESPONSE");
  return value;
}
function identityString(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.length > 256) throw new ManagedError("INVOCATION_ID_REQUIRED");
  return value;
}
function attemptIndex(value: unknown): number {
  if (value === undefined) return 0;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new ManagedError("INVOCATION_ID_REQUIRED");
  return value;
}
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`).join(",")}}`;
  return JSON.stringify(value);
}
function requestHash(input: ManagedInvocation, mode: string, binding: ManagedAiBinding): string {
  // Include every semantic input and frozen option actually sent upstream.
  return createHash("sha256").update(canonicalJson({ ...input, executionMode: mode,
    business: binding.business, resourceKey: binding.resourceKey,
    upstreamModelId: binding.upstreamModelId, maxOutputTokens: binding.maxOutputTokens })).digest("hex");
}
function replayResponse(existing: UsageReceipt): Response {
  if (existing.status === "UNKNOWN") return Response.json({ code: "INVOCATION_STATUS_UNKNOWN", executionState: "UNKNOWN",
    invocationKey: existing.invocationKey, status: existing.status, settlement: existing.settlement }, { status: 409 });
  const receipt = existing.status === "SUCCEEDED" ? "completed" : existing.status === "FAILED" ? "failed" : "in-progress";
  return Response.json({ executionState: receipt === "in-progress" ? "IN_PROGRESS" : "REPLAYED", receipt, invocationKey: existing.invocationKey, status: existing.status, settlement: existing.settlement });
}
function dispositionOf(error: unknown): "RELEASED" | "COMMITTED" | "UNKNOWN" {
  return error instanceof GatewayFailure ? error.disposition : "UNKNOWN";
}
function errorCategoryOf(error: unknown): string | null {
  return error instanceof ManagedError ? error.code : "UNKNOWN";
}

function jsonObject(value: unknown, maxBytes: number): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) || Buffer.byteLength(JSON.stringify(value)) > maxBytes) throw new ManagedError("GATEWAY_RESPONSE");
  return value as Record<string, unknown>;
}

function validateToolCall(raw: unknown): ManagedToolCall {
  const item = record(raw, ["id", "type", "function"]);
  if (item.type !== "function") throw new ManagedError("GATEWAY_RESPONSE");
  const fn = record(item.function, ["name", "arguments"]);
  return {
    id: string(item.id, 256),
    type: "function",
    function: {
      name: string(fn.name, 128),
      arguments: boundedText(fn.arguments, 256 * 1024, true),
    },
  };
}

function validateUrlOrDataUrl(value: unknown): string {
  const url = boundedText(value, MAX_MEDIA_CHARS);
  if (!DATA_URL_RE.test(url) && !/^https?:\/\//i.test(url)) throw new ManagedError("GATEWAY_RESPONSE");
  return url;
}

function validateUserContentPart(raw: unknown): ManagedUserMessageContentPart {
  const part = record(raw, ["type", "text", "image_url", "input_audio", "video_url", "file"]);
  switch (part.type) {
    case "text":
      return { type: "text", text: boundedText(part.text, MAX_MESSAGE_TEXT_CHARS) };
    case "image_url": {
      const image = record(part.image_url, ["url", "detail"]);
      return {
        type: "image_url",
        image_url: {
          url: validateUrlOrDataUrl(image.url),
          ...(image.detail !== undefined ? { detail: string(image.detail, 32) } : {}),
        },
      };
    }
    case "input_audio": {
      const audio = record(part.input_audio, ["data", "format"]);
      const data = boundedText(audio.data, MAX_MEDIA_CHARS);
      if (!BASE64_RE.test(data)) throw new ManagedError("GATEWAY_RESPONSE");
      return { type: "input_audio", input_audio: { data, format: string(audio.format, 32) } };
    }
    case "video_url": {
      const video = record(part.video_url, ["url"]);
      return { type: "video_url", video_url: { url: validateUrlOrDataUrl(video.url) } };
    }
    case "file": {
      const file = record(part.file, ["filename", "file_data"]);
      const fileData = boundedText(file.file_data, MAX_MEDIA_CHARS);
      if (!DATA_URL_RE.test(fileData)) throw new ManagedError("GATEWAY_RESPONSE");
      return {
        type: "file",
        file: {
          ...(file.filename !== undefined ? { filename: string(file.filename, 255) } : {}),
          file_data: fileData,
        },
      };
    }
    default:
      throw new ManagedError("GATEWAY_RESPONSE");
  }
}

function validateMessages(raw: unknown): ManagedChatMessage[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_MESSAGES) throw new ManagedError("GATEWAY_RESPONSE");
  let mediaParts = 0;
  const messages: ManagedChatMessage[] = [];
  for (const rawMessage of raw) {
    if (!rawMessage || typeof rawMessage !== "object" || Array.isArray(rawMessage)) throw new ManagedError("GATEWAY_RESPONSE");
    const role = (rawMessage as { role?: unknown }).role;
    if (role === "system") {
      const message = record(rawMessage, ["role", "content"]);
      messages.push({ role: "system", content: boundedText(message.content, MAX_MESSAGE_TEXT_CHARS) });
      continue;
    }
    if (role === "user") {
      const message = record(rawMessage, ["role", "content"]);
      if (typeof message.content === "string") {
        messages.push({ role: "user", content: boundedText(message.content, MAX_MESSAGE_TEXT_CHARS) });
        continue;
      }
      if (!Array.isArray(message.content) || message.content.length === 0 || message.content.length > 32) throw new ManagedError("GATEWAY_RESPONSE");
      const parts = message.content.map(validateUserContentPart);
      mediaParts += parts.filter(part => part.type !== "text").length;
      if (mediaParts > MAX_STRUCTURED_MEDIA_PARTS) throw new ManagedError("GATEWAY_RESPONSE");
      messages.push({ role: "user", content: parts });
      continue;
    }
    if (role === "assistant") {
      const message = record(rawMessage, ["role", "content", "tool_calls", "reasoning_content"]);
      if (message.content !== null && typeof message.content !== "string") throw new ManagedError("GATEWAY_RESPONSE");
      const content = message.content === null ? null : boundedText(message.content, MAX_MESSAGE_TEXT_CHARS, true);
      let toolCalls: ManagedToolCall[] | undefined;
      if (message.tool_calls !== undefined) {
        if (!Array.isArray(message.tool_calls) || message.tool_calls.length === 0 || message.tool_calls.length > MAX_TOOL_CALLS_PER_MESSAGE) throw new ManagedError("GATEWAY_RESPONSE");
        toolCalls = message.tool_calls.map(validateToolCall);
      }
      if (!toolCalls?.length && !content && !message.reasoning_content) throw new ManagedError("GATEWAY_RESPONSE");
      messages.push({
        role: "assistant",
        content,
        ...(toolCalls ? { tool_calls: toolCalls } : {}),
        ...(message.reasoning_content !== undefined ? { reasoning_content: boundedText(message.reasoning_content, MAX_MESSAGE_TEXT_CHARS, true) } : {}),
      });
      continue;
    }
    if (role === "tool") {
      const message = record(rawMessage, ["role", "tool_call_id", "content"]);
      messages.push({
        role: "tool",
        tool_call_id: string(message.tool_call_id, 256),
        content: boundedText(message.content, MAX_MESSAGE_TEXT_CHARS, true),
      });
      continue;
    }
    throw new ManagedError("GATEWAY_RESPONSE");
  }
  return messages;
}

function validateTools(raw: unknown): ManagedToolDefinition[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_TOOLS) throw new ManagedError("GATEWAY_RESPONSE");
  let schemaBytes = 0;
  const tools: ManagedToolDefinition[] = [];
  for (const rawTool of raw) {
    const item = record(rawTool, ["type", "function"]);
    if (item.type !== "function") throw new ManagedError("GATEWAY_RESPONSE");
    const fn = record(item.function, ["name", "description", "parameters", "strict"]);
    const parameters = jsonObject(fn.parameters, MAX_TOOL_SCHEMA_BYTES);
    schemaBytes += Buffer.byteLength(JSON.stringify(parameters));
    if (schemaBytes > MAX_TOOL_SCHEMA_TOTAL_BYTES) throw new ManagedError("GATEWAY_RESPONSE");
    if (fn.strict !== undefined && typeof fn.strict !== "boolean") throw new ManagedError("GATEWAY_RESPONSE");
    tools.push({
      type: "function",
      function: {
        name: string(fn.name, 128),
        ...(fn.description !== undefined ? { description: boundedText(fn.description, 16 * 1024) } : {}),
        parameters,
        ...(fn.strict !== undefined ? { strict: fn.strict as boolean } : {}),
      },
    });
  }
  return tools;
}

function validateToolChoice(raw: unknown): ManagedToolChoice | undefined {
  if (raw === undefined) return undefined;
  if (raw === "auto" || raw === "none" || raw === "required") return raw;
  const choice = record(raw, ["type", "function"]);
  if (choice.type !== "function") throw new ManagedError("GATEWAY_RESPONSE");
  const fn = record(choice.function, ["name"]);
  return { type: "function", function: { name: string(fn.name, 128) } };
}

function usesToolProtocol(input: ManagedInvocation): boolean {
  return !!input.tools?.length || !!input.messages?.some(message =>
    message.role === "tool" || (message.role === "assistant" && !!message.tool_calls?.length));
}

function mediaPartEstimate(part: ManagedUserMessageContentPart): number {
  if (part.type === "text") return Buffer.byteLength(part.text);
  if (part.type === "file") return 1024 + Buffer.byteLength(part.file.filename ?? "");
  return 1024;
}

function structuredInputEstimate(input: ManagedInvocation): number {
  // `maxInputTokens` is a token budget, not a byte budget. Estimate structured
  // semantic material and compare it with a conservative four-bytes-per-token
  // envelope; large base64 media is bounded separately and must not make a
  // small image look like tens of thousands of text tokens.
  let total = 0;
  for (const message of input.messages ?? []) {
    if (message.role === "system" || message.role === "tool") total += Buffer.byteLength(message.content);
    else if (message.role === "user") {
      total += typeof message.content === "string"
        ? Buffer.byteLength(message.content)
        : message.content.reduce((sum, part) => sum + mediaPartEstimate(part), 0);
    } else {
      total += Buffer.byteLength(message.content ?? "");
      total += Buffer.byteLength(message.reasoning_content ?? "");
      for (const call of message.tool_calls ?? []) total += Buffer.byteLength(call.id) + Buffer.byteLength(call.function.name) + Buffer.byteLength(call.function.arguments);
    }
  }
  for (const tool of input.tools ?? []) total += Buffer.byteLength(JSON.stringify(tool));
  if (input.toolChoice) total += Buffer.byteLength(JSON.stringify(input.toolChoice));
  return total;
}

export interface HostedManagedServiceOptions {
  now?: () => number;
  unknownSettlementGraceMs?: number;
}

type Admission =
  | { kind: "replay"; response: Response }
  | { kind: "execute"; usage: ManagedAiUsageRow; binding: ManagedAiBinding; input: ManagedInvocation };

export class HostedManagedService {
  private readonly now: () => number;
  private readonly unknownGraceMs: number;
  constructor(
    private readonly store: HostedStore,
    private readonly catalog: ModelCatalog,
    private readonly plans: PlanAuthority,
    private readonly gateway: ManagedGatewayRuntime,
    options: HostedManagedServiceOptions = {},
  ) {
    this.now = options.now ?? (() => Date.now());
    const grace = options.unknownSettlementGraceMs ?? DEFAULT_UNKNOWN_GRACE_MS;
    this.unknownGraceMs = Math.min(Math.max(grace, MIN_UNKNOWN_GRACE_MS), MAX_UNKNOWN_GRACE_MS);
  }
  async handle(request: Request): Promise<Response> {
    try {
      const user = this.store.authenticate(request.headers.get("authorization"));
      const path = new URL(request.url).pathname;
      if (request.method === "GET") {
        if (path === "/v1/session") return Response.json({ hostedUserId: user });
        if (path === "/v1/catalog") return Response.json(this.catalog.dto());
        if (path === "/v1/me/entitlement") return this.entitlement(user);
        if (path === "/v1/me/usage") return this.usageSummary(user);
        return new Response(null, { status: 404 });
      }
      if (request.method !== "POST") return new Response(null, { status: 404 });
      const body = await boundedBody(request);
      if (path === "/v1/bindings") {
        const data = record(body, ["modelKey", "business", "resourceKey"]);
        const model = this.catalog.resolve(string(data.modelKey));
        return Response.json(provenance(this.store.createBinding(user, string(data.business), string(data.resourceKey), model)));
      }
      if (path !== "/v1/text" && path !== "/v1/stream" && path !== "/v1/structured") return new Response(null, { status: 404 });
      return await this.invoke(user, path, body, request);
    } catch (error) {
      const code = error instanceof ManagedError ? error.code : "GATEWAY_RESPONSE";
      const status = code === "MANAGED_AUTH_REQUIRED" ? 401 : code === "INVOCATION_CONFLICT" || code === "INVOCATION_STATUS_UNKNOWN" ? 409 : 400;
      return Response.json({ code, message: code }, { status });
    }
  }
  private entitlement(user: string): Response {
    return Response.json(this.store.entitlementSummary(user, this.plans, this.now));
  }
  private usageSummary(user: string): Response {
    const dto = this.store.entitlementSummary(user, this.plans, this.now);
    return Response.json({
      subscriptionStatus: dto.subscriptionStatus, planKey: dto.planKey, planRevision: dto.planRevision,
      quotaPlanRevision: dto.quotaPlanRevision,
      periodStart: dto.periodStart, periodEnd: dto.periodEnd, quotaLimitUnits: dto.quotaLimitUnits,
      reservedUnits: dto.reservedUnits, committedUnits: dto.committedUnits, remainingUnits: dto.remainingUnits,
    });
  }
  private async invoke(user: string, path: string, body: unknown, request: Request): Promise<Response> {
    this.store.reconcileStaleUnknown(this.now(), this.unknownGraceMs);
    const admission = this.admit(user, path, body);
    if (admission.kind === "replay") return admission.response;
    if (admission.input.messages && request.headers.get(MANAGED_REASONING_HEADER) === "1") {
      admission.input.returnReasoning = true;
    }
    if (path === "/v1/stream") return this.stream(admission.usage, admission.binding, admission.input, request);
    return this.complete(admission.usage, admission.binding, admission.input, path, request);
  }
  private admit(user: string, path: string, body: unknown): Admission {
    const data = record(body, ["bindingId", "modelKey", "prompt", "messages", "tools", "toolChoice", "attachments", "structuredOutput", "operationId", "invocationKey", "attemptIndex"]);
    const operationId = identityString(data.operationId);
    const invocationKey = identityString(data.invocationKey);
    const hasPrompt = data.prompt !== undefined;
    const hasMessages = data.messages !== undefined;
    if (hasPrompt === hasMessages) throw new ManagedError("GATEWAY_RESPONSE");
    const input: ManagedInvocation = {
      bindingId: string(data.bindingId), modelKey: string(data.modelKey),
      operationId, invocationKey, attemptIndex: attemptIndex(data.attemptIndex),
    };
    if (hasPrompt) {
      input.prompt = string(data.prompt, 256 * 1024);
      if (Buffer.byteLength(input.prompt) > 256 * 1024) throw new ManagedError("GATEWAY_RESPONSE");
    } else {
      input.messages = validateMessages(data.messages);
    }
    if (data.attachments !== undefined) {
      if (!hasPrompt) throw new ManagedError("GATEWAY_RESPONSE");
      if (!Array.isArray(data.attachments) || data.attachments.length > 4) throw new ManagedError("GATEWAY_RESPONSE");
      const validated: ManagedMediaAttachment[] = [];
      for (const raw of data.attachments) {
        const item = record(raw, ["type", "mediaType", "dataUrl", "name"]);
        const type = item.type;
        if (type !== "image" && type !== "audio" && type !== "video") throw new ManagedError("GATEWAY_RESPONSE");
        const mediaType = string(item.mediaType, 128);
        const dataUrl = string(item.dataUrl, 28 * 1024 * 1024);
        if (!DATA_URL_RE.test(dataUrl)) throw new ManagedError("GATEWAY_RESPONSE");
        const name = item.name !== undefined ? string(item.name, 255) : undefined;
        validated.push({ type, mediaType, dataUrl, ...(name ? { name } : {}) });
      }
      if (validated.length > 0) input.attachments = validated;
    }
    if (data.tools !== undefined) {
      if (!hasMessages) throw new ManagedError("GATEWAY_RESPONSE");
      input.tools = validateTools(data.tools);
    }
    if (data.toolChoice !== undefined) {
      if (!input.tools?.length) throw new ManagedError("GATEWAY_RESPONSE");
      input.toolChoice = validateToolChoice(data.toolChoice);
    }
    if (data.structuredOutput !== undefined) {
      if (!hasPrompt) throw new ManagedError("GATEWAY_RESPONSE");
      const structured = record(data.structuredOutput, ["schema", "schemaName"]);
      if (!structured.schema || typeof structured.schema !== "object" || Array.isArray(structured.schema) || Buffer.byteLength(JSON.stringify(structured.schema)) > 64 * 1024) throw new ManagedError("GATEWAY_RESPONSE");
      input.structuredOutput = { schema: structured.schema as Record<string, unknown>, schemaName: string(structured.schemaName, 128) };
    }
    if ((path === "/v1/structured") !== !!input.structuredOutput || (path === "/v1/stream" && input.structuredOutput)) throw new ManagedError("GATEWAY_RESPONSE");
    const binding = this.store.binding(input.bindingId, user);
    if (binding.modelKey !== input.modelKey || binding.adapterContractRevision !== MANAGED_ADAPTER_REVISION) throw new ManagedError("MANAGED_BINDING_UNAVAILABLE");
    const model: ManagedModel = this.catalog.resolve(binding.modelKey, path === "/v1/stream" ? "streaming" : path === "/v1/structured" ? "structuredOutput" : "text");
    if (usesToolProtocol(input)) {
      try {
        this.catalog.resolve(binding.modelKey, "tools");
      } catch (error) {
        if (error instanceof ManagedError && error.code === "CAPABILITY_UNSUPPORTED") throw new ManagedError("TOOLS_NOT_SUPPORTED");
        throw error;
      }
    }
    if (input.prompt !== undefined) {
      if (Buffer.byteLength(input.prompt) > Math.min(binding.maxInputTokens, model.maxInputTokens)) throw new ManagedError("GATEWAY_RESPONSE");
    } else if (structuredInputEstimate(input) > Math.min(binding.maxInputTokens, model.maxInputTokens) * 4) {
      throw new ManagedError("GATEWAY_RESPONSE");
    }

    const hash = requestHash(input, path, binding);
    const reservation = this.store.reserveInvocation({
      hostedUserId: user, business: binding.business, resourceKey: binding.resourceKey,
      operationId, invocationKey, attemptIndex: input.attemptIndex, requestHash: hash, binding,
      plans: this.plans, now: this.now,
    });
    if (!reservation.created) {
      if (reservation.existing.requestHash !== hash) throw new ManagedError("INVOCATION_CONFLICT");
      return { kind: "replay", response: replayResponse(this.store.usageReceipt(user, invocationKey)!) };
    }
    return { kind: "execute", usage: reservation.usage, binding, input };
  }
  private async complete(usage: ManagedAiUsageRow, binding: ManagedAiBinding, input: ManagedInvocation, path: string, request: Request): Promise<Response> {
    const startedAt = this.now();
    this.store.markRunning(usage.id);
    try {
      const result = path === "/v1/structured"
        ? await this.gateway.generateStructured(binding, input, request.signal)
        : await this.gateway.generateText(binding, input, request.signal);
      this.store.settleCommitted(usage.id, { inputTokens: result.inputTokens, outputTokens: result.outputTokens, latencyMs: this.now() - startedAt, completedAt: this.now() });
      return Response.json({ ...result, executionState: "EXECUTED" });
    } catch (error) {
      this.settleOnError(usage.id, error, startedAt);
      throw error;
    }
  }
  private settleOnError(usageId: string, error: unknown, startedAt: number): void {
    const disposition = dispositionOf(error);
    if (disposition === "RELEASED") this.store.settleReleased(usageId, errorCategoryOf(error), this.now());
    else if (disposition === "UNKNOWN") this.store.settleUnknown(usageId, errorCategoryOf(error), this.now());
    else this.store.settleCommitted(usageId, { status: "FAILED", errorCategory: errorCategoryOf(error), latencyMs: this.now() - startedAt, completedAt: this.now() });
  }
  private stream(usage: ManagedAiUsageRow, binding: ManagedAiBinding, input: ManagedInvocation, request: Request): Response {
    const startedAt = this.now();
    const now = this.now;
    const store = this.store;
    const controller = new AbortController();
    const iterator = this.gateway.streamText(binding, input, AbortSignal.any([request.signal, controller.signal]));
    const encoder = new TextEncoder();
    let dispatched = false;
    let settled = false;
    const settle = (fn: () => void) => { if (settled) return; settled = true; fn(); };
    const commit = (event?: Extract<ManagedStreamEvent, { type: "completed" }>) => store.settleCommitted(usage.id, { inputTokens: event?.inputTokens, outputTokens: event?.outputTokens, latencyMs: now() - startedAt, completedAt: now() });
    store.markRunning(usage.id);
    return new Response(new ReadableStream<Uint8Array>({
      async pull(stream) {
        if (request.signal.aborted) { settle(() => dispatched ? store.settleUnknown(usage.id, "CLIENT_ABORT", now()) : store.settleReleased(usage.id, "CLIENT_ABORT", now())); controller.abort(); try { stream.close(); } catch { /* closed */ } return; }
        dispatched = true;
        let event: IteratorResult<ManagedStreamEvent>;
        try { event = await iterator.next(); }
        catch (error) {
          const disposition = dispositionOf(error);
          if (disposition === "RELEASED") settle(() => store.settleReleased(usage.id, errorCategoryOf(error), now()));
          else if (disposition === "UNKNOWN") settle(() => store.settleUnknown(usage.id, errorCategoryOf(error), now()));
          else settle(() => store.settleCommitted(usage.id, { status: "FAILED", errorCategory: errorCategoryOf(error), completedAt: now() }));
          try { stream.enqueue(encoder.encode(`${JSON.stringify({ type: "error", code: error instanceof ManagedError ? error.code : "GATEWAY_RESPONSE" })}\n`)); } catch { /* cancelled */ }
          try { stream.close(); } catch { /* closed */ }
          return;
        }
        if (event.done) { try { stream.close(); } catch { /* closed */ } return; }
        try { stream.enqueue(encoder.encode(`${JSON.stringify(event.value.type === "completed" ? { ...event.value, executionState: "EXECUTED" } : event.value)}\n`)); } catch { return; }
        const value = event.value;
        if (value.type === "completed") settle(() => commit(value));
      },
      async cancel() {
        if (dispatched) settle(() => commit());
        else settle(() => store.settleReleased(usage.id, "CLIENT_ABORT", now()));
        controller.abort();
        await iterator.return(undefined);
      },
    }), { headers: { "content-type": "application/x-ndjson", "cache-control": "no-store" } });
  }
}
async function boundedBody(request: Request): Promise<unknown> {
  if (!request.body) throw new ManagedError("GATEWAY_RESPONSE");
  // Structured tool schemas and append-only chat history need more headroom
  // than the legacy single-prompt lane; media still uses the explicit larger cap.
  const limit = request.headers.get("x-vocatrya-multimodal") === "1" ? 48 * 1024 * 1024 : 2 * 1024 * 1024;
  const reader = request.body.getReader(); let length = 0; const chunks: Uint8Array[] = [];
  try {
    while (true) { const chunk = await reader.read(); if (chunk.done) break; length += chunk.value.byteLength; if (length > limit) throw new ManagedError("GATEWAY_RESPONSE"); chunks.push(chunk.value); }
    try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { throw new ManagedError("GATEWAY_RESPONSE"); }
  } finally { await reader.cancel().catch(() => undefined); reader.releaseLock(); }
}
