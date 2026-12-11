import { describe, expect, it, vi } from "vitest";
import type {
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3StreamPart,
} from "@ai-sdk/provider";
import { createManagedLanguageModel } from "@/lib/agent/managedLanguageModel";
import type { HostedManagedClient } from "@/lib/ai/managed-client";
import { MANAGED_ADAPTER_REVISION, type ManagedInvocation, type ManagedStreamEvent } from "@/lib/ai/managed-contract";
import type { ManagedAiProvenanceV1 } from "@/lib/ai/managed-provenance";

const provenance: ManagedAiProvenanceV1 = {
  schemaVersion: 1,
  managedBindingId: "binding-1",
  requestedModelKey: "vocatrya-fast",
  upstreamModelId: "vendor-v1",
  mappingRevision: "mapping-1",
  adapterContractRevision: MANAGED_ADAPTER_REVISION,
};

const managed = {
  provenance,
  resourceKey: "conversation:conv-1",
  operationId: "dialogue:conv-1:req-1",
};

function completed(overrides: Partial<Extract<ManagedStreamEvent, { type: "completed" }>> = {}): ManagedStreamEvent {
  return {
    type: "completed",
    executionState: "EXECUTED",
    model: "vocatrya-fast",
    provenance,
    stopReason: "stop",
    inputTokens: 20,
    outputTokens: 9,
    ...overrides,
  };
}

function fakeStreamingClient(events: ManagedStreamEvent[]) {
  const invocations: ManagedInvocation[] = [];
  const client = {
    streamText: vi.fn(async function* (_userId: string, invocation: ManagedInvocation) {
      invocations.push(structuredClone(invocation));
      for (const event of events) yield event;
    }),
  } as unknown as HostedManagedClient;
  return { client: client as HostedManagedClient & { streamText: ReturnType<typeof vi.fn> }, invocations };
}

function modelWith(client: HostedManagedClient) {
  return createManagedLanguageModel({
    userId: "user-1",
    connectionId: "conn-1",
    modelName: "vocatrya-fast",
    managed,
    deps: { managedClient: client },
  }) as unknown as LanguageModelV3;
}

async function drain(stream: ReadableStream<LanguageModelV3StreamPart>) {
  const parts: LanguageModelV3StreamPart[] = [];
  const reader = stream.getReader();
  while (true) {
    const next = await reader.read();
    if (next.done) break;
    parts.push(next.value);
  }
  return parts;
}

function callOptions(overrides: Partial<LanguageModelV3CallOptions> = {}): LanguageModelV3CallOptions {
  return {
    prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
    providerOptions: { vocatrya: { turnMessageId: "message-1" } },
    ...overrides,
  };
}

describe("createManagedLanguageModel", () => {
  it("preserves structured system/user/assistant/tool messages and deterministic function tools", async () => {
    const { client, invocations } = fakeStreamingClient([completed()]);
    const model = modelWith(client);
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const prompt: LanguageModelV3CallOptions["prompt"] = [
      { role: "system", content: "System prefix" },
      {
        role: "user",
        content: [
          { type: "text", text: "look at this" },
          { type: "file", mediaType: "image/png", data: pngBytes, filename: "capture.png" },
        ],
      },
      {
        role: "assistant",
        content: [
          { type: "text", text: "I will plan it." },
          { type: "tool-call", toolCallId: "call-1", toolName: "today_plan", input: { action: "add", items: ["one"] } },
        ],
      },
      {
        role: "tool",
        content: [{
          type: "tool-result",
          toolCallId: "call-1",
          toolName: "today_plan",
          output: { type: "json", value: { status: "ok", added: 1 } },
        }],
      },
    ];

    const result = await model.doStream(callOptions({
      prompt,
      tools: [
        {
          type: "function",
          name: "z_tool",
          description: "later",
          inputSchema: { type: "object", properties: {} },
        },
        {
          type: "function",
          name: "a_tool",
          description: "first",
          inputSchema: { type: "object", properties: {} },
        },
      ],
      toolChoice: { type: "tool", toolName: "a_tool" },
    }));
    await drain(result.stream);

    expect(invocations).toHaveLength(1);
    const invocation = invocations[0]!;
    expect(invocation.prompt).toBeUndefined();
    expect(invocation.invocationKey).toBe("dialogue:conv-1:req-1:turn:message-1:step:0");
    expect(invocation.messages?.[0]).toEqual({ role: "system", content: "System prefix" });
    expect(invocation.messages?.[1]).toMatchObject({
      role: "user",
      content: [
        { type: "text", text: "look at this" },
        { type: "image_url", image_url: { url: `data:image/png;base64,${Buffer.from(pngBytes).toString("base64")}` } },
      ],
    });
    expect(invocation.messages?.[2]).toEqual({
      role: "assistant",
      content: "I will plan it.",
      tool_calls: [{
        id: "call-1",
        type: "function",
        function: { name: "today_plan", arguments: '{"action":"add","items":["one"]}' },
      }],
    });
    expect(invocation.messages?.[3]).toEqual({
      role: "tool",
      tool_call_id: "call-1",
      content: '{"status":"ok","added":1}',
    });
    expect(invocation.tools?.map(tool => tool.function.name)).toEqual(["a_tool", "z_tool"]);
    expect(invocation.toolChoice).toEqual({ type: "function", function: { name: "a_tool" } });
  });

  it("maps streamed tool-input events plus usage into AI SDK v3 stream parts", async () => {
    const { client } = fakeStreamingClient([
      { type: "tool-input-start", toolCallId: "call-1", toolName: "today_plan" },
      { type: "tool-input-delta", toolCallId: "call-1", delta: '{"action":"add",'},
      { type: "tool-input-delta", toolCallId: "call-1", delta: '"items":["one"]}' },
      { type: "tool-input-end", toolCallId: "call-1" },
      { type: "tool-call", toolCallId: "call-1", toolName: "today_plan", input: '{"action":"add","items":["one"]}' },
      { type: "text-delta", delta: "Done." },
      completed({ stopReason: "tool_calls", inputTokens: 33, outputTokens: 12 }),
    ]);
    const model = modelWith(client);

    const result = await model.doStream(callOptions());
    const parts = await drain(result.stream);
    expect(parts.map(part => part.type)).toEqual([
      "stream-start",
      "tool-input-start",
      "tool-input-delta",
      "tool-input-delta",
      "tool-input-end",
      "text-start",
      "text-delta",
      "text-end",
      "tool-call",
      "finish",
    ]);
    expect(parts.at(-2)).toMatchObject({
      type: "tool-call",
      toolCallId: "call-1",
      toolName: "today_plan",
      input: '{"action":"add","items":["one"]}',
    });
    expect(parts.at(-1)).toMatchObject({
      type: "finish",
      finishReason: { unified: "tool-calls", raw: "tool_calls" },
      usage: {
        inputTokens: { total: 33, noCache: 33 },
        outputTokens: { total: 12, text: 12 },
      },
    });
  });

  it("omits blank text parts when a media part carries the user message", async () => {
    const { client, invocations } = fakeStreamingClient([completed()]);
    const model = modelWith(client);

    const result = await model.doStream(callOptions({
      prompt: [{
        role: "user",
        content: [
          { type: "text", text: "   " },
          { type: "file", mediaType: "image/png", data: new Uint8Array([0x89, 0x50, 0x4e, 0x47]), filename: "capture.png" },
        ],
      }],
    }));
    await drain(result.stream);

    const user = invocations[0]?.messages?.[0];
    expect(user?.role).toBe("user");
    expect(Array.isArray(user?.content) ? user.content : []).toEqual([
      { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw==" } },
    ]);
  });

  it("closes an open text block before tool input and reopens later text as a new block", async () => {
    const { client } = fakeStreamingClient([
      { type: "text-delta", delta: "I will check. " },
      { type: "tool-input-start", toolCallId: "call-1", toolName: "today_plan" },
      { type: "tool-input-end", toolCallId: "call-1" },
      { type: "tool-call", toolCallId: "call-1", toolName: "today_plan", input: '{"action":"add","items":["one"]}' },
      { type: "text-delta", delta: "Done." },
      completed(),
    ]);
    const model = modelWith(client);

    const result = await model.doStream(callOptions());
    const parts = await drain(result.stream);
    expect(parts.map(part => part.type)).toEqual([
      "stream-start",
      "text-start",
      "text-delta",
      "text-end",
      "tool-input-start",
      "tool-input-end",
      "text-start",
      "text-delta",
      "text-end",
      "tool-call",
      "finish",
    ]);
    expect(parts[1]).toMatchObject({ id: "managed-text-1" });
    expect(parts[6]).toMatchObject({ id: "managed-text-2" });
  });

  it("withholds executable calls when the managed stream never completes", async () => {
    const { client } = fakeStreamingClient([
      { type: "tool-call", toolCallId: "call-1", toolName: "today_plan", input: "{}" },
    ]);
    const { stream } = await modelWith(client).doStream(callOptions());
    const received: LanguageModelV3StreamPart[] = [];
    const reader = stream.getReader();
    await expect((async () => {
      while (true) {
        const part = await reader.read();
        if (part.done) break;
        received.push(part.value);
      }
    })()).rejects.toThrow();
    expect(received.some(part => part.type === "tool-call")).toBe(false);
  });

  it("mints independent turn-step keys in real upstream-call order and preserves nested toolCallId keys", async () => {
    const { client, invocations } = fakeStreamingClient([completed()]);
    const model = modelWith(client);
    const prompt: LanguageModelV3CallOptions["prompt"] = [{ role: "user", content: [{ type: "text", text: "hi" }] }];

    await drain((await model.doStream(callOptions({ prompt }))).stream);
    await drain((await model.doStream(callOptions({ prompt }))).stream);
    await drain((await model.doStream(callOptions({
      prompt,
      providerOptions: { vocatrya: { turnMessageId: "message-1", toolCallId: "tool-call-nested" } },
    }))).stream);
    await drain((await model.doStream(callOptions({ prompt }))).stream);

    expect(invocations.map(invocation => invocation.invocationKey)).toEqual([
      "dialogue:conv-1:req-1:turn:message-1:step:0",
      "dialogue:conv-1:req-1:turn:message-1:step:1",
      "dialogue:conv-1:req-1:nested:tool-call-nested:0",
      "dialogue:conv-1:req-1:turn:message-1:step:2",
    ]);
  });

  it("returns raw tool-call argument strings from non-streaming generation for the SDK parser", async () => {
    const generateText = vi.fn(async () => ({
      executionState: "EXECUTED" as const,
      text: "",
      model: "vocatrya-fast",
      provenance,
      structuredStrategy: null,
      stopReason: "tool_calls",
      inputTokens: 21,
      outputTokens: 7,
      toolCalls: [{
        id: "call-raw",
        type: "function" as const,
        function: { name: "today_plan", arguments: '{"action":"add","items":["one"]}' },
      }],
    }));
    const client = { generateText } as unknown as HostedManagedClient;
    const model = modelWith(client);

    const result = await model.doGenerate(callOptions());
    expect(result.content).toEqual([{
      type: "tool-call",
      toolCallId: "call-raw",
      toolName: "today_plan",
      input: '{"action":"add","items":["one"]}',
    }]);
    expect(result.finishReason).toEqual({ unified: "tool-calls", raw: "tool_calls" });
    expect(result.usage).toMatchObject({
      inputTokens: { total: 21 },
      outputTokens: { total: 7 },
    });
  });

  it("fails closed when no durable turn or nested identity is supplied", async () => {
    const { client } = fakeStreamingClient([completed()]);
    const model = modelWith(client);
    await expect(model.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    })).rejects.toMatchObject({ code: "INVOCATION_ID_REQUIRED" });
  });
});
