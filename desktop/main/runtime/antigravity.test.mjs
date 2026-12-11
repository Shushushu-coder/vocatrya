import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import adapter from "./antigravity.js";

const {
  antigravityAdapter,
  buildAntigravityLoginInvocation,
  buildAntigravityLogoutInvocation,
  buildAntigravityPrintInvocation,
  buildAntigravityStreamingInvocation,
  buildAntigravityStructuredInvocation,
  classifyAntigravityAuthError,
  listAntigravityModels,
  parseAntigravityModelList,
  parseAntigravityPrintResult,
  resolveAntigravityExecutable,
  runAntigravityAcpAuthProbe,
} = adapter;

// A fake `agy acp` child: emits a JSON response for each inbound request
// the responder returns, and stays alive until killed like the real
// long-lived ACP server.
function fakeAgyAcpSpawn({ spawnImpl, child }) {
  const sink = new Writable({
    write(chunk, _enc, done) {
      const line = String(chunk).trim();
      if (line) {
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          done();
          return;
        }
        const response = child.responder(msg);
        if (response) {
          setImmediate(() => {
            child.stdout.emit(
              "data",
              Buffer.from(`${JSON.stringify(response)}\n`),
            );
          });
        }
      }
      done();
    },
  });
  child.stdin = sink;
  sink.end = () => {};
  const terminateCalls = [];
  const terminateImpl = () => {
    terminateCalls.push(child);
    return Promise.resolve();
  };
  const spawn = (...args) => {
    spawnImpl.calls.push(args);
    return child;
  };
  return { spawn, terminateImpl, terminateCalls };
}

function makeAgyChild(responder) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.responder = responder;
  child.stdin = null;
  return child;
}

function probeWith(child, extra = {}) {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-profile-"));
  const spawnState = { calls: [] };
  const { spawn, terminateImpl, terminateCalls } = fakeAgyAcpSpawn({
    spawnImpl: spawnState,
    child,
  });
  const result = runAntigravityAcpAuthProbe({
    executablePath: "C:\\agy\\agy.exe",
    profileDir,
    baseEnv: { PATH: "C:\\Windows" },
    spawnImpl: spawn,
    terminateImpl,
    allowInteractiveAuth: true,
    ...extra,
  });
  return { profileDir, result, spawnState, terminateCalls };
}

describe("antigravity adapter", () => {
  it("resolves only an existing agy.exe", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-bin-"));
    const exe = path.join(dir, "agy.exe");
    fs.writeFileSync(exe, "");
    expect(resolveAntigravityExecutable(exe)).toBe(exe);
    expect(resolveAntigravityExecutable(path.join(dir, "agy.cmd"))).toBe(exe);
    expect(resolveAntigravityExecutable(path.join(dir, "missing.exe"))).toBe(
      null,
    );
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("launches interactive login and does not log out via a fake subcommand", () => {
    const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-profile-"));
    const login = buildAntigravityLoginInvocation({
      executablePath: "C:\\agy\\agy.exe",
      profileDir,
      baseEnv: {
        PATH: "C:\\Windows",
        GEMINI_API_KEY: "secret",
        APPDATA: "C:\\Host\\AppData\\Roaming",
        LOCALAPPDATA: "C:\\Host\\AppData\\Local",
      },
    });
    expect(login.executable).toBe("cmd.exe");
    expect(login.args).toContain("acp");
    expect(login.args).toContain("--login");
    // --app-data-dir must stay a relative directory name (an absolute
    // value crashes agy's lazily-started language server on 1.5.14).
    const appDataIdx = login.args.indexOf("--app-data-dir");
    expect(appDataIdx).toBeGreaterThan(-1);
    expect(login.args[appDataIdx + 1]).toBe("antigravity-cli");
    expect(path.isAbsolute(login.args[appDataIdx + 1])).toBe(false);
    // --gemini-dir stays absolute, under the managed home.
    const geminiIdx = login.args.indexOf("--gemini-dir");
    expect(path.isAbsolute(login.args[geminiIdx + 1])).toBe(true);
    expect(login.env.GEMINI_API_KEY).toBeUndefined();
    // Credential boundary stays managed; browser-facing roots are restored
    // so a spawned browser keeps the user's signed-in profile.
    expect(login.env.USERPROFILE).toBe(path.join(profileDir, "home"));
    expect(login.env.HOME).toBe(path.join(profileDir, "home"));
    expect(login.env.APPDATA).toBe("C:\\Host\\AppData\\Roaming");
    expect(login.env.LOCALAPPDATA).toBe("C:\\Host\\AppData\\Local");

    const logout = buildAntigravityLogoutInvocation({
      executablePath: "C:\\agy\\agy.exe",
      profileDir,
      baseEnv: { PATH: "C:\\Windows" },
    });
    expect(logout.args).toEqual(["--version"]);
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  it("keeps the print prompt off argv and pipes it as stream-json", () => {
    const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-profile-"));
    const work = fs.mkdtempSync(path.join(os.tmpdir(), "agy-work-"));
    const prompt = "VOCATRYA_ANTIGRAVITY_OK";
    const invocation = buildAntigravityPrintInvocation({
      executablePath: "C:\\agy\\agy.exe",
      profileDir,
      baseEnv: { PATH: "C:\\Windows", GOOGLE_API_KEY: "secret" },
      workingDirectory: work,
      model: "gemini-3.8-flash-low",
      prompt,
    });
    expect(invocation.args).not.toContain(prompt);
    // --print is a value flag on 1.5.14: the stdin channel needs the
    // empty attached form plus stream-json in/out.
    expect(invocation.args).toContain("--print=");
    expect(invocation.args).toContain("--input-format");
    expect(invocation.args).toContain("stream-json");
    expect(invocation.args).toContain("--sandbox");
    // --mode plan is a documented no-op with slash commands disabled.
    expect(invocation.args).not.toContain("--mode");
    expect(invocation.args).not.toContain("--dangerously-skip-permissions");
    expect(invocation.env.GOOGLE_API_KEY).toBeUndefined();
    expect(invocation.cwd).toBe(work);
    const chunks = [];
    invocation.onStdinReady({
      on() {},
      end(value) {
        chunks.push(String(value));
      },
    });
    expect(JSON.parse(chunks.join(""))).toEqual({
      event: "user",
      message: {
        role: "user",
        content: [{ type: "text", text: prompt }],
      },
    });
    expect(
      antigravityAdapter.loginFailureCode({
        authState: "AUTHENTICATED",
        authKind: "API_KEY",
      }),
    ).toBe("UNSUPPORTED_AUTH_METHOD");
    fs.rmSync(profileDir, { recursive: true, force: true });
    fs.rmSync(work, { recursive: true, force: true });
  });
  it("wires the stream-json streaming invocation and parser, with ACP for attachments", () => {
    const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-profile-"));
    const work = fs.mkdtempSync(path.join(os.tmpdir(), "agy-work-"));
    const invocation = buildAntigravityStreamingInvocation({
      executablePath: "C:\\agy\\agy.exe",
      profileDir,
      baseEnv: { PATH: "C:\\Windows" },
      workingDirectory: work,
      model: "gemini-3.8-flash-low",
      prompt: "stream probe",
    });
    expect(invocation.args).toContain("--print=");
    expect(invocation.args).toContain("--input-format");
    expect(invocation.args).toContain("--output-format");
    expect(invocation.args).toContain("--sandbox");
    expect(invocation.args).toContain("--disable-slash-commands");
    expect(invocation.stdinPipe).toBe(true);
    expect(typeof invocation.onStdinReady).toBe("function");

    const parser = antigravityAdapter.createStreamParser({
      prompt: "stream probe",
      model: "gemini-3.8-flash-low",
      workingDirectory: work,
    });
    const events = parser.push(
      Buffer.from(
        `${JSON.stringify({ event: "step_update", step_update: { text_delta: "Hello" } })}\n` +
          `${JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "Hello" } })}\n`,
      ),
    );
    expect(events).toEqual([
      { type: "text-delta", delta: "Hello" },
      { type: "completed", text: "Hello" },
    ]);

    const attachments = [{ type: "image", dataUrl: "data:image/png;base64,AAAA" }];
    const acpInvocation = buildAntigravityStreamingInvocation({
      executablePath: "C:\\agy\\agy.exe",
      profileDir,
      baseEnv: { PATH: "C:\\Windows" },
      workingDirectory: work,
      model: "gemini-3.8-flash-low",
      prompt: "image turn",
      attachments,
    });
    expect(typeof acpInvocation.streamParser?.attachStdin).toBe("function");
    const acpParser = antigravityAdapter.createStreamParser({
      prompt: "image turn",
      model: "gemini-3.8-flash-low",
      workingDirectory: work,
      attachments,
    });
    expect(typeof acpParser.attachStdin).toBe("function");
    fs.rmSync(profileDir, { recursive: true, force: true });
    fs.rmSync(work, { recursive: true, force: true });
  });

  it("passes the business turn context into the ACP fallback parser", () => {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), "agy-work-"));
    try {
      const parser = antigravityAdapter.createStreamParser({
        prompt: "business turn",
        model: "gemini-3.8-flash-low",
        workingDirectory: work,
        nativeBusinessMcp: {
          url: "http://127.0.0.1:43110/api/internal/native-business-mcp",
          envVar: "VOCATRYA_NATIVE_BUSINESS_MCP_TOKEN",
          token: "nbt_test_token",
          allowedTools: ["today_plan"],
          ceilingTools: ["today_plan", "task_write"],
        },
        businessTurn: {
          conversationId: "conv-1",
          turnKey: "turn-1",
          sessionId: "business-turn-1",
        },
      });
      const writes = [];
      parser.attachStdin({
        write: (line) => writes.push(JSON.parse(line)),
        end: () => {},
      });
      expect(writes[0]?.method).toBe("initialize");
      const events = parser.push(
        Buffer.from(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: {
              agentCapabilities: {
                mcpCapabilities: { http: true },
                promptCapabilities: {},
              },
            },
          })}\n`,
        ),
      );
      expect(events).toEqual([]);
      expect(writes[1]?.method).toBe("authenticate");
      expect(
        parser.push(
          Buffer.from(`${JSON.stringify({ jsonrpc: "2.0", id: 2, result: {} })}\n`),
        ),
      ).toEqual([]);
      expect(writes[2]?.method).toBe("session/new");
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
    }
  });

  it("writes the structured schema inside the run cwd and passes only its path", () => {
    const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-profile-"));
    const work = fs.mkdtempSync(path.join(os.tmpdir(), "agy-work-"));
    const schema = {
      type: "object",
      additionalProperties: false,
      required: ["answer"],
      properties: { answer: { type: "string" } },
    };
    const invocation = buildAntigravityStructuredInvocation({
      executablePath: "C:\\agy\\agy.exe",
      profileDir,
      baseEnv: { PATH: "C:\\Windows" },
      workingDirectory: work,
      model: "gemini-3.8-flash-low",
      prompt: "return structured json",
      schema,
      schemaName: "answer_probe",
    });
    const schemaFlag = invocation.args.indexOf("--json-schema");
    expect(schemaFlag).toBeGreaterThan(-1);
    const schemaPath = invocation.args[schemaFlag + 1];
    expect(path.isAbsolute(schemaPath)).toBe(true);
    expect(schemaPath.startsWith(work)).toBe(true);
    expect(JSON.parse(fs.readFileSync(schemaPath, "utf8"))).toEqual(schema);
    // The serialized schema itself never rides the Windows command line.
    expect(invocation.args).not.toContain(JSON.stringify(schema));
    expect(invocation.args).toContain("--sandbox");
    expect(invocation.args).toContain("--disable-slash-commands");

    const attachmentWork = fs.mkdtempSync(path.join(os.tmpdir(), "agy-work-acp-"));
    const acpInvocation = buildAntigravityStructuredInvocation({
      executablePath: "C:\\agy\\agy.exe",
      profileDir,
      baseEnv: { PATH: "C:\\Windows" },
      workingDirectory: attachmentWork,
      model: "gemini-3.8-flash-low",
      prompt: "image structured turn",
      attachments: [{ type: "image", dataUrl: "data:image/png;base64,AAAA" }],
      schema,
      schemaName: "answer_probe",
    });
    // Multimodal structured turns stay on ACP; the service classifies that
    // schema path as prompt+validate rather than native enforcement.
    expect(typeof acpInvocation.streamParser?.attachStdin).toBe("function");
    // No schema file is materialized in ACP mode — the only workdir entry is
    // the git-discovery boundary skeleton.
    expect(fs.readdirSync(attachmentWork)).toEqual([".git"]);
    fs.rmSync(profileDir, { recursive: true, force: true });
    fs.rmSync(work, { recursive: true, force: true });
    fs.rmSync(attachmentWork, { recursive: true, force: true });
  });
});

describe("parseAntigravityPrintResult", () => {
  it("extracts the terminal result response from the stream-json transcript", () => {
    const stdout = [
      JSON.stringify({ event: "init", init: { cwd: "C:\\work" } }),
      JSON.stringify({
        event: "step_update",
        step_update: { step_index: 1, state: "DONE", step_type: "agent_response", text_delta: "ignored" },
      }),
      JSON.stringify({
        event: "result",
        result: { status: "SUCCESS", response: "VOCATRYA_ANTIGRAVITY_OK\n" },
      }),
    ].join("\n");
    expect(parseAntigravityPrintResult({ stdout, stderr: "", exitCode: 0 }))
      .toEqual({
        text: "VOCATRYA_ANTIGRAVITY_OK",
        reportedError: false,
      });
  });

  it("prefers terminal structured_output for native schema runs", () => {
    const stdout = JSON.stringify({
      event: "result",
      result: {
        status: "SUCCESS",
        response: "{\"answer\":\"plaintext\"}",
        structured_output: { answer: "structured" },
      },
    });
    expect(parseAntigravityPrintResult({ stdout, stderr: "", exitCode: 0 }))
      .toEqual({
        text: "{\"answer\":\"structured\"}",
        reportedError: false,
      });
  });

  it("falls back to result.response when structured_output is null", () => {
    const stdout = JSON.stringify({
      event: "result",
      result: {
        status: "SUCCESS",
        response: "VOCATRYA_ANTIGRAVITY_OK",
        structured_output: null,
      },
    });
    expect(parseAntigravityPrintResult({ stdout, stderr: "", exitCode: 0 }))
      .toEqual({
        text: "VOCATRYA_ANTIGRAVITY_OK",
        reportedError: false,
      });
  });

  it("marks a non-SUCCESS result and falls back on garbage", () => {
    const failed = JSON.stringify({
      event: "result",
      result: { status: "ERROR", response: "turn failed" },
    });
    expect(
      parseAntigravityPrintResult({ stdout: failed, stderr: "", exitCode: 1 }),
    ).toEqual({ text: "turn failed", reportedError: true });
    expect(
      parseAntigravityPrintResult({
        stdout: "not json at all",
        stderr: "",
        exitCode: 2,
      }).reportedError,
    ).toBe(true);
  });
});

describe("antigravity model discovery", () => {
  it("parses tab-separated rows, filters noise, and dedupes ids", () => {
    expect(
      parseAntigravityModelList(
        "Fetching available models...\n" +
          "gemini-3.8-flash-low\tGemini 3.8 Flash (Low)\n" +
          "gemini-3.8-flash-low\tDuplicate row ignored\n" +
          "not a model row\n" +
          "ID\tDisplay Name\n" +
          "bad id\tWhitespace ids are not models\n" +
          "claude-sonnet-5-5-medium\tClaude Sonnet 5.5 (Medium)\n",
      ),
    ).toEqual([
      { id: "gemini-3.8-flash-low", displayName: "Gemini 3.8 Flash (Low)" },
      { id: "claude-sonnet-5-5-medium", displayName: "Claude Sonnet 5.5 (Medium)" },
    ]);
  });

  it("runs agy models inside the managed env and returns runtime catalog entries", async () => {
    const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-profile-"));
    const calls = [];
    const runner = async (invocation) => {
      calls.push(invocation);
      return {
        exitCode: 0,
        stdout:
          "Fetching available models...\n" +
          "gemini-4-neon-high\tGemini 4 Neon (High)\n" +
          "gpt-oss-120b-medium\tGPT-OSS 120B (Medium)\n",
        stderr: "",
      };
    };
    const result = await listAntigravityModels({
      executablePath: "C:\\agy\\agy.exe",
      profileDir,
      baseEnv: { PATH: "C:\\Windows", GOOGLE_API_KEY: "secret" },
      runner,
      timeoutMs: 1000,
    });
    expect(result).toEqual({
      dynamicDiscoverySupported: true,
      models: [
        {
          id: "gemini-4-neon-high",
          displayName: "Gemini 4 Neon (High)",
          source: "RUNTIME",
          availability: "available",
        },
        {
          id: "gpt-oss-120b-medium",
          displayName: "GPT-OSS 120B (Medium)",
          source: "RUNTIME",
          availability: "available",
        },
      ],
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].args).toEqual(["models"]);
    expect(calls[0].cwd).toBe(profileDir);
    expect(calls[0].env.GOOGLE_API_KEY).toBeUndefined();
    expect(calls[0].env.USERPROFILE).toBe(path.join(profileDir, "home"));
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  it("closes discovery on command failure or zero usable rows", async () => {
    const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-profile-"));
    for (const result of [
      { exitCode: 1, stdout: "gemini-4-neon-high\tGemini\n", stderr: "failed" },
      { exitCode: 0, stdout: "Fetching available models...\n", stderr: "" },
      { error: new Error("spawn failed"), stdout: "", stderr: "" },
      { timedOut: true, stdout: "", stderr: "" },
    ]) {
      await expect(
        listAntigravityModels({
          executablePath: "C:\\agy\\agy.exe",
          profileDir,
          baseEnv: { PATH: "C:\\Windows" },
          runner: async () => result,
          timeoutMs: 1000,
        }),
      ).resolves.toEqual({ ok: false, code: "MODEL_DISCOVERY_UNAVAILABLE" });
    }
    fs.rmSync(profileDir, { recursive: true, force: true });
  });
});

describe("runAntigravityAcpAuthProbe", () => {
  it("does not spawn or authenticate during a passive status query", async () => {
    const child = makeAgyChild(() => { throw new Error("must not authenticate"); });
    const { profileDir, result, spawnState } = probeWith(child, { allowInteractiveAuth: false });
    expect((await result).authState).toBe("UNKNOWN");
    expect(spawnState.calls).toHaveLength(0);
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  it("keeps an unexpected process exit UNKNOWN", async () => {
    const child = makeAgyChild(() => null);
    const { profileDir, result } = probeWith(child);
    setImmediate(() => child.emit("close", 1));
    expect((await result).authState).toBe("UNKNOWN");
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  const initializeOk = {
    protocolVersion: 1,
    authMethods: [
      { id: "oauth-personal", name: "Log in with Google" },
      { id: "oauth-business" },
      { id: "gemini-api-key" },
    ],
  };

  it("classifies a successful authenticate(oauth-personal) as GOOGLE_ACCOUNT", async () => {
    const child = makeAgyChild((msg) =>
      msg.method === "initialize"
        ? { jsonrpc: "2.0", id: msg.id, result: initializeOk }
        : msg.method === "authenticate"
          ? {
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                _meta: {
                  antigravity: {
                    tier: { id: "free-tier", name: "Antigravity Free" },
                  },
                },
              },
            }
          : null,
    );
    const { profileDir, result, spawnState, terminateCalls } =
      probeWith(child);
    const status = await result;
    expect(status).toEqual({
      authState: "AUTHENTICATED",
      authKind: "GOOGLE_ACCOUNT",
      authMethod: "oauth",
      accountIdentity: null,
      providerMetadata: {
        authMethodId: "oauth-personal",
        tierId: "free-tier",
        tierName: "Antigravity Free",
      },
    });
    const [exe, args] = spawnState.calls[0];
    expect(exe).toBe("C:\\agy\\agy.exe");
    expect(args[0]).toBe("acp");
    expect(args).toContain("--gemini-dir");
    const idx = args.indexOf("--app-data-dir");
    expect(args[idx + 1]).toBe("antigravity-cli");
    expect(terminateCalls).toHaveLength(1);
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  it("fails closed as NOT_AUTHENTICATED when authenticate() errors auth", async () => {
    const child = makeAgyChild((msg) =>
      msg.method === "initialize"
        ? { jsonrpc: "2.0", id: msg.id, result: initializeOk }
        : {
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32000, message: "not authenticated" },
          },
    );
    const { profileDir, result } = probeWith(child);
    expect((await result).authState).toBe("NOT_AUTHENTICATED");
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  it("keeps a held authenticate() UNKNOWN instead of assuming signed out", async () => {
    const child = makeAgyChild((msg) =>
      msg.method === "initialize"
        ? { jsonrpc: "2.0", id: msg.id, result: initializeOk }
        : null, // authenticate never answers — the loopback took over
    );
    const { profileDir, result, terminateCalls } = probeWith(child, {
      timeoutMs: 60,
    });
    const status = await result;
    expect(status.authState).toBe("UNKNOWN");
    // The process tree (including a launched browser) is torn down.
    expect(terminateCalls).toHaveLength(1);
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  it("fails closed as UNKNOWN when initialize fails", async () => {
    const child = makeAgyChild(() => ({
      jsonrpc: "2.0",
      id: 1,
      error: { code: -32600, message: "invalid request" },
    }));
    const { profileDir, result } = probeWith(child);
    expect((await result).authState).toBe("UNKNOWN");
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  it("fails closed as UNKNOWN when the stream is not ACP JSON", async () => {
    const child = makeAgyChild(() => null);
    const { profileDir, result } = probeWith(child, { timeoutMs: 5_000 });
    const promise = result;
    setImmediate(() => {
      child.stdout.emit("data", Buffer.from("Loading Antigravity...\n"));
    });
    expect((await promise).authState).toBe("UNKNOWN");
    fs.rmSync(profileDir, { recursive: true, force: true });
  });
});

describe("classifyAntigravityAuthError", () => {
  it("distinguishes reauth, no-credential, and unknown failures", () => {
    expect(
      classifyAntigravityAuthError({
        code: -32000,
        message: "token expired",
      }),
    ).toBe("REAUTH_REQUIRED");
    expect(
      classifyAntigravityAuthError({
        code: -32000,
        message: "no cached credential",
      }),
    ).toBe("NOT_AUTHENTICATED");
    expect(classifyAntigravityAuthError({ code: -32601 })).toBe("UNKNOWN");
  });
});
