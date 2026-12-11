// Business TEXT_ONLY execution — desktop side. Verifies the executeText
// operation against fake adapters/runner: ticket redemption, connection
// status re-gate, managed env, fresh Vocatrya cwd, prompt-via-stdin, and
// the unified error taxonomy. No real runtime is spawned.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import serviceModule from "./connection-service.js";
import cacheModule from "./runtime-capability-cache.js";

const { createConnectionService } = serviceModule;
const { createCapabilityCache } = cacheModule;

const FAKE_EXE = "C:\\fake\\codex.exe";
const RP_A = "rp_11111111-1111-4111-8111-111111111111";

let profilesRoot;
let smokeWorkRoot;
let execWorkRoot;
let invocations;
let runnerScript;
let backend;
let service;

function runnerImpl(inv) {
  invocations.push({
    args: inv.args.slice(),
    env: { ...inv.env },
    cwd: inv.cwd,
    executable: inv.executable,
    stdinPipe: inv.stdinPipe,
    onStdinReady: inv.onStdinReady,
  });
  const head = inv.args.join(" ");
  for (const { match, respond } of runnerScript) {
    if (match(head, inv)) return respond(inv);
  }
  throw new Error(`No fake runner response for: ${head}`);
}

// Drives an invocation's declared stdin transport with a stub stream and
// returns what the child would have received plus the EOF flag.
function driveStdin(inv) {
  const stdin = { on() {}, ended: false, chunks: [],
    write(c) { this.chunks.push(String(c)); },
    end(c) { if (c !== undefined) this.chunks.push(String(c)); this.ended = true; } };
  inv.onStdinReady(stdin);
  return { prompt: stdin.chunks.join(""), ended: stdin.ended };
}

function respond(result) {
  return () =>
    Promise.resolve({ exitCode: 0, stdout: "", stderr: "", ...result });
}

function makeDeps() {
  return {
    platform: "win32",
    env: {
      PATH: "C:\\Windows",
      // Poison the ambient env — nothing credential-shaped may reach the
      // managed process environment.
      OPENAI_API_KEY: "sk-ambient",
      CODEX_API_KEY: "ambient",
      CODEX_ACCESS_TOKEN: "ambient",
      GITHUB_TOKEN: "ghp_ambient",
    },
    existsSyncImpl: (p) => p === FAKE_EXE,
    spawnSyncImpl: (cmd, args) => {
      if (cmd === "where.exe") return { status: 0, stdout: `${FAKE_EXE}\r\n` };
      return { status: 0, stdout: "codex-cli 0.165.0\n", stderr: "" };
    },
    runner: vi.fn(runnerImpl),
    // Existing streaming cases cover the one-shot app-server path
    // (busy-key fallback). Persistent reuse has its own suite.
    persistentCodexRuntime: false,
  };
}

function connectionRow(overrides = {}) {
  return {
    id: "conn-1",
    userId: "user-1",
    provider: "OPENAI",
    authType: "ACCOUNT_LOGIN",
    backendKind: "CODEX_RUNTIME",
    displayName: "ChatGPT via Codex",
    accountIdentity: "first@example.com",
    status: "CONNECTED",
    runtimeProfileRef: RP_A,
    lastVerifiedAt: null,
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

function resolveOk(overrides = {}) {
  return {
    ok: true,
    operationId: "op_exec_1",
    operation: "executeText",
    backendKind: "CODEX_RUNTIME",
    connection: connectionRow(),
    ...overrides,
  };
}

beforeEach(() => {
  profilesRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vocatrya-profiles-"));
  smokeWorkRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vocatrya-smoke-"));
  execWorkRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vocatrya-exec-"));
  invocations = [];
  backend = {
    resolveTicket: vi.fn(async () => resolveOk()),
    completeOperation: vi.fn(async () => ({ ok: true })),
  };
  service = createConnectionService({
    profilesRoot,
    smokeWorkRoot,
    execWorkRoot,
    backend,
    deps: makeDeps(),
  });
});

afterEach(() => {
  fs.rmSync(profilesRoot, { recursive: true, force: true });
  fs.rmSync(smokeWorkRoot, { recursive: true, force: true });
  fs.rmSync(execWorkRoot, { recursive: true, force: true });
});

function exec(overrides = {}) {
  return service.executeText({
    ticket: "t_exec",
    connectionId: "conn-1",
    model: "gpt-5.5",
    prompt: "Summarize this job",
    ...overrides,
  });
}

// Default fake: codex exec succeeds and writes last-message.txt into the
// invocation cwd (which must be a fresh dir under execWorkRoot).
function happyExec() {
  return [
    {
      match: (h) => h.includes("exec"),
      respond: (inv) => {
        fs.writeFileSync(
          path.join(inv.cwd, "last-message.txt"),
          "SCORES: match=90\n",
        );
        return Promise.resolve({ exitCode: 0, stdout: "", stderr: "" });
      },
    },
  ];
}

describe("executeText", () => {
  it("redeems the ticket, runs the locked-down invocation, returns text", async () => {
    runnerScript = happyExec();
    const result = await exec();
    expect(result.ok).toBe(true);
    expect(result.text).toBe("SCORES: match=90");
    expect(result.provider).toBe("OPENAI");
    expect(result.backendKind).toBe("CODEX_RUNTIME");
    expect(result.model).toBe("gpt-5.5");
    expect(result.connectionId).toBe("conn-1");
    expect(typeof result.durationMs).toBe("number");

    // Ticket redeemed as executeText and spent via completeOperation.
    expect(backend.resolveTicket).toHaveBeenCalledWith("t_exec");
    expect(backend.completeOperation).toHaveBeenCalledWith("op_exec_1", {
      outcome: "consumed",
    });

    const inv = invocations.find((i) => i.args.includes("exec"));
    expect(inv).toBeTruthy();
    // `codex exec -` — the prompt rides piped stdin to EOF, never inside
    // argv or a shell string.
    expect(inv.args).not.toContain("Summarize this job");
    const stdin = driveStdin(inv);
    expect(stdin.prompt).toBe("Summarize this job");
    expect(stdin.ended).toBe(true);
    expect(inv.args).toContain("-m");
    expect(inv.args).toContain("gpt-5.5");
    // Fresh Vocatrya-owned cwd under the exec root; cleaned up afterwards.
    expect(inv.cwd.startsWith(execWorkRoot)).toBe(true);
    expect(fs.existsSync(inv.cwd)).toBe(false);
    // Managed profile env; ambient credentials are stripped.
    expect(inv.env.CODEX_HOME.startsWith(profilesRoot)).toBe(true);
    for (const key of [
      "OPENAI_API_KEY",
      "CODEX_API_KEY",
      "CODEX_ACCESS_TOKEN",
      "GITHUB_TOKEN",
    ]) {
      expect(inv.env[key]).toBeUndefined();
    }
  });

  it("rejects a ticket minted for a different operation", async () => {
    backend.resolveTicket.mockResolvedValueOnce(
      resolveOk({ operation: "smoke" }),
    );
    const result = await exec();
    expect(result).toEqual({ ok: false, code: "INVALID_TICKET" });
    expect(backend.completeOperation).not.toHaveBeenCalled();
  });

  it("rejects a ticket bound to a different connectionId", async () => {
    const result = await exec({ connectionId: "conn-other" });
    expect(result).toEqual({ ok: false, code: "CONNECTION_NOT_FOUND" });
  });

  it("re-gates connection status without falling back", async () => {
    for (const [status, code] of [
      ["REAUTH_REQUIRED", "REAUTH_REQUIRED"],
      ["DISCONNECTED", "CONNECTION_DISCONNECTED"],
      ["ERROR", "CONNECTION_ERROR"],
    ]) {
      backend.resolveTicket.mockResolvedValueOnce(
        resolveOk({ connection: connectionRow({ status }) }),
      );
      const result = await exec();
      expect(result).toEqual({ ok: false, code });
      expect(invocations.find((i) => i.args.includes("exec"))).toBeUndefined();
    }
  });

  it("maps a timed-out run to AI_EXECUTION_TIMEOUT", async () => {
    runnerScript = [
      { match: (h) => h.includes("exec"), respond: respond({ timedOut: true }) },
    ];
    const result = await exec();
    expect(result).toEqual({ ok: false, code: "AI_EXECUTION_TIMEOUT" });
  });

  it("maps a failed run to INFERENCE_FAILED", async () => {
    runnerScript = [
      {
        match: (h) => h.includes("exec"),
        respond: respond({ exitCode: 1, stderr: "model not found" }),
      },
    ];
    const result = await exec();
    expect(result).toEqual({ ok: false, code: "INFERENCE_FAILED" });
  });

  it("emits sanitized diagnostics with stderr summary on failure", async () => {
    const events = [];
    const svc = createConnectionService({
      profilesRoot,
      smokeWorkRoot,
      execWorkRoot,
      backend,
      deps: makeDeps(),
      diag: (ev) => events.push(ev),
    });
    runnerScript = [
      {
        match: (h) => h.includes("exec"),
        respond: respond({ exitCode: 1, stderr: "model not found\\nerror details" }),
      },
    ];
    const result = await svc.executeText({
      ticket: "t_exec",
      connectionId: "conn-1",
      model: "gpt-5.5",
      prompt: "Summarize this job",
      structuredOutput: {
        schema: { type: "object", properties: { ok: { type: "boolean" } } },
        schemaName: "test_schema",
      },
    });
    expect(result).toEqual({ ok: false, code: "INFERENCE_FAILED" });
    const ev = events.find((e) => e.operation === "executeText" && e.exitCode === 1);
    expect(ev).toBeDefined();
    expect(ev.backendKind).toBe("CODEX_RUNTIME");
    expect(ev.provider).toBe("OPENAI");
    expect(ev.model).toBe("gpt-5.5");
    expect(ev.exitCode).toBe(1);
    expect(ev.hasStructuredOutput).toBe(true);
    expect(ev.schemaName).toBe("test_schema");
    expect(ev.stderrSummary).toContain("model not found");
  });

  it("maps reported adapter errors to INFERENCE_FAILED", async () => {
    runnerScript = [
      {
        match: (h) => h.includes("exec"),
        respond: (inv) => {
          fs.writeFileSync(path.join(inv.cwd, "last-message.txt"), "");
          return Promise.resolve({ exitCode: 0, stdout: "", stderr: "" });
        },
      },
    ];
    const result = await exec();
    expect(result).toEqual({ ok: false, code: "INFERENCE_FAILED" });
  });

  it("fails when the ticket cannot be resolved (backend down)", async () => {
    backend.resolveTicket.mockRejectedValueOnce(new Error("ECONNREFUSED"));
    const result = await exec();
    expect(result).toEqual({ ok: false, code: "BACKEND_UNAVAILABLE" });
  });

  it("never installs, logs in, or updates — only the exec invocation runs", async () => {
    runnerScript = happyExec();
    const result = await exec();
    expect(result.ok).toBe(true);
    const head = invocations.map((i) => i.args[0] ?? "").join("|");
    expect(head).not.toContain("install");
    expect(head).not.toContain("login");
    expect(head).not.toContain("update");
  });
});

describe("executeTextStream", () => {
  // Streaming probes use the in-process verificationProbe flag — the same
  // harness-only bypass the structured-output probe uses.
  const PROBE = { verificationProbe: true };

  // The codex adapter's streaming invocation is `app-server` stdio
  // JSON-RPC: the fake runner hands the driver a writable stdin stub and
  // answers the handshake — initialize → thread/start → turn/start —
  // pushing scripted server notifications through the stdout observer.
  // `onTurn` runs once turn/start resolves, so notification streams can
  // be scripted per-test.
  function appServerScript({ onTurn, tail = {} }) {
    return [
      {
        match: (h) => h.includes("app-server"),
        respond: (inv) => {
          let buf = "";
          const stdin = {
            ended: false,
            write(chunk) {
              buf += chunk;
              let nl;
              while ((nl = buf.indexOf("\n")) >= 0) {
                const line = buf.slice(0, nl);
                buf = buf.slice(nl + 1);
                const msg = JSON.parse(line);
                if (msg.id === undefined) continue; // `initialized`
                const resultFor = {
                  initialize: {},
                  "thread/start": {
                    thread: { id: "thr_1" },
                    model: "gpt-5.5",
                    sandbox: { type: "readOnly", networkAccess: false },
                    approvalPolicy: "never",
                  },
                  "turn/start": {
                    turn: { id: "turn_1", status: "inProgress" },
                  },
                }[msg.method];
                inv.onStdout(
                  Buffer.from(JSON.stringify({ id: msg.id, result: resultFor }) + "\n"),
                );
                if (msg.method === "turn/start") onTurn?.(inv, stdin);
              }
            },
            end() {
              this.ended = true;
            },
          };
          inv.onStdinReady(stdin);
          return Promise.resolve({
            exitCode: 0,
            stdout: "",
            stderr: "",
            ...tail.result,
          });
        },
      },
    ];
  }

  const line = (obj) => JSON.stringify(obj) + "\n";

  function streamExec(overrides = {}) {
    return service.executeTextStream({
      ticket: "t_exec",
      connectionId: "conn-1",
      model: "gpt-5.5",
      prompt: "Summarize this job",
      ...overrides,
    });
  }

  const BUSINESS_MCP = {
    url: "http://127.0.0.1:43115/api/internal/native-business-mcp",
    bearerTokenEnvVar: "VOCATRYA_NATIVE_BUSINESS_MCP_TOKEN",
    token: "nbt_secret_turn_ticket",
    allowedTools: ["today_plan", "load_tool_group"],
    unlockableTools: ["today_plan", "load_tool_group", "task_write"],
  };
  const BUSINESS_TURN = {
    conversationId: "conv-1",
    turnKey: "turn-1",
    sessionId: "business-turn-1",
  };

  function businessService({ backendKind, provider, displayName, version }) {
    backend.resolveTicket.mockResolvedValue(
      resolveOk({
        backendKind,
        connection: connectionRow({ backendKind, provider, displayName }),
      }),
    );
    return createConnectionService({
      profilesRoot,
      smokeWorkRoot,
      execWorkRoot,
      backend,
      deps: {
        ...makeDeps(),
        spawnSyncImpl: (cmd) =>
          cmd === "where.exe"
            ? { status: 0, stdout: `${FAKE_EXE}\r\n` }
            : { status: 0, stdout: `${version}\n`, stderr: "" },
      },
    });
  }

  function businessExec(svc, overrides = {}) {
    return svc.executeTextStream({
      ticket: "t_exec",
      connectionId: "conn-1",
      model: "model-x",
      prompt: "创建今日待办",
      nativeBusinessMcp: BUSINESS_MCP,
      businessTurn: BUSINESS_TURN,
      ...overrides,
    });
  }

  it("probes a drifted Codex version and refuses business streaming when the probe fails", async () => {
    // An unseeded Codex build triggers the one-time capability probe inside
    // an isolated probe dir; if the probe fails (here, no mock response),
    // the business streaming turn is refused and never runs.
    runnerScript = [];
    const drifted = createConnectionService({
      profilesRoot,
      smokeWorkRoot,
      execWorkRoot,
      backend,
      deps: {
        ...makeDeps(),
        capabilityCache: createCapabilityCache({}),
        spawnSyncImpl: (cmd, args) => {
          if (cmd === "where.exe")
            return { status: 0, stdout: `${FAKE_EXE}\r\n` };
          return { status: 0, stdout: "codex-cli 9.9.9\n", stderr: "" };
        },
      },
    });
    const result = await drifted.executeTextStream({
      ticket: "t_exec",
      connectionId: "conn-1",
      model: "gpt-5.5",
      prompt: "Summarize this job",
    });
    expect(result).toEqual({ ok: false, code: "STREAMING_NOT_VERIFIED" });
    const appServerInvocations = invocations.filter((i) =>
      i.args.includes("app-server"),
    );
    expect(appServerInvocations).toHaveLength(1);
    expect(appServerInvocations[0].cwd).toContain("codex_runtime-probe-");
  });

  it("drives the JSON-RPC handshake, streams deltas, reconciles on the wire", async () => {
    let seenStdin;
    runnerScript = appServerScript({
      onTurn: (inv, stdin) => {
        seenStdin = stdin;
        // Protocol diagnostics and retried transport errors ride the same
        // stream — they never become content.
        inv.onStdout(
          Buffer.from(
            line({ method: "thread/status/changed", params: {} }) +
              line({ method: "error", params: { willRetry: true, error: {} } }) +
              line({
                method: "item/agentMessage/delta",
                params: { itemId: "i1", delta: "Hel" },
              }),
          ),
        );
        inv.onStdout(
          Buffer.from(
            line({
              method: "item/agentMessage/delta",
              params: { itemId: "i1", delta: "lo" },
            }) +
              line({
                method: "item/completed",
                params: {
                  item: { id: "i1", type: "agentMessage", text: "Hello" },
                },
              }) +
              line({
                method: "turn/completed",
                params: { turn: { id: "turn_1", status: "completed" } },
              }),
          ),
        );
      },
    });
    const seen = [];
    const result = await streamExec({
      ...PROBE,
      onEvent: (e) => seen.push(e),
    });
    expect(result.ok).toBe(true);
    expect(result.text).toBe("Hello");
    expect(result.stream.deltaCount).toBe(2);
    expect(result.stream.deltaChunkCount).toBe(2);
    expect(result.stream.reconstruction).toBe("MATCH");
    expect(result.stream.mechanism).toBe("codex app-server");
    expect(
      seen.filter((e) => e.type === "text-delta").map((e) => e.delta),
    ).toEqual(["Hel", "lo"]);
    expect(seen.at(-1).type).toBe("completed");
    // turn/completed ended stdin — the managed server exits on EOF.
    expect(seenStdin.ended).toBe(true);
    // The invocation is app-server stdio, not exec --json.
    const inv = invocations.find((i) => i.args.includes("app-server"));
    expect(inv.args.join(" ")).toContain("--listen stdio://");
    expect(inv.args.join(" ")).not.toContain("--json");
    expect(inv.cwd.startsWith(execWorkRoot)).toBe(true);
  });

  it("drives Antigravity stream-json stdin/stdout and reconciles deltas", async () => {
    const localAppData = fs.mkdtempSync(path.join(os.tmpdir(), "agy-localapp-"));
    const agyBin = path.join(localAppData, "agy", "bin");
    fs.mkdirSync(agyBin, { recursive: true });
    const agyExe = path.join(agyBin, "agy.exe");
    fs.writeFileSync(agyExe, "");
    backend.resolveTicket.mockResolvedValue(
      resolveOk({
        backendKind: "ANTIGRAVITY_RUNTIME",
        connection: connectionRow({
          provider: "ANTIGRAVITY",
          backendKind: "ANTIGRAVITY_RUNTIME",
          displayName: "Antigravity",
        }),
      }),
    );
    service = createConnectionService({
      profilesRoot,
      smokeWorkRoot,
      execWorkRoot,
      backend,
      deps: {
        ...makeDeps(),
        env: {
          ...makeDeps().env,
          LOCALAPPDATA: localAppData,
          GOOGLE_API_KEY: "secret",
        },
        existsSyncImpl: undefined,
        spawnSyncImpl: () => ({ status: 0, stdout: "agy 1.5.20\n", stderr: "" }),
      },
    });

    let stdinPayload = "";
    runnerScript = [
      {
        match: (h) => h.includes("--print="),
        respond: (inv) => {
          inv.onStdinReady({
            on() {},
            write(chunk) {
              stdinPayload += String(chunk);
            },
            end(chunk) {
              if (chunk !== undefined) stdinPayload += String(chunk);
            },
          });
          inv.onStdout(
            Buffer.from(
              line({ event: "init", init: { cwd: inv.cwd } }) +
                line({
                  event: "step_update",
                  step_update: { step_index: 1, state: "RUNNING", step_type: "agent_response", text_delta: "Hel" },
                }) +
                line({
                  event: "step_update",
                  step_update: { step_index: 1, state: "DONE", step_type: "agent_response", text_delta: "lo" },
                }),
            ),
          );
          inv.onStdout(
            Buffer.from(
              line({
                event: "result",
                result: { status: "SUCCESS", response: "Hello" },
              }),
            ),
          );
          return Promise.resolve({ exitCode: 0, stdout: "", stderr: "" });
        },
      },
    ];
    const seen = [];
    const result = await streamExec({
      ...PROBE,
      model: "gemini-3.8-flash-low",
      onEvent: (event) => seen.push(event),
    });
    expect(result.ok).toBe(true);
    expect(result.text).toBe("Hello");
    expect(result.backendKind).toBe("ANTIGRAVITY_RUNTIME");
    expect(result.stream.deltaCount).toBe(2);
    expect(result.stream.reconstruction).toBe("MATCH");
    expect(result.stream.mechanism).toBe(
      "agy --print= --input-format stream-json --output-format stream-json",
    );
    expect(seen.filter((e) => e.type === "text-delta").map((e) => e.delta)).toEqual([
      "Hel",
      "lo",
    ]);
    expect(seen.at(-1)).toMatchObject({ type: "completed", text: "Hello" });

    const inv = invocations.find((i) => i.args.includes("--print="));
    expect(inv.executable).toBe(agyExe);
    expect(inv.args).toContain("--input-format");
    expect(inv.args).toContain("--output-format");
    expect(inv.args).toContain("--sandbox");
    expect(inv.args).toContain("--disable-slash-commands");
    expect(inv.args).toContain("gemini-3.8-flash-low");
    expect(inv.env.GOOGLE_API_KEY).toBeUndefined();
    expect(JSON.parse(stdinPayload)).toEqual({
      event: "user",
      message: {
        role: "user",
        content: [{ type: "text", text: "Summarize this job" }],
      },
    });
    fs.rmSync(localAppData, { recursive: true, force: true });
  });

  it("runs Claude through the strict single-turn business MCP invocation and forwards native tool events", async () => {
    const svc = businessService({
      backendKind: "CLAUDE_RUNTIME",
      provider: "ANTHROPIC",
      displayName: "Claude",
      version: "claude 2.1.203",
    });
    let configRaw = "";
    runnerScript = [
      {
        match: (h, inv) => h.includes("--strict-mcp-config") && inv.args.includes("--mcp-config"),
        respond: (inv) => {
          const configPath = inv.args[inv.args.indexOf("--mcp-config") + 1];
          configRaw = fs.readFileSync(configPath, "utf8");
          inv.onStdout(
            Buffer.from(
              line({
                type: "assistant",
                message: {
                  id: "msg-1",
                  content: [
                    {
                      type: "tool_use",
                      id: "toolu-load",
                      name: "mcp__vocatrya_business__load_tool_group",
                      input: { group: "tasks" },
                    },
                  ],
                },
              }) +
                line({
                  type: "user",
                  message: {
                    content: [
                      {
                        type: "tool_result",
                        tool_use_id: "toolu-load",
                        content: [{ type: "text", text: '{"status":"ok"}' }],
                      },
                    ],
                  },
                }) +
                line({
                  type: "assistant",
                  message: {
                    id: "msg-2",
                    content: [
                      {
                        type: "tool_use",
                        id: "toolu-task",
                        name: "mcp__vocatrya_business__task_write",
                        input: { action: "create", title: "听完 4 个 AI 产品录音" },
                      },
                    ],
                  },
                }) +
                line({
                  type: "user",
                  message: {
                    content: [
                      {
                        type: "tool_result",
                        tool_use_id: "toolu-task",
                        content: [{ type: "text", text: '{"status":"approval_required","proposalId":"prop-1"}' }],
                      },
                    ],
                  },
                }) +
                line({
                  type: "stream_event",
                  event: { type: "content_block_delta", delta: { type: "text_delta", text: "已生成待确认方案。" } },
                }) +
                line({ type: "result", subtype: "success", is_error: false, result: "已生成待确认方案。" }),
            ),
          );
          return Promise.resolve({ exitCode: 0, stdout: "", stderr: "" });
        },
      },
    ];
    const seen = [];
    const result = await businessExec(svc, {
      model: "sonnet",
      onEvent: (event) => seen.push(event),
    });
    expect(result.ok).toBe(true);
    expect(result.text).toBe("已生成待确认方案。");
    const inv = invocations.find((i) => i.args.includes("--strict-mcp-config"));
    expect(inv.args[inv.args.indexOf("--tools") + 1]).toBe("");
    expect(inv.args[inv.args.indexOf("--allowedTools") + 1]).toBe("mcp__vocatrya_business__*");
    expect(inv.env.VOCATRYA_NATIVE_BUSINESS_MCP_TOKEN).toBe(BUSINESS_MCP.token);
    expect(inv.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(configRaw).not.toContain(BUSINESS_MCP.token);
    expect(JSON.parse(configRaw)).toEqual({
      mcpServers: {
        vocatrya_business: {
          type: "http",
          url: BUSINESS_MCP.url,
          headers: {
            Authorization: "Bearer ${VOCATRYA_NATIVE_BUSINESS_MCP_TOKEN}",
          },
        },
      },
    });
    const native = seen.filter((event) => event.type === "native-event");
    expect(native.map((event) => [event.kind, event.payload.tool, event.payload.status])).toEqual([
      ["tool_call", "load_tool_group", "running"],
      ["tool_result", "load_tool_group", "completed"],
      ["tool_call", "task_write", "running"],
      ["tool_result", "task_write", "completed"],
    ]);
    expect(native[0]).toMatchObject({
      conversationId: BUSINESS_TURN.conversationId,
      nativeSessionId: BUSINESS_TURN.sessionId,
      nativeTurnId: BUSINESS_TURN.turnKey,
    });
  });

  it("runs OpenCode with a turn-local lockdown config and parses same-turn tool events", async () => {
    const svc = businessService({
      backendKind: "OPENCODE_RUNTIME",
      provider: "OPENCODE_GO",
      displayName: "OpenCode Go",
      version: "opencode 1.19.6",
    });
    let configRaw = "";
    runnerScript = [
      {
        match: (h) => h.startsWith("run "),
        respond: (inv) => {
          configRaw = fs.readFileSync(
            path.join(inv.env.OPENCODE_CONFIG_DIR, "opencode.json"),
            "utf8",
          );
          inv.onStdout(
            Buffer.from(
              line({ type: "step_start", part: { id: "step-1" } }) +
                line({
                  type: "tool_use",
                  part: {
                    callID: "call-task",
                    tool: "vocatrya_business_task_write",
                    state: {
                      status: "completed",
                      input: { action: "create", title: "听完 4 个 AI 产品录音" },
                      output: '{"status":"approval_required","proposalId":"prop-1"}',
                    },
                  },
                }) +
                line({ type: "text", part: { id: "text-1", type: "text", text: "已生成待确认方案。" } }) +
                line({ type: "step_finish", part: { id: "step-1" } }),
            ),
          );
          return Promise.resolve({ exitCode: 0, stdout: "", stderr: "" });
        },
      },
    ];
    const seen = [];
    const result = await businessExec(svc, {
      model: "opencode-go/kimi-k2.5",
      onEvent: (event) => seen.push(event),
    });
    expect(result.ok).toBe(true);
    expect(result.text).toBe("已生成待确认方案。");
    const inv = invocations.find((i) => i.args[0] === "run");
    expect(inv.args).toContain("--pure");
    expect(inv.args).not.toContain("--auto");
    expect(inv.env.VOCATRYA_NATIVE_BUSINESS_MCP_TOKEN).toBe(BUSINESS_MCP.token);
    expect(inv.env.OPENCODE_DISABLE_PROJECT_CONFIG).toBe("1");
    expect(inv.env.OPENCODE_DISABLE_EXTERNAL_SKILLS).toBe("1");
    expect(configRaw).not.toContain(BUSINESS_MCP.token);
    const config = JSON.parse(configRaw);
    expect(config.mcp.servers.vocatrya_business).toMatchObject({
      type: "remote",
      url: BUSINESS_MCP.url,
      oauth: false,
    });
    expect(config.mcp.servers.vocatrya_business.codemode).toBeUndefined();
    expect(config.mcp.servers.vocatrya_business.pool).toBeUndefined();
    expect(config.mcp.servers.vocatrya_business.timeout).toBeUndefined();
    expect(config.permission).toEqual({
      "*": "deny",
      vocatrya_business_today_plan: "allow",
      vocatrya_business_load_tool_group: "allow",
      vocatrya_business_task_write: "allow",
    });
    expect(config.permissions).toBeUndefined();
    expect(seen.filter((event) => event.type === "native-event").map((event) => event.payload.tool)).toEqual([
      "task_write",
      "task_write",
    ]);
  });

  it("fails fast for unsupported adapters, old CLI versions, malformed turn context, and explicit vendor tool/bridge errors", async () => {
    const malformed = await streamExec({
      nativeBusinessMcp: BUSINESS_MCP,
      businessTurn: { ...BUSINESS_TURN, sessionId: "bad session" },
    });
    expect(malformed).toEqual({ ok: false, code: "PERMISSION_BOUNDARY_NOT_READY" });

    const turnWithoutBridge = await streamExec({ businessTurn: BUSINESS_TURN });
    expect(turnWithoutBridge).toEqual({ ok: false, code: "PERMISSION_BOUNDARY_NOT_READY" });

    backend.resolveTicket.mockResolvedValue(resolveOk());
    const unsupported = await streamExec({
      nativeBusinessMcp: BUSINESS_MCP,
      businessTurn: BUSINESS_TURN,
    });
    expect(unsupported).toEqual({ ok: false, code: "PERMISSION_BOUNDARY_NOT_READY" });

    const oldOpencode = businessService({
      backendKind: "OPENCODE_RUNTIME",
      provider: "OPENCODE_GO",
      displayName: "OpenCode Go",
      version: "opencode 1.19.5",
    });
    const oldResult = await businessExec(oldOpencode, { model: "opencode-go/kimi-k2.5" });
    expect(oldResult).toEqual({ ok: false, code: "RUNTIME_UPDATE_REQUIRED" });

    const toolless = businessService({
      backendKind: "OPENCODE_RUNTIME",
      provider: "OPENCODE_GO",
      displayName: "OpenCode Go",
      version: "opencode 1.19.6",
    });
    runnerScript = [
      {
        match: (h) => h.startsWith("run "),
        respond: respond({ exitCode: 1, stderr: "The selected model does not support tools" }),
      },
    ];
    const unsupportedModel = await businessExec(toolless, { model: "opencode-go/kimi-k2.5" });
    expect(unsupportedModel).toMatchObject({ ok: false, code: "TOOLS_NOT_SUPPORTED" });

    const bridgeDown = businessService({
      backendKind: "OPENCODE_RUNTIME",
      provider: "OPENCODE_GO",
      displayName: "OpenCode Go",
      version: "opencode 1.19.6",
    });
    runnerScript = [
      {
        match: (h) => h.startsWith("run "),
        respond: respond({ exitCode: 1, stderr: "MCP server vocatrya_business handshake failed: 401 Unauthorized" }),
      },
    ];
    const handshake = await businessExec(bridgeDown, { model: "opencode-go/kimi-k2.5" });
    expect(handshake).toMatchObject({ ok: false, code: "TOOL_BRIDGE_UNAVAILABLE" });
  });

  it("reports native business MCP readiness through runtimeState", () => {
    const opencodeSvc = businessService({
      backendKind: "OPENCODE_RUNTIME",
      provider: "OPENCODE_GO",
      displayName: "OpenCode Go",
      version: "opencode 1.19.6",
    });
    expect(
      opencodeSvc.runtimeState({
        backendKind: "OPENCODE_RUNTIME",
        accountProvider: "OPENCODE_GO",
      }),
    ).toMatchObject({
      ok: true,
      runtimeVersion: "1.19.6",
      runtimeReady: true,
      nativeBusinessMcp: {
        supported: true,
        minVersion: "1.19.6",
      },
    });
    const devinSvc = businessService({
      backendKind: "DEVIN_RUNTIME",
      provider: "DEVIN",
      displayName: "Devin",
      version: "devin 3000.15.14",
    });
    expect(
      devinSvc.runtimeState({
        backendKind: "DEVIN_RUNTIME",
        accountProvider: "DEVIN",
      }),
    ).toMatchObject({
      ok: true,
      runtimeVersion: "3000.15.14",
      runtimeReady: true,
      nativeBusinessMcp: {
        supported: true,
        minVersion: "3000.15.14",
      },
    });
    expect(
      service.runtimeState({ backendKind: "CODEX_RUNTIME", accountProvider: "OPENAI" })
        .nativeBusinessMcp.supported,
    ).toBe(false);
  });

  it("aborts on signal — terminal ABORTED, no late deltas delivered", async () => {
    runnerScript = [
      {
        match: (h) => h.includes("app-server"),
        respond: (inv) => {
          let buf = "";
          const stdin = {
            ended: false,
            write(chunk) {
              buf += chunk;
              for (const line of buf.split("\n").filter(Boolean)) {
                const msg = JSON.parse(line);
                if (msg.id === undefined) continue;
                if (msg.method === "turn/start") {
                  inv.onStdout(
                    Buffer.from(
                      JSON.stringify({
                        id: msg.id,
                        result: { turn: { id: "t" } },
                      }) + "\n",
                    ),
                  );
                  // First delta delivers; the abort fires synchronously
                  // inside the observer — the second chunk is suppressed.
                  inv.onStdout(
                    Buffer.from(
                      JSON.stringify({
                        method: "item/agentMessage/delta",
                        params: { itemId: "i1", delta: "Hel" },
                      }) + "\n",
                    ),
                  );
                  expect(inv.signal.aborted).toBe(true);
                  inv.onStdout(
                    Buffer.from(
                      JSON.stringify({
                        method: "item/agentMessage/delta",
                        params: { itemId: "i1", delta: "lo!" },
                      }) + "\n",
                    ),
                  );
                  continue;
                }
                inv.onStdout(
                  Buffer.from(
                    JSON.stringify({
                      id: msg.id,
                      result:
                        msg.method === "thread/start"
                          ? { thread: { id: "thr_1" } }
                          : {},
                    }) + "\n",
                  ),
                );
              }
              buf = "";
            },
            end() {
              this.ended = true;
            },
          };
          inv.onStdinReady(stdin);
          return Promise.resolve({
            exitCode: null,
            stdout: "",
            stderr: "",
            aborted: true,
          });
        },
      },
    ];
    const controller = new AbortController();
    const seen = [];
    const result = await streamExec({
      ...PROBE,
      signal: controller.signal,
      onEvent: (e) => {
        seen.push(e);
        if (e.type === "text-delta") controller.abort();
      },
    });
    expect(result.ok).toBe(false);
    expect(result.code).toBe("ABORTED");
    expect(result.stream.aborted).toBe(true);
    // Exactly one delta was delivered; nothing arrives after the abort.
    expect(seen.filter((e) => e.type === "text-delta")).toHaveLength(1);
    expect(seen.at(-1)).toMatchObject({ type: "error", code: "ABORTED" });
  });

  it("fails closed when the delta channel disagrees with item/completed", async () => {
    runnerScript = appServerScript({
      onTurn: (inv) => {
        inv.onStdout(
          Buffer.from(
            line({
              method: "item/agentMessage/delta",
              params: { itemId: "i1", delta: "Hello" },
            }) +
              line({
                method: "item/completed",
                params: {
                  item: { id: "i1", type: "agentMessage", text: "rewritten" },
                },
              }) +
              line({
                method: "turn/completed",
                params: { turn: { id: "t", status: "completed" } },
              }),
          ),
        );
      },
    });
    const result = await streamExec(PROBE);
    expect(result.ok).toBe(false);
    expect(result.code).toBe("STREAM_COMPLETION_INCONSISTENT");
  });

  it("a server that exits mid-turn without turn/completed fails the run", async () => {
    runnerScript = appServerScript({
      onTurn: (inv) => {
        // Partial deltas then silence: stdin EOF / crash ends the process.
        inv.onStdout(
          Buffer.from(
            line({
              method: "item/agentMessage/delta",
              params: { itemId: "i1", delta: "partial" },
            }),
          ),
        );
      },
    });
    const result = await streamExec(PROBE);
    expect(result.ok).toBe(false);
    expect(result.code).toBe("INFERENCE_FAILED");
  });
});

describe("executeText structuredOutput contract", () => {
  const SCHEMA = {
    type: "object",
    additionalProperties: false,
    properties: { name: { type: "string" } },
    required: ["name"],
  };
  // These transport-contract tests exercise the schema mechanism itself —
  // the in-process verificationProbe flag bypasses the business
  // verification gate the same way scripts/structured-output-probe.mts
  // does (the HTTP endpoint can never set it).
  const PROBE = { verificationProbe: true };

  it("native runtime (codex): schema rides --output-schema inside the fresh workDir", async () => {
    runnerScript = happyExec();
    const result = await exec({
      structuredOutput: { schema: SCHEMA, schemaName: "VocatryaProbe" },
      ...PROBE,
    });
    expect(result.ok).toBe(true);
    expect(result.structuredStrategy).toBe("NATIVE_JSON_SCHEMA");

    const inv = invocations.find((i) => i.args.includes("exec"));
    const idx = inv.args.indexOf("--output-schema");
    expect(idx).toBeGreaterThan(-1);
    const schemaPath = inv.args[idx + 1];
    // Vocatrya-owned path inside the (now cleaned) fresh exec cwd.
    expect(schemaPath.startsWith(execWorkRoot)).toBe(true);
    expect(schemaPath.endsWith("VocatryaProbe.schema.json")).toBe(true);
    // The text invocation ends with `codex exec -`; the prompt arrives
    // through piped stdin.
    expect(inv.args[inv.args.length - 1]).toBe("-");
    const stdin = driveStdin(inv);
    expect(stdin.prompt).toBe("Summarize this job");
  });

  it("prompt-only runtime (opencode): same payload, plain text invocation, PROMPT_AND_VALIDATE", async () => {
    const svc = createConnectionService({
      profilesRoot,
      smokeWorkRoot,
      execWorkRoot,
      backend,
      deps: {
        ...makeDeps(),
        spawnSyncImpl: (cmd) =>
          cmd === "where.exe"
            ? { status: 0, stdout: `${FAKE_EXE}\r\n` }
            : { status: 0, stdout: "1.18.31\n", stderr: "" },
      },
    });
    backend.resolveTicket.mockResolvedValue(
      resolveOk({
        backendKind: "OPENCODE_RUNTIME",
        connection: connectionRow({
          backendKind: "OPENCODE_RUNTIME",
          provider: "OPENCODE_GO",
          displayName: "OpenCode Go",
        }),
      }),
    );
    runnerScript = [
      {
        match: (h) => h.startsWith("run "),
        respond: respond({
          stdout:
            '{"type":"text","part":{"text":"{\\"name\\":\\"x\\",\\"score\\":1,\\"status\\":\\"PASS\\"}"}}',
        }),
      },
    ];
    const result = await svc.executeText({
      ticket: "t",
      connectionId: "conn-1",
      model: "opencode-go/kimi-k2.5",
      prompt: "task",
      structuredOutput: { schema: SCHEMA, schemaName: "VocatryaProbe" },
      verificationProbe: true,
    });
    expect(result.ok).toBe(true);
    expect(result.structuredStrategy).toBe("PROMPT_AND_VALIDATE");
    expect(result.text).toBe('{"name":"x","score":1,"status":"PASS"}');
    const inv = invocations.find((i) => i.args[0] === "run");
    expect(inv.args.join(" ")).not.toContain("--output-schema");
    expect(inv.args.join(" ")).not.toContain("--json-schema");
  });

  it("plain TEXT_ONLY requests carry no structuredStrategy", async () => {
    runnerScript = happyExec();
    const result = await exec();
    expect(result.ok).toBe(true);
    expect(result.structuredStrategy).toBeNull();
  });
});

describe("executeText structured verification gate", () => {
  const SCHEMA = {
    type: "object",
    properties: { name: { type: "string" } },
    required: ["name"],
  };
  const STRUCTURED = { schema: SCHEMA, schemaName: "VocatryaProbe" };

  function devinService(version = "3000.10.31", extraDeps = {}) {
    backend.resolveTicket.mockResolvedValue(
      resolveOk({
        backendKind: "DEVIN_RUNTIME",
        connection: connectionRow({
          backendKind: "DEVIN_RUNTIME",
          provider: "DEVIN",
          displayName: "Devin",
        }),
      }),
    );
    return createConnectionService({
      profilesRoot,
      smokeWorkRoot,
      execWorkRoot,
      backend,
      deps: {
        platform: "win32",
        env: { PATH: "C:\\Windows" },
        existsSyncImpl: (p) => p === FAKE_EXE,
        spawnSyncImpl: (cmd) =>
          cmd === "where.exe"
            ? { status: 0, stdout: `${FAKE_EXE}\r\n` }
            : { status: 0, stdout: `devin ${version}\n`, stderr: "" },
        runner: vi.fn(runnerImpl),
        // Fresh in-memory cache per service: seeds only, no disk.
        capabilityCache: createCapabilityCache({}),
        ...extraDeps,
      },
    });
  }

  function devinExec(svc, overrides = {}) {
    return svc.executeText({
      ticket: "t",
      connectionId: "conn-1",
      model: "claude-opus-5-5-medium",
      prompt: "task",
      structuredOutput: STRUCTURED,
      ...overrides,
    });
  }

  it("probes a drifted Codex version and refuses structured execution when the probe fails", async () => {
    // An unseeded Codex version triggers the isolated structured probe once;
    // when it fails, the business structured call never executes.
    const drifted = createConnectionService({
      profilesRoot,
      smokeWorkRoot,
      execWorkRoot,
      backend,
      deps: {
        ...makeDeps(),
        capabilityCache: createCapabilityCache({}),
        spawnSyncImpl: (cmd, args) => {
          if (cmd === "where.exe") {
            return { status: 0, stdout: `${FAKE_EXE}\r\n` };
          }
          return { status: 0, stdout: "codex-cli 0.155.0\n", stderr: "" };
        },
      },
    });
    const result = await drifted.executeText({
      ticket: "t_exec",
      connectionId: "conn-1",
      model: "gpt-5.5",
      prompt: "Summarize this job",
      structuredOutput: STRUCTURED,
    });
    expect(result).toEqual({
      ok: false,
      code: "STRUCTURED_OUTPUT_NOT_VERIFIED",
    });
    const execInvocations = invocations.filter((i) => i.args.includes("exec"));
    expect(execInvocations).toHaveLength(1);
    expect(execInvocations[0].cwd).toContain("codex_runtime-probe-");
  });

  it("runs structured execution on the verified Codex version", async () => {
    runnerScript = happyExec();
    const result = await exec({ structuredOutput: STRUCTURED });
    expect(result.ok).toBe(true);
    expect(result.structuredStrategy).toBe("NATIVE_JSON_SCHEMA");
  });

  it("verified Devin runtime + matching version runs PROMPT_AND_VALIDATE", async () => {
    const svc = devinService("3000.10.31");
    runnerScript = [
      {
        match: (h) => h.includes("whoami"),
        respond: respond({ stdout: '{"org_id":"o1"}' }),
      },
      {
        match: (h) => h.startsWith("-p"),
        respond: respond({ stdout: '{"name":"x"}' }),
      },
    ];
    const result = await devinExec(svc);
    expect(result.ok).toBe(true);
    expect(result.text).toBe('{"name":"x"}');
    expect(result.structuredStrategy).toBe("PROMPT_AND_VALIDATE");
    const inv = invocations.find((i) => i.args[0] === "-p");
    expect(inv.cwd.startsWith(execWorkRoot)).toBe(true);
  });

  const PROBE_OK = '{"probe":"VOCATRYA_CAPABILITY_PROBE","ok":true}';
  const probeCalls = () =>
    invocations.filter((i) => i.args.includes("--prompt-file") && i.args[0] === "-p");

  it("unknown version: runs one self-check probe, caches PASS, then runs the request", async () => {
    const cache = createCapabilityCache({});
    const svc = devinService("3000.99.1", { capabilityCache: cache });
    let n = 0;
    runnerScript = [
      { match: (h) => h.includes("whoami"), respond: respond({ stdout: '{"org_id":"o1"}' }) },
      {
        match: (h) => h.startsWith("-p"),
        respond: (inv) => {
          n += 1;
          // First -p call is the probe, second the real request.
          const out = n === 1 ? PROBE_OK : '{"name":"x"}';
          inv.onStdout?.(Buffer.from(out));
          return Promise.resolve({ exitCode: 0, stdout: out, stderr: "" });
        },
      },
    ];
    const first = await devinExec(svc);
    expect(first.ok).toBe(true);
    expect(first.text).toBe('{"name":"x"}');
    expect(n).toBe(2);
    expect(cache.verdict("DEVIN_RUNTIME", "3000.99.1", "structured")).toBe("PASS");
    // Second request: cache hit, no further probe.
    const second = await devinExec(svc);
    expect(second.ok).toBe(true);
    expect(n).toBe(3);
  });

  it("unknown version: failed self-check refuses and is cached (no re-probe)", async () => {
    const cache = createCapabilityCache({});
    const svc = devinService("3000.99.2", { capabilityCache: cache });
    let n = 0;
    runnerScript = [
      { match: (h) => h.includes("whoami"), respond: respond({ stdout: '{"org_id":"o1"}' }) },
      {
        match: (h) => h.startsWith("-p"),
        respond: (inv) => {
          n += 1;
          inv.onStdout?.(Buffer.from("not json"));
          return Promise.resolve({ exitCode: 0, stdout: "not json", stderr: "" });
        },
      },
    ];
    const result = await devinExec(svc);
    expect(result).toEqual({ ok: false, code: "STRUCTURED_OUTPUT_NOT_VERIFIED" });
    expect(cache.verdict("DEVIN_RUNTIME", "3000.99.2", "structured")).toBe("FAIL");
    await devinExec(svc);
    expect(n).toBe(1);
  });

  it("seeded version: cache hit runs without any probe", async () => {
    const svc = devinService("3000.10.31");
    runnerScript = [
      { match: (h) => h.includes("whoami"), respond: respond({ stdout: '{"org_id":"o1"}' }) },
      { match: (h) => h.startsWith("-p"), respond: respond({ stdout: '{"name":"x"}' }) },
    ];
    const result = await devinExec(svc);
    expect(result.ok).toBe(true);
    expect(probeCalls()).toHaveLength(1);
  });

  it("verificationProbe bypasses the gate (in-process harness only)", async () => {
    const svc = devinService("3000.10.30");
    runnerScript = [
      {
        match: (h) => h.includes("whoami"),
        respond: respond({ exitCode: 1 }),
      },
      {
        match: (h) => h.startsWith("-p"),
        respond: respond({ stdout: '{"name":"x"}' }),
      },
    ];
    const result = await devinExec(svc, { verificationProbe: true });
    expect(result.ok).toBe(true);
    expect(result.structuredStrategy).toBe("PROMPT_AND_VALIDATE");
  });

  it("grok: overlays PENDING as eligible, probes streaming & structured once, caches PASS", async () => {
    const GROK_EXE = "C:\\Users\\u\\.grok\\bin\\grok.exe";
    const cache = createCapabilityCache({});
    backend.resolveTicket.mockResolvedValue(
      resolveOk({
        backendKind: "GROK_RUNTIME",
        connection: connectionRow({
          id: "conn-grok",
          backendKind: "GROK_RUNTIME",
          provider: "XAI",
          displayName: "Grok",
        }),
      }),
    );
    let streamRuns = 0;
    let structRuns = 0;
    const grokRunner = vi.fn(async (inv) => {
      invocations.push(inv);
      const isStream = inv.args.includes("streaming-messages-json");
      const isStruct = inv.args.includes("--json-schema");
      if (isStream) {
        streamRuns += 1;
        const text = streamRuns === 1 ? PROBE_OK : "Hello from Grok";
        const ndjson =
          JSON.stringify({
            type: "stream_event",
            event: { type: "content_block_delta", delta: { type: "text_delta", text } },
          }) +
          "\n" +
          JSON.stringify({ type: "result", result: text, is_error: false }) +
          "\n";
        inv.onStdout?.(Buffer.from(ndjson));
        return { exitCode: 0, stdout: ndjson, stderr: "" };
      }
      if (isStruct) {
        structRuns += 1;
        const text = structRuns === 1 ? PROBE_OK : '{"name":"grok"}';
        return { exitCode: 0, stdout: JSON.stringify({ text }), stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    });
    const svc = createConnectionService({
      profilesRoot,
      smokeWorkRoot,
      execWorkRoot,
      backend,
      deps: {
        platform: "win32",
        env: { PATH: "C:\\Windows", USERPROFILE: "C:\\Users\\u" },
        existsSyncImpl: (p) => p === GROK_EXE,
        spawnSyncImpl: (cmd) =>
          cmd === "where.exe"
            ? { status: 0, stdout: `${GROK_EXE}\r\n` }
            : { status: 0, stdout: "grok 1.0.92\n", stderr: "" },
        runner: grokRunner,
        capabilityCache: cache,
      },
    });

    const before = svc.runtimeState({ backendKind: "GROK_RUNTIME", accountProvider: "XAI" });
    expect(before.ok).toBe(true);
    expect(before.capabilities.execution.streaming).toBe(true);
    expect(before.capabilities.execution.streamingVerification).toBe("PASS");
    expect(before.capabilities.execution.streamingVerifiedRuntimeVersion).toBe("1.0.92");
    expect(before.capabilities.structuredOutput.verification).toBe("PASS");
    expect(before.capabilities.structuredOutput.verifiedRuntimeVersion).toBe("1.0.92");
    expect(before.capabilities.capabilityProbe).toMatchObject({
      version: "1.0.92",
      streaming: "PENDING",
      structured: "PENDING",
    });

    const firstStream = await svc.executeTextStream({
      ticket: "t",
      connectionId: "conn-grok",
      model: "grok-4.7",
      prompt: "Hi Grok",
    });
    expect(firstStream.ok).toBe(true);
    expect(firstStream.text).toBe("Hello from Grok");
    expect(streamRuns).toBe(2);
    expect(cache.verdict("GROK_RUNTIME", "1.0.92", "streaming")).toBe("PASS");
    expect(cache.verdict("GROK_RUNTIME", "1.0.92", "structured")).toBeNull();

    const secondStream = await svc.executeTextStream({
      ticket: "t",
      connectionId: "conn-grok",
      model: "grok-4.7",
      prompt: "Again",
    });
    expect(secondStream.ok).toBe(true);
    expect(streamRuns).toBe(3);

    const firstStruct = await svc.executeText({
      ticket: "t",
      connectionId: "conn-grok",
      model: "grok-4.7",
      prompt: "Extract JSON",
      structuredOutput: STRUCTURED,
    });
    expect(firstStruct.ok).toBe(true);
    expect(firstStruct.text).toBe('{"name":"grok"}');
    expect(firstStruct.structuredStrategy).toBe("NATIVE_JSON_SCHEMA");
    expect(structRuns).toBe(2);
    expect(cache.verdict("GROK_RUNTIME", "1.0.92", "structured")).toBe("PASS");
  });

  it("unverified runtimes still serve plain TEXT_ONLY requests", async () => {
    runnerScript = happyExec();
    const result = await exec();
    expect(result.ok).toBe(true);
    expect(result.structuredStrategy).toBeNull();
  });
});
