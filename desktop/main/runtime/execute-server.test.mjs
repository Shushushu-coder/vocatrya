// Internal execution endpoint boundary tests — real loopback HTTP server
// with a fake connection service. Verifies bearer auth, route scoping,
// body cap, payload validation, and the TEXT_ONLY permission gate. The
// request body is never logged.
import { afterEach, describe, expect, it, vi } from "vitest";
import { startExecutionServer } from "./execute-server.js";

const TOKEN = "test-internal-token";

let server;
let port;

afterEach(async () => {
  if (server) {
    await new Promise((resolve) => server.close(resolve));
    server = null;
  }
});

async function start(service) {
  const started = await startExecutionServer({ token: TOKEN, service });
  server = started.server;
  port = started.port;
  return `http://127.0.0.1:${port}`;
}

function post(base, path, body, headers = {}) {
  return fetch(`${base}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${TOKEN}`,
      ...headers,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

const VALID_BODY = {
  ticket: "t1",
  connectionId: "conn-1",
  model: "m1",
  prompt: "hello",
  permissionScope: "TEXT_ONLY",
};

it("keeps native permissions separate and rejects caller runtime paths", async () => {
  const executeNativeSession = vi.fn(async ({ onEvent }) => {
    onEvent({ type: "native-session", threadId: "saved" });
    return { ok: true, text: "native" };
  });
  const base = await start({ executeNativeSession });
  const nativeBusinessMcp = { url: "http://127.0.0.1:3737/api/internal/native-business-mcp", bearerTokenEnvVar: "VOCATRYA_NATIVE_BUSINESS_MCP_TOKEN", token: "nbt_x", allowedTools: ["list_jobs"], unlockableTools: ["list_jobs", "task_write"] };
  const body = { ...VALID_BODY, permissionScope: "NATIVE_SESSION_V1", instructions: "career", nativeSession: { conversationId: "conv", threadId: null }, nativeBusinessMcp };
  const path = "/internal/ai-connections/native-session-stream";
  expect((await post(base, path, { ...body, permissionScope: "TEXT_ONLY" })).status).toBe(400);
  expect((await post(base, path, { ...body, nativeSession: { ...body.nativeSession, cwd: "C:/outside" } })).status).toBe(400);
  // Missing or malformed bridge descriptors are rejected before any spawn.
  const noMcp = { ...body }; delete noMcp.nativeBusinessMcp;
  expect((await post(base, path, noMcp)).status).toBe(400);
  expect((await post(base, path, { ...body, nativeBusinessMcp: { ...nativeBusinessMcp, bearerTokenEnvVar: "OTHER_VAR" } })).status).toBe(400);
  expect((await post(base, path, { ...body, nativeBusinessMcp: { ...nativeBusinessMcp, extra: true } })).status).toBe(400);
  expect((await post(base, path, { ...body, nativeBusinessMcp: { ...nativeBusinessMcp, allowedTools: ["add_job".repeat(20)] } })).status).toBe(400);
  // DECK-STUDIO-S3 raised the ceiling 48 → 50: exactly 50 passes validation,
  // 51 is still rejected.
  expect((await post(base, path, { ...body, nativeBusinessMcp: { ...nativeBusinessMcp, allowedTools: Array.from({ length: 51 }, (_, i) => `tool_${i}`) } })).status).toBe(400);
  expect((await post(base, path, { ...body, nativeBusinessMcp: { ...nativeBusinessMcp, unlockableTools: Array.from({ length: 51 }, (_, i) => `tool_${i}`) } })).status).toBe(400);
  expect(executeNativeSession).not.toHaveBeenCalled();
  const res = await post(base, path, body);
  expect((await res.text()).trim().split("\n").map(line => JSON.parse(line))).toEqual([{ type: "native-session", threadId: "saved" }, { type: "completed", text: "native" }]);
  expect(executeNativeSession).toHaveBeenCalledTimes(1);
  // Exactly 50 allowed tools is inside the raised DECK-STUDIO-S3 ceiling.
  const fiftyTools = Array.from({ length: 50 }, (_, i) => `tool_${i}`);
  const resFifty = await post(base, path, { ...body, nativeBusinessMcp: { ...nativeBusinessMcp, allowedTools: fiftyTools, unlockableTools: fiftyTools } });
  expect(resFifty.status).toBe(200);
  expect(executeNativeSession).toHaveBeenCalledTimes(2);
  expect((await post(base, "/internal/ai-connections/execute", body)).status).toBe(403);
});

it("forwards long native instructions intact and rejects overflow before execution", async () => {
  const executeNativeSession = vi.fn(async () => ({ ok: true, text: "ok" }));
  const base = await start({ executeNativeSession });
  const send = (instructions) => post(base, "/internal/ai-connections/native-session-stream", {
    ...VALID_BODY, permissionScope: "NATIVE_SESSION_V1", instructions,
    nativeSession: { conversationId: "conv", threadId: null },
    nativeBusinessMcp: { url: "http://127.0.0.1:3737/api/internal/native-business-mcp", bearerTokenEnvVar: "VOCATRYA_NATIVE_BUSINESS_MCP_TOKEN", token: "nbt_x", allowedTools: ["list_jobs"], unlockableTools: ["list_jobs"] },
  });
  for (const length of [16_238, 32_768]) {
    const instructions = "文".repeat(length - 6) + "policy";
    expect((await send(instructions)).status).toBe(200);
    expect(executeNativeSession).toHaveBeenLastCalledWith(expect.objectContaining({ instructions }));
  }
  const overflow = await send("x".repeat(32_769));
  expect(overflow.status).toBe(413);
  expect(await overflow.json()).toEqual({ ok: false, code: "NATIVE_INSTRUCTIONS_TOO_LONG" });
  expect((await send(42)).status).toBe(400);
  expect(executeNativeSession).toHaveBeenCalledTimes(2);
});

describe("internal execution endpoint", () => {
  it("serves a valid TEXT_ONLY execution through the service", async () => {
    const executeText = vi.fn(async () => ({
      ok: true,
      text: "answer",
      provider: "OPENAI",
      backendKind: "CODEX_RUNTIME",
      model: "m1",
      connectionId: "conn-1",
      durationMs: 3,
    }));
    const base = await start({ executeText });
    const res = await post(base, "/internal/ai-connections/execute", VALID_BODY);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      ok: true,
      text: "answer",
      connectionId: "conn-1",
    });
    expect(executeText).toHaveBeenCalledWith(
      expect.objectContaining({
        ticket: "t1",
        connectionId: "conn-1",
        model: "m1",
        prompt: "hello",
      }),
    );
  });

  it("rejects requests without the bearer token", async () => {
    const executeText = vi.fn();
    const base = await start({ executeText });
    const res = await post(base, "/internal/ai-connections/execute", VALID_BODY, {
      authorization: "Bearer wrong",
    });
    expect(res.status).toBe(401);
    const noAuth = await fetch(`${base}/internal/ai-connections/execute`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(VALID_BODY),
    });
    expect(noAuth.status).toBe(401);
    expect(executeText).not.toHaveBeenCalled();
  });

  it("rejects other paths, methods, and malformed payloads", async () => {
    const executeText = vi.fn();
    const base = await start({ executeText });
    expect(
      (await post(base, "/other", VALID_BODY)).status,
    ).toBe(404);
    const get = await fetch(`${base}/internal/ai-connections/execute`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(get.status).toBe(404);
    expect(
      (await post(base, "/internal/ai-connections/execute", "not-json")).status,
    ).toBe(400);
    for (const missing of ["ticket", "connectionId", "model", "prompt"]) {
      const body = { ...VALID_BODY };
      delete body[missing];
      expect(
        (await post(base, "/internal/ai-connections/execute", body)).status,
      ).toBe(400);
    }
    expect(executeText).not.toHaveBeenCalled();
  });

  it("rejects non-TEXT_ONLY permission scopes", async () => {
    const executeText = vi.fn();
    const base = await start({ executeText });
    const res = await post(base, "/internal/ai-connections/execute", {
      ...VALID_BODY,
      permissionScope: "USER_SELECTED_FILES_READ",
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({
      code: "PERMISSION_BOUNDARY_NOT_READY",
    });
    expect(executeText).not.toHaveBeenCalled();
  });

  it("caps the request body", async () => {
    const executeText = vi.fn();
    const base = await start({ executeText });
    const res = await fetch(`${base}/internal/ai-connections/execute`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${TOKEN}`,
      },
      body: JSON.stringify({ ...VALID_BODY, prompt: "x".repeat(600 * 1024) }),
    });
    expect(res.status).toBe(413);
    expect(executeText).not.toHaveBeenCalled();
  });

  it("propagates service failure codes verbatim", async () => {
    const executeText = vi.fn(async () => ({
      ok: false,
      code: "CONNECTION_DISCONNECTED",
    }));
    const base = await start({ executeText });
    const res = await post(base, "/internal/ai-connections/execute", VALID_BODY);
    expect(await res.json()).toEqual({
      ok: false,
      code: "CONNECTION_DISCONNECTED",
    });
  });

  it("emits sanitized structured diagnostics for buffered execute failures", async () => {
    const events = [];
    const executeText = vi.fn(async () => ({ ok: false, code: "AI_EXECUTION_TIMEOUT" }));
    const started = await startExecutionServer({
      token: TOKEN,
      service: { executeText },
      diag: (event) => events.push(event),
    });
    server = started.server;
    port = started.port;
    const base = `http://127.0.0.1:${port}`;
    const res = await post(base, "/internal/ai-connections/execute", {
      ...VALID_BODY,
      structuredOutput: { schema: { type: "object" }, schemaName: "vocatrya_unified_router" },
    });
    expect(res.status).toBe(200);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      event: "execute_text_failed",
      stage: "desktop_execute_text",
      upstreamCode: "AI_EXECUTION_TIMEOUT",
      httpStatus: null,
      model: "m1",
      hasStructuredOutput: true,
      schemaName: "vocatrya_unified_router",
    });
    expect(typeof events[0].elapsedMs).toBe("number");
    expect(JSON.stringify(events[0])).not.toContain("hello");
    expect(JSON.stringify(events[0])).not.toContain("t1");
  });
});

describe("internal runtime-state endpoint", () => {
  it("returns the capability descriptor and probed version", async () => {
    const runtimeState = vi.fn(() => ({
      ok: true,
      capabilities: { backendKind: "DEVIN_RUNTIME", execution: { streaming: true } },
      runtimeVersion: "300.10.31",
      runtimeReady: true,
    }));
    const base = await start({ runtimeState });
    const res = await fetch(
      `${base}/internal/ai-connections/runtime-state?backendKind=DEVIN_RUNTIME&provider=DEVIN`,
      { headers: { authorization: `Bearer ${TOKEN}` } },
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      ok: true,
      runtimeVersion: "300.10.31",
      runtimeReady: true,
    });
    expect(runtimeState).toHaveBeenCalledWith({
      backendKind: "DEVIN_RUNTIME",
      accountProvider: "DEVIN",
    });
  });

  it("requires the bearer token and rejects POST", async () => {
    const runtimeState = vi.fn();
    const base = await start({ runtimeState });
    const noAuth = await fetch(
      `${base}/internal/ai-connections/runtime-state?backendKind=X`,
    );
    expect(noAuth.status).toBe(401);
    const postRes = await post(
      base,
      "/internal/ai-connections/runtime-state",
      VALID_BODY,
    );
    expect(postRes.status).toBe(404);
    expect(runtimeState).not.toHaveBeenCalled();
  });
});

describe("internal execute-stream endpoint", () => {
  async function collect(base, body) {
    const res = await post(base, "/internal/ai-connections/execute-stream", body);
    const text = await res.text();
    return text
      .split("\n")
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line));
  }

  it("streams normalized deltas then a canonical completed event", async () => {
    const executeTextStream = vi.fn(async ({ onEvent }) => {
      onEvent({ type: "text-delta", delta: "Hel" });
      onEvent({ type: "text-delta", delta: "lo" });
      onEvent({ type: "completed", text: "Hello" }); // parser terminal — superseded
      return { ok: true, text: "Hello", model: "m1", durationMs: 5 };
    });
    const base = await start({ executeTextStream });
    const lines = await collect(base, VALID_BODY);
    expect(lines).toEqual([
      { type: "text-delta", delta: "Hel" },
      { type: "text-delta", delta: "lo" },
      { type: "completed", text: "Hello", model: "m1", durationMs: 5 },
    ]);
    expect(executeTextStream).toHaveBeenCalledWith(
      expect.objectContaining({
        ticket: "t1",
        connectionId: "conn-1",
        model: "m1",
        prompt: "hello",
      }),
    );
  });

  it("emits a terminal error event when the service fails", async () => {
    const executeTextStream = vi.fn(async () => ({
      ok: false,
      code: "CONNECTION_DISCONNECTED",
    }));
    const base = await start({ executeTextStream });
    const lines = await collect(base, VALID_BODY);
    expect(lines).toEqual([
      { type: "error", code: "CONNECTION_DISCONNECTED" },
    ]);
  });

  it("forwards a valid ACCOUNT_BUSINESS_MCP bridge and rejects malformed or legacy shapes", async () => {
    const nativeEvent = {
      type: "native-event",
      version: 1,
      kind: "tool_call",
      conversationId: "conv-1",
      nativeSessionId: "business-turn-1",
      nativeTurnId: "turn-1",
      itemId: "item-1",
      payload: { tool: "today_plan", status: "running" },
    };
    const executeTextStream = vi.fn(async ({ onEvent }) => {
      onEvent(nativeEvent);
      return { ok: true, text: "done", model: "m1" };
    });
    const base = await start({ executeTextStream });
    const bridge = {
      url: "http://127.0.0.1:3737/api/internal/native-business-mcp",
      bearerTokenEnvVar: "VOCATRYA_NATIVE_BUSINESS_MCP_TOKEN",
      token: "nbt_x",
      allowedTools: ["today_plan"],
      unlockableTools: ["today_plan", "task_write"],
    };
    const businessTurn = {
      conversationId: "conv-1",
      turnKey: "turn-1",
      sessionId: "business-turn-1",
    };
    const body = {
      ...VALID_BODY,
      permissionScope: "ACCOUNT_BUSINESS_MCP",
      nativeBusinessMcp: bridge,
      businessTurn,
    };
    const lines = await collect(base, body);
    expect(lines).toEqual([
      nativeEvent,
      { type: "completed", text: "done", model: "m1" },
    ]);
    expect(executeTextStream).toHaveBeenCalledWith(
      expect.objectContaining({ nativeBusinessMcp: bridge, businessTurn }),
    );

    executeTextStream.mockClear();
    for (const mutation of [
      { permissionScope: "ACP_BUSINESS_MCP" },
      { nativeBusinessMcp: { ...bridge, unlockableTools: undefined } },
      { nativeBusinessMcp: { ...bridge, extra: true } },
      { businessTurn: { ...businessTurn, sessionId: "bad session" } },
      { businessTools: [] },
    ]) {
      const res = await post(base, "/internal/ai-connections/execute-stream", {
        ...body,
        ...mutation,
      });
      expect(res.status).toBe(403);
    }
    expect(executeTextStream).not.toHaveBeenCalled();
  });

  it("rejects structuredOutput on the streaming path", async () => {
    const executeTextStream = vi.fn();
    const base = await start({ executeTextStream });
    const res = await post(base, "/internal/ai-connections/execute-stream", {
      ...VALID_BODY,
      structuredOutput: { schema: { type: "object" }, schemaName: "x" },
    });
    expect(res.status).toBe(400);
    expect(executeTextStream).not.toHaveBeenCalled();
  });

  it("enforces the same auth and permission gates as /execute", async () => {
    const executeTextStream = vi.fn();
    const base = await start({ executeTextStream });
    const noAuth = await fetch(
      `${base}/internal/ai-connections/execute-stream`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(VALID_BODY),
      },
    );
    expect(noAuth.status).toBe(401);
    const denied = await post(base, "/internal/ai-connections/execute-stream", {
      ...VALID_BODY,
      permissionScope: "USER_SELECTED_FILES_READ",
    });
    expect(denied.status).toBe(403);
    expect(executeTextStream).not.toHaveBeenCalled();
  });

  it("forwards valid disableReasoning and maxOutputTokens on /execute and rejects invalid types", async () => {
    const executeText = vi.fn(async () => ({ ok: true, text: "ok", model: "m1" }));
    const base = await start({ executeText });
    const okRes = await post(base, "/internal/ai-connections/execute", {
      ...VALID_BODY,
      disableReasoning: true,
      maxOutputTokens: 160,
    });
    expect(okRes.status).toBe(200);
    expect(executeText).toHaveBeenCalledWith(
      expect.objectContaining({
        disableReasoning: true,
        maxOutputTokens: 160,
      }),
    );

    const badBool = await post(base, "/internal/ai-connections/execute", {
      ...VALID_BODY,
      disableReasoning: "yes",
    });
    expect(badBool.status).toBe(400);

    const badTokens = await post(base, "/internal/ai-connections/execute", {
      ...VALID_BODY,
      maxOutputTokens: -1,
    });
    expect(badTokens.status).toBe(400);
  });
});
