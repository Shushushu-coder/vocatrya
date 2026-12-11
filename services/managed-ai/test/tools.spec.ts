import { afterEach, describe, expect, it } from "vitest";
import { ModelCatalog } from "../src/catalog";
import { ManagedGatewayRuntime, VERIFIED_GATEWAY_CAPABILITIES } from "../src/gateway";
import { HostedStore } from "../src/store";
import { HostedManagedService } from "../src/service";
import { PlanAuthority } from "../src/plan";
import { bind, call, catalogConfig, planConfig, provision, secret } from "./helpers";
import { MANAGED_MAX_MESSAGE_TEXT_CHARS, MANAGED_REASONING_HEADER } from "../../../src/lib/ai/managed-contract";

const cleanup: (() => void)[] = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });

function make(fetchImpl: typeof fetch, tools = true) {
  const store = new HostedStore(":memory:");
  cleanup.push(() => store.close());
  const token = store.issueSession("hosted-a", Date.now() + 60_000);
  const config = catalogConfig();
  config.models[0].capabilities.tools = tools;
  const service = new HostedManagedService(
    store,
    new ModelCatalog(config, VERIFIED_GATEWAY_CAPABILITIES),
    new PlanAuthority(planConfig()),
    new ManagedGatewayRuntime({ baseUrl: "https://gateway.example/v1", apiKey: secret, timeoutMs: 1000 }, fetchImpl),
  );
  return { store, token, service };
}

function sse(frames: unknown[]): Response {
  return new Response(
    frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } },
  );
}

function ndjson(text: string): Array<Record<string, unknown>> {
  return text.trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>);
}

const messages = [
  { role: "system", content: "You are Voca." },
  { role: "user", content: "Plan these four notes." },
] as const;

const tools = [
  {
    type: "function",
    function: {
      name: "today_plan",
      description: "Write checklist items",
      parameters: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["add"] },
          items: { type: "array", items: { type: "string" } },
        },
        required: ["action", "items"],
        additionalProperties: false,
      },
    },
  },
] as const;

function invocationBody(bindingId: string, invocationKey = "op-tools:turn:message-1:step:0", overrides: Record<string, unknown> = {}) {
  return {
    bindingId,
    modelKey: "vocatrya-fast",
    messages: [...messages],
    tools: [...tools],
    toolChoice: "auto",
    operationId: "op-tools",
    invocationKey,
    attemptIndex: 0,
    ...overrides,
  };
}

describe("managed-ai native messages/tools protocol", () => {
  it("forwards structured messages and tools upstream, aggregates streamed tool_call deltas, and commits real usage", async () => {
    let upstreamBody: Record<string, unknown> | undefined;
    const firstArguments = '{"action":"add",';
    const secondArguments = '"items":["note 1","note 2","note 3","note 4"]}';
    const { store, token, service } = make(async (_url, init) => {
      upstreamBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return sse([
        {
          model: "vendor-v1",
          choices: [{
            delta: {
              tool_calls: [{
                index: 0,
                id: "call_today_plan_1",
                type: "function",
                function: { name: "today_plan", arguments: firstArguments },
              }],
            },
          }],
        },
        {
          model: "vendor-v1",
          choices: [{
            delta: {
              tool_calls: [{ index: 0, function: { arguments: secondArguments } }],
            },
          }],
        },
        {
          model: "vendor-v1",
          choices: [{ delta: {}, finish_reason: "tool_calls" }],
          usage: { prompt_tokens: 31, completion_tokens: 17 },
        },
      ]);
    });
    provision(store, "hosted-a", "ACTIVE");
    const { managedBindingId } = await bind(service, token);

    const response = await call(service, token, "stream", invocationBody(managedBindingId));
    expect(response.status).toBe(200);
    const events = ndjson(await response.text());

    expect(upstreamBody).toMatchObject({
      model: "vendor-v1",
      stream: true,
      messages: [...messages],
      tools: [...tools],
      tool_choice: "auto",
    });
    expect(upstreamBody).not.toHaveProperty("prompt");
    expect(events.map(event => event.type)).toEqual([
      "tool-input-start",
      "tool-input-delta",
      "tool-input-delta",
      "tool-input-end",
      "tool-call",
      "completed",
    ]);
    expect(events[4]).toMatchObject({
      type: "tool-call",
      toolCallId: "call_today_plan_1",
      toolName: "today_plan",
      input: `${firstArguments}${secondArguments}`,
    });
    expect(events[5]).toMatchObject({
      type: "completed",
      stopReason: "tool_calls",
      inputTokens: 31,
      outputTokens: 17,
    });
    const usage = store.usage("hosted-a", "op-tools:turn:message-1:step:0")!;
    expect(usage).toMatchObject({
      status: "SUCCEEDED",
      settlement: "COMMITTED",
      chargedUnits: 1,
      inputTokens: 31,
      outputTokens: 17,
    });
  });

  it("does not publish executable calls when the upstream disconnects before DONE", async () => {
    const frames = [
      {
        model: "vendor-v1",
        choices: [{ delta: { tool_calls: [{
          index: 0, id: "incomplete-call", type: "function",
          function: { name: "today_plan", arguments: '{"action":"add","items":["note"]}' },
        }] } }],
      },
      { model: "vendor-v1", choices: [{ delta: {}, finish_reason: "tool_calls" }] },
    ];
    const { store, token, service } = make(async () => new Response(
      frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join(""),
      { headers: { "content-type": "text/event-stream" } },
    ));
    provision(store, "hosted-a", "ACTIVE");
    const { managedBindingId } = await bind(service, token);
    const response = await call(service, token, "stream", invocationBody(managedBindingId));
    const events = ndjson(await response.text());
    expect(events.map(event => event.type)).toEqual(["tool-input-start", "tool-input-delta", "error"]);
    expect(events.at(-1)).toMatchObject({ code: "GATEWAY_RESPONSE" });
  });

  it("keeps reasoning opt-in and rejects oversized reasoning before publishing calls", async () => {
    const delta = "x".repeat(MANAGED_MAX_MESSAGE_TEXT_CHARS / 2 + 1);
    const { store, token, service } = make(async () => sse([
      { model: "vendor-v1", choices: [{ delta: { reasoning_content: delta } }] },
      { model: "vendor-v1", choices: [{ delta: { reasoning_content: delta } }] },
      { model: "vendor-v1", choices: [{ delta: { tool_calls: [{
        index: 0, id: "over-limit-call", type: "function",
        function: { name: "today_plan", arguments: "{}" },
      }] }, finish_reason: "tool_calls" }] },
    ]));
    provision(store, "hosted-a", "ACTIVE");
    const { managedBindingId } = await bind(service, token);
    const oldResponse = await call(service, token, "stream", invocationBody(managedBindingId));
    const oldEvents = ndjson(await oldResponse.text());
    expect(oldEvents.map(event => event.type)).toEqual(["tool-input-start", "tool-input-delta", "tool-input-end", "tool-call", "completed"]);
    const newResponse = await service.handle(new Request("https://hosted.example/v1/stream", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", [MANAGED_REASONING_HEADER]: "1" },
      body: JSON.stringify(invocationBody(managedBindingId, "op-tools:turn:message-1:step:1")),
    }));
    const newEvents = ndjson(await newResponse.text());
    expect(newEvents.map(event => event.type)).toEqual(["reasoning-delta", "error"]);
    expect(newEvents.at(-1)).toMatchObject({ code: "GATEWAY_RESPONSE" });
  });

  it("returns non-streaming assistant tool_calls and preserves assistant/tool history roles", async () => {
    let upstreamBody: Record<string, unknown> | undefined;
    const history = [
      messages[0],
      messages[1],
      {
        role: "assistant",
        content: "",
        tool_calls: [{
          id: "call_previous",
          type: "function",
          function: { name: "today_plan", arguments: '{"action":"add","items":["note 1"]}' },
        }],
      },
      { role: "tool", tool_call_id: "call_previous", content: '{"status":"ok","added":1}' },
    ];
    const { store, token, service } = make(async (_url, init) => {
      upstreamBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return Response.json({
        model: "vendor-v1",
        choices: [{
          message: {
            content: "",
            tool_calls: [{
              id: "call_next",
              type: "function",
              function: { name: "today_plan", arguments: '{"action":"add","items":["note 2"]}' },
            }],
          },
          finish_reason: "tool_calls",
        }],
        usage: { prompt_tokens: 19, completion_tokens: 5 },
      });
    });
    provision(store, "hosted-a", "ACTIVE");
    const { managedBindingId } = await bind(service, token);

    const key = "op-nonstream:turn:message-1:step:1";
    const response = await call(service, token, "text", invocationBody(managedBindingId, key, {
      operationId: "op-nonstream",
      messages: history,
    }));
    expect(response.status).toBe(200);
    const result = await response.json();
    expect(result).toMatchObject({
      text: "",
      stopReason: "tool_calls",
      inputTokens: 19,
      outputTokens: 5,
      toolCalls: [{
        id: "call_next",
        type: "function",
        function: { name: "today_plan", arguments: '{"action":"add","items":["note 2"]}' },
      }],
    });
    expect(upstreamBody).toMatchObject({
      stream: false,
      messages: history,
      tools: [...tools],
    });
    expect(store.usage("hosted-a", key)).toMatchObject({
      status: "SUCCEEDED",
      settlement: "COMMITTED",
      inputTokens: 19,
      outputTokens: 5,
    });
  });

  it("fails closed before dispatch when the selected model lacks tools capability", async () => {
    let upstreamCalls = 0;
    const { store, token, service } = make(async () => {
      upstreamCalls += 1;
      return Response.json({});
    }, false);
    provision(store, "hosted-a", "ACTIVE");
    const { managedBindingId } = await bind(service, token);

    const response = await call(service, token, "stream", invocationBody(managedBindingId));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: "TOOLS_NOT_SUPPORTED" });
    expect(upstreamCalls).toBe(0);
    expect(store.usage("hosted-a", "op-tools:turn:message-1:step:0")).toBeNull();
  });

  it("maps an authoritative upstream tools rejection to TOOLS_NOT_SUPPORTED and releases the step reservation", async () => {
    const { store, token, service } = make(async () => new Response(
      JSON.stringify({ error: { message: "this model does not support tool use" } }),
      { status: 400, headers: { "content-type": "application/json" } },
    ));
    provision(store, "hosted-a", "ACTIVE");
    const { managedBindingId } = await bind(service, token);

    const response = await call(service, token, "stream", invocationBody(managedBindingId));
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('{"type":"error","code":"TOOLS_NOT_SUPPORTED"}');
    expect(store.usage("hosted-a", "op-tools:turn:message-1:step:0")).toMatchObject({
      status: "FAILED",
      settlement: "RELEASED",
      chargedUnits: 0,
      errorCategory: "TOOLS_NOT_SUPPORTED",
    });
    expect(store.currentQuotaPeriod("hosted-a", Date.now())).toMatchObject({
      reservedUnits: 0,
      committedUnits: 0,
    });
  });

  it("maps a pre-generation streamed upstream tools error to TOOLS_NOT_SUPPORTED and releases the reservation", async () => {
    const { store, token, service } = make(async () => sse([
      { error: { message: "function calling is not supported for this model" } },
    ]));
    provision(store, "hosted-a", "ACTIVE");
    const { managedBindingId } = await bind(service, token);

    const response = await call(service, token, "stream", invocationBody(managedBindingId));
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('{"type":"error","code":"TOOLS_NOT_SUPPORTED"}');
    expect(store.usage("hosted-a", "op-tools:turn:message-1:step:0")).toMatchObject({
      status: "FAILED",
      settlement: "RELEASED",
      chargedUnits: 0,
      errorCategory: "TOOLS_NOT_SUPPORTED",
    });
  });

  it("includes tools and structured messages in the idempotency request hash", async () => {
    const { store, token, service } = make(async () => Response.json({
      model: "vendor-v1",
      choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 3, completion_tokens: 2 },
    }));
    provision(store, "hosted-a", "ACTIVE");
    const { managedBindingId } = await bind(service, token);
    const key = "op-hash:turn:message-1:step:0";
    expect((await call(service, token, "text", invocationBody(managedBindingId, key))).status).toBe(200);

    const changedTools = invocationBody(managedBindingId, key, {
      tools: [{
        type: "function",
        function: { ...tools[0].function, description: "changed" },
      }],
    });
    const conflict = await call(service, token, "text", changedTools);
    expect(conflict.status).toBe(409);
    expect((await conflict.json()).code).toBe("INVOCATION_CONFLICT");

    const changedMessage = invocationBody(managedBindingId, key, {
      messages: [messages[0], { role: "user", content: "Plan five notes." }],
    });
    const messageConflict = await call(service, token, "text", changedMessage);
    expect(messageConflict.status).toBe(409);
    expect((await messageConflict.json()).code).toBe("INVOCATION_CONFLICT");
  });

  it("keeps the legacy TEXT_ONLY prompt lane compatible and does not invent tools", async () => {
    let upstreamBody: Record<string, unknown> | undefined;
    const { store, token, service } = make(async (_url, init) => {
      upstreamBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return sse([
        { model: "vendor-v1", choices: [{ delta: { content: "plain " } }] },
        { model: "vendor-v1", choices: [{ delta: { content: "text" }, finish_reason: "stop" }], usage: { prompt_tokens: 4, completion_tokens: 2 } },
      ]);
    });
    provision(store, "hosted-a", "ACTIVE");
    const { managedBindingId } = await bind(service, token);

    const response = await call(service, token, "stream", {
      bindingId: managedBindingId,
      modelKey: "vocatrya-fast",
      prompt: "hello",
      operationId: "op-legacy",
      invocationKey: "op-legacy:0",
      attemptIndex: 0,
    });
    expect(response.status).toBe(200);
    expect(ndjson(await response.text()).map(event => event.type)).toEqual(["text-delta", "text-delta", "completed"]);
    expect(upstreamBody).toMatchObject({
      messages: [{ role: "user", content: "hello" }],
      stream: true,
    });
    expect(upstreamBody).not.toHaveProperty("tools");
    expect(upstreamBody).not.toHaveProperty("tool_choice");
  });
});
