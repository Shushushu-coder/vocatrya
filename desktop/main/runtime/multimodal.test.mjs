import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import mediaInput from "./media-input.js";
import acpTurn from "./acp-turn.js";
import devin from "./devin.js";
import claude from "./claude.js";
import codex from "./codex.js";
import opencode from "./opencode.js";
import grok from "./grok.js";
import cursor from "./cursor.js";
import antigravity from "./antigravity.js";
import streaming from "./streaming.js";
import executeServer from "./execute-server.js";
import connectionService from "./connection-service.js";

const PNG_1X1_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const PNG_DATA_URL = `data:image/png;base64,${PNG_1X1_B64}`;

// Minimal valid WAV header (RIFF....WAVE)
const WAV_BYTES = Buffer.from([
  0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45,
]);
const WAV_DATA_URL = `data:audio/wav;base64,${WAV_BYTES.toString("base64")}`;

// Minimal valid MP4 ftyp header
const MP4_BYTES = Buffer.from([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32,
]);
const MP4_DATA_URL = `data:video/mp4;base64,${MP4_BYTES.toString("base64")}`;

const SAMPLE_IMAGE = {
  type: "image",
  mediaType: "image/png",
  dataUrl: PNG_DATA_URL,
  name: "jd.png",
};
const SAMPLE_AUDIO = {
  type: "audio",
  mediaType: "audio/wav",
  dataUrl: WAV_DATA_URL,
  name: "voice.wav",
};
const SAMPLE_VIDEO = {
  type: "video",
  mediaType: "video/mp4",
  dataUrl: MP4_DATA_URL,
  name: "clip.mp4",
};

describe("media-input sanitization & staging", () => {
  it("validates image, audio, and video attachments and rejects disguised bytes", () => {
    const ok = mediaInput.sanitizeMediaAttachments([
      SAMPLE_IMAGE,
      SAMPLE_AUDIO,
      SAMPLE_VIDEO,
    ]);
    expect(ok).toHaveLength(3);
    expect(ok.map((i) => i.type)).toEqual(["image", "audio", "video"]);
    expect(ok.map((i) => i.ext)).toEqual([".png", ".wav", ".mp4"]);

    // Disguised HTML declared as PNG must fail closed
    const bad = mediaInput.sanitizeMediaAttachments([
      {
        type: "image",
        mediaType: "image/png",
        dataUrl: `data:image/png;base64,${Buffer.from("<html/>").toString("base64")}`,
      },
    ]);
    expect(bad).toBeNull();
  });

  it("stages files under workDir/media with generated names only", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vocatrya-media-test-"));
    try {
      const sanitized = mediaInput.sanitizeMediaAttachments([SAMPLE_IMAGE, SAMPLE_AUDIO]);
      const paths = mediaInput.stageMediaFiles(dir, sanitized);
      expect(paths).toHaveLength(2);
      expect(path.basename(paths[0])).toBe("attachment-0.png");
      expect(path.basename(paths[1])).toBe("attachment-1.wav");
      expect(fs.existsSync(paths[0])).toBe(true);
      expect(fs.existsSync(paths[1])).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("ACP multimodal turn driver (Devin / Cursor / Grok / Antigravity)", () => {
  it("runs initialize -> session/new -> session/prompt with image block and denies tool permissions", () => {
    const sanitized = mediaInput.sanitizeMediaAttachments([SAMPLE_IMAGE]);
    const written = [];
    let ended = false;
    const stdin = {
      write(chunk) {
        written.push(JSON.parse(chunk.trim()));
      },
      end() {
        ended = true;
      },
    };
    const parser = acpTurn.createAcpTurnStreamParser({
      prompt: "Extract job title",
      model: "swe-2-1-high",
      workingDirectory: "C:\\tmp\\work",
      attachments: sanitized,
    });
    parser.attachStdin(stdin);
    expect(written[0].method).toBe("initialize");

    // Server responds to initialize with image capability
    parser.push(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: written[0].id,
        result: {
          protocolVersion: 1,
          agentCapabilities: {
            promptCapabilities: { image: true, audio: false, embeddedContext: true },
          },
        },
      })}\n`,
    );
    expect(written[1].method).toBe("session/new");

    // Server responds to session/new
    parser.push(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: written[1].id,
        result: { sessionId: "sess_1" },
      })}\n`,
    );
    expect(written[2].method).toBe("session/prompt");
    expect(written[2].params.prompt).toEqual([
      { type: "text", text: "Extract job title" },
      { type: "image", mimeType: "image/png", data: PNG_1X1_B64 },
    ]);

    // Server tries to request tool permission -> must be cancelled
    parser.push(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 99,
        method: "session/request_permission",
        params: {},
      })}\n`,
    );
    expect(written[3]).toEqual({
      jsonrpc: "2.0",
      id: 99,
      result: { outcome: { outcome: "cancelled" } },
    });

    // Server streams chunks and completes prompt
    const deltas = parser.push(
      `${JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess_1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Acme · Engineer" },
          },
        },
      })}\n`,
    );
    expect(deltas).toEqual([{ type: "text-delta", delta: "Acme · Engineer" }]);

    const done = parser.push(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: written[2].id,
        result: { stopReason: "end_turn" },
      })}\n`,
    );
    expect(done).toEqual([{ type: "completed", text: "Acme · Engineer" }]);
    expect(ended).toBe(true);
  });
});

describe("all 7 desktop runtime adapters wire multimodal attachments", () => {
  it("routes attachments through each adapter's multimodal transport", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vocatrya-adapters-"));
    const profileDir = path.join(tmp, "profile");
    const workDir = path.join(tmp, "work");
    fs.mkdirSync(profileDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });
    const sanitized = mediaInput.sanitizeMediaAttachments([SAMPLE_IMAGE, SAMPLE_AUDIO]);
    const baseArgs = {
      executablePath: "C:\\bin\\tool.exe",
      profileDir,
      baseEnv: {},
      workingDirectory: workDir,
      model: "test-model",
      prompt: "Read this",
      attachments: sanitized,
    };

    try {
      // 1. Devin -> ACP with --process-model in-process & streamParser
      const devinInv = devin.devinAdapter.buildStreamingInvocation(baseArgs);
      expect(devinInv.args).toContain("acp");
      expect(devinInv.args).toContain("in-process");
      expect(devinInv.streamParser).toBeTruthy();

      // 2. Claude -> --input-format stream-json + base64 image block on stdin
      const claudeInv = claude.claudeAdapter.buildStreamingInvocation(baseArgs);
      expect(claudeInv.args).toContain("--input-format");
      expect(claudeInv.args).toContain("stream-json");
      let claudePayload = "";
      claudeInv.onStdinReady({
        write(s) { claudePayload += s; },
        end(s) { if (typeof s === "string") claudePayload += s; },
        on() {},
      });
      const parsedClaude = JSON.parse(claudePayload.trim());
      expect(parsedClaude.message.content[1]).toEqual({
        type: "image",
        source: { type: "base64", media_type: "image/png", data: PNG_1X1_B64 },
      });

      // 3. Codex -> exec uses -i <stagedPath>; app-server carries image url in turn/start
      const codexExecInv = codex.codexAdapter.buildTextInvocation(baseArgs);
      expect(codexExecInv.args).toContain("-i");
      const codexWritten = [];
      const codexParser = streaming.createCodexStreamParser({
        prompt: "Read this",
        model: "gpt-5.4",
        workingDirectory: workDir,
        attachments: sanitized,
      });
      codexParser.attachStdin({
        write(s) { codexWritten.push(JSON.parse(s.trim())); },
        end() {},
      });
      codexParser.push(`${JSON.stringify({ id: codexWritten[0].id, result: {} })}\n`);
      codexParser.push(
        `${JSON.stringify({ id: codexWritten[2].id, result: { thread: { id: "thr_1" } } })}\n`,
      );
      const turnStart = codexWritten.find((m) => m.method === "turn/start");
      expect(turnStart.params.input).toContainEqual({
        type: "image",
        url: PNG_DATA_URL,
      });

      // 4. OpenCode -> -f <stagedPath> for all media files (image + audio)
      const ocAdapter = opencode.opencodeAdapter.forAccountProvider("OPENCODE_ZEN");
      const ocInv = ocAdapter.buildTextInvocation(baseArgs);
      const fFlags = ocInv.args.filter((a) => a === "-f");
      expect(fFlags).toHaveLength(2);

      // 5. Grok -> ACP (`agent --no-leader -m test-model stdio`)
      const grokInv = grok.grokAdapter.buildStreamingInvocation(baseArgs);
      expect(grokInv.args).toContain("stdio");
      expect(grokInv.streamParser).toBeTruthy();

      // 6. Cursor -> ACP (`acp`)
      const cursorInv = cursor.cursorAdapter.buildStreamingInvocation(baseArgs);
      expect(cursorInv.args).toContain("acp");
      expect(cursorInv.streamParser).toBeTruthy();

      // 7. Antigravity -> ACP
      const agyInv = antigravity.antigravityAdapter.buildTextInvocation(baseArgs);
      expect(agyInv.args).toContain("acp");
      expect(agyInv.streamParser).toBeTruthy();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("execute-server multimodal boundary", () => {
  it("accepts sanitized attachments on /execute and /execute-stream and rejects disguised bytes", async () => {
    let seenExecAttachments = null;
    let seenStreamAttachments = null;
    const server = executeServer.createExecutionServer({
      token: "secret-tok",
      service: {
        runtimeState: () => ({ ok: true }),
        executeText: async ({ attachments }) => {
          seenExecAttachments = attachments;
          return { ok: true, text: "done" };
        },
        executeTextStream: async ({ attachments, onEvent }) => {
          seenStreamAttachments = attachments;
          onEvent({ type: "text-delta", delta: "hi" });
          return { ok: true, text: "hi", model: "swe-2-1-high", durationMs: 1 };
        },
      },
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;
    const base = `http://127.0.0.1:${port}`;
    try {
      const headers = {
        authorization: "Bearer secret-tok",
        "content-type": "application/json",
        "x-vocatrya-multimodal": "1",
      };
      const baseBody = {
        ticket: "t1",
        connectionId: "c1",
        model: "swe-2-1-high",
        prompt: "read image",
        permissionScope: "TEXT_ONLY",
        attachments: [SAMPLE_IMAGE, SAMPLE_AUDIO],
      };

      const res1 = await fetch(`${base}/internal/ai-connections/execute`, {
        method: "POST",
        headers,
        body: JSON.stringify(baseBody),
      });
      expect(res1.status).toBe(200);
      expect(seenExecAttachments).toHaveLength(2);
      expect(seenExecAttachments[0].type).toBe("image");
      expect(seenExecAttachments[1].type).toBe("audio");

      const res2 = await fetch(`${base}/internal/ai-connections/execute-stream`, {
        method: "POST",
        headers,
        body: JSON.stringify(baseBody),
      });
      expect(res2.status).toBe(200);
      await res2.text();
      expect(seenStreamAttachments).toHaveLength(2);

      // Disguised bytes must be rejected 400 INVALID_PAYLOAD
      const resBad = await fetch(`${base}/internal/ai-connections/execute`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          ...baseBody,
          attachments: [
            {
              type: "image",
              mediaType: "image/png",
              dataUrl: `data:image/png;base64,${Buffer.from("fake").toString("base64")}`,
            },
          ],
        }),
      });
      expect(resBad.status).toBe(400);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("end-to-end execute-server -> real connection-service -> Devin ACP delivers image blocks without double-sanitization failure", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vocatrya-e2e-mm-"));
    const profilesRoot = path.join(tmpRoot, "profiles");
    const workRoot = path.join(tmpRoot, "work");
    const fakeDevinExe = "C:\\fake\\devin.exe";
    const profileRef = "rp_11111111-1111-4111-8111-111111111111";
    const acpCalls = [];
    let probeCount = 0;

    // Pre-seed devin config with org_id so prepareSession skips cloud whoami.
    const cfgPath = devin.devinConfigPath(path.join(profilesRoot, profileRef));
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
    fs.writeFileSync(cfgPath, JSON.stringify({ devin: { org_id: "org-test" } }), "utf8");

    const fakeRunner = async (inv) => {
      // Capability probe uses plain `devin -p`
      if (inv.args[0] === "-p") {
        probeCount += 1;
        const reply = `{"probe":"${devin.DEVIN_CAPABILITY_PROBE_TOKEN}","ok":true}`;
        if (typeof inv.onStdout === "function") {
          inv.onStdout(Buffer.from(reply, "utf8"));
        }
        return { exitCode: 0, stdout: reply, stderr: "", timedOut: false, aborted: false };
      }
      // Multimodal execution must invoke `devin acp --process-model in-process`
      const sentMessages = [];
      let ended = false;
      const stdin = {
        write(chunk) {
          for (const line of String(chunk).split("\n")) {
            if (!line.trim()) continue;
            const msg = JSON.parse(line);
            sentMessages.push(msg);
            if (msg.method === "initialize") {
              inv.onStdout?.(
                Buffer.from(
                  `${JSON.stringify({
                    jsonrpc: "2.0",
                    id: msg.id,
                    result: {
                      protocolVersion: 1,
                      agentCapabilities: {
                        promptCapabilities: { image: true, audio: false, embeddedContext: true },
                      },
                    },
                  })}\n`,
                  "utf8",
                ),
              );
            } else if (msg.method === "session/new") {
              inv.onStdout?.(
                Buffer.from(
                  `${JSON.stringify({
                    jsonrpc: "2.0",
                    id: msg.id,
                    result: { sessionId: "sess-e2e" },
                  })}\n`,
                  "utf8",
                ),
              );
            } else if (msg.method === "session/prompt") {
              const answer = '{"type":"assistant_response","tool":null,"arguments":null}';
              inv.onStdout?.(
                Buffer.from(
                  `${JSON.stringify({
                    jsonrpc: "2.0",
                    method: "session/update",
                    params: {
                      sessionId: "sess-e2e",
                      update: {
                        sessionUpdate: "agent_message_chunk",
                        content: { type: "text", text: answer },
                      },
                    },
                  })}\n${JSON.stringify({
                    jsonrpc: "2.0",
                    id: msg.id,
                    result: { stopReason: "end_turn" },
                  })}\n`,
                  "utf8",
                ),
              );
            }
          }
        },
        end() {
          ended = true;
        },
      };
      inv.onStdinReady?.(stdin);
      acpCalls.push({ args: inv.args.slice(), sentMessages, ended });
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false, aborted: false };
    };

    const realService = connectionService.createConnectionService({
      profilesRoot,
      smokeWorkRoot: workRoot,
      execWorkRoot: workRoot,
      backend: {
        resolveTicket: async () => ({
          ok: true,
          operation: "executeText",
          operationId: "op-1",
          backendKind: "DEVIN_RUNTIME",
          connection: {
            id: "c-devin",
            userId: "u1",
            provider: "DEVIN",
            authType: "ACCOUNT_LOGIN",
            backendKind: "DEVIN_RUNTIME",
            status: "CONNECTED",
            archivedAt: null,
            runtimeProfileRef: profileRef,
          },
        }),
        completeOperation: async () => ({ ok: true }),
      },
      deps: {
        platform: "win32",
        env: { PATH: "C:\\Windows" },
        existsSyncImpl: (p) => p === fakeDevinExe || fs.existsSync(p),
        spawnSyncImpl: (cmd) => {
          if (cmd === "where.exe") return { status: 0, stdout: `${fakeDevinExe}\r\n`, stderr: "" };
          return { status: 0, stdout: "devin 3000.15.14\n", stderr: "" };
        },
        runner: fakeRunner,
      },
    });

    const server = executeServer.createExecutionServer({
      token: "secret-e2e",
      service: realService,
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const headers = {
        authorization: "Bearer secret-e2e",
        "content-type": "application/json",
        "x-vocatrya-multimodal": "1",
      };
      // 1. Decision step (/execute with structuredOutput + image attachment)
      const execRes = await fetch(`${base}/internal/ai-connections/execute`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          ticket: "t-exec",
          connectionId: "c-devin",
          model: "swe-2-1-max",
          prompt: "Inspect job posting image",
          permissionScope: "TEXT_ONLY",
          structuredOutput: {
            schema: { type: "object" },
            schemaName: "vocatrya_agent_decision",
          },
          attachments: [SAMPLE_IMAGE],
        }),
      });
      expect(execRes.status).toBe(200);
      const execJson = await execRes.json();
      expect(execJson.ok).toBe(true);
      expect(execJson.text).toContain("assistant_response");

      // 2. Final answer stream (/execute-stream with image attachment)
      const streamRes = await fetch(`${base}/internal/ai-connections/execute-stream`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          ticket: "t-stream",
          connectionId: "c-devin",
          model: "swe-2-1-max",
          prompt: "Summarize job posting image",
          permissionScope: "TEXT_ONLY",
          attachments: [SAMPLE_IMAGE],
        }),
      });
      expect(streamRes.status).toBe(200);
      const ndjson = (await streamRes.text())
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(ndjson.some((e) => e.type === "text-delta")).toBe(true);
      expect(ndjson.at(-1)?.type).toBe("completed");

      expect(probeCount).toBeGreaterThanOrEqual(1);
      expect(acpCalls).toHaveLength(2);
      for (const call of acpCalls) {
        expect(call.args).toEqual(["acp", "--process-model", "in-process", "--model", "swe-2-1-max"]);
        const promptReq = call.sentMessages.find((m) => m.method === "session/prompt");
        expect(promptReq.params.prompt[1]).toEqual({
          type: "image",
          mimeType: "image/png",
          data: PNG_1X1_B64,
        });
        expect(call.ended).toBe(true);
      }
    } finally {
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
