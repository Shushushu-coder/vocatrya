import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import businessStream from "./business-mcp-stream.js";
import claude from "./claude.js";

const {
  BUSINESS_MCP_SERVER_NAME,
  BUSINESS_MCP_TOKEN_ENV,
  createBusinessToolTracker,
  sanitizeBusinessMcpDescriptor,
  sanitizeBusinessTurnContext,
} = businessStream;

const {
  buildClaudeBusinessMcpInvocation,
  createClaudeBusinessStreamParser,
} = claude;

const tmpDirs = [];
function makeTmp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vocatrya-act-s2-"));
  tmpDirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

const VALID_DESCRIPTOR = {
  url: "http://127.0.0.1:43115/api/internal/native-business-mcp",
  bearerTokenEnvVar: BUSINESS_MCP_TOKEN_ENV,
  token: "nbt_secret_turn_ticket",
  allowedTools: ["today_plan", "today_plan_read"],
  unlockableTools: ["today_plan", "today_plan_read", "list_questions"],
};

describe("business-mcp-stream shared single-turn contract", () => {
  it("accepts only loopback descriptors with exact 5-key shape and allowed ⊆ unlockable", () => {
    const clean = sanitizeBusinessMcpDescriptor(VALID_DESCRIPTOR);
    expect(clean).toEqual({
      url: VALID_DESCRIPTOR.url,
      envVar: BUSINESS_MCP_TOKEN_ENV,
      token: VALID_DESCRIPTOR.token,
      allowedTools: VALID_DESCRIPTOR.allowedTools,
      ceilingTools: VALID_DESCRIPTOR.unlockableTools,
    });

    expect(
      sanitizeBusinessMcpDescriptor({
        ...VALID_DESCRIPTOR,
        url: "https://evil.example.com/mcp",
      }),
    ).toBeNull();
    expect(
      sanitizeBusinessMcpDescriptor({
        ...VALID_DESCRIPTOR,
        bearerTokenEnvVar: "CUSTOM_TOKEN",
      }),
    ).toBeNull();
    expect(
      sanitizeBusinessMcpDescriptor({
        ...VALID_DESCRIPTOR,
        allowedTools: ["not_in_ceiling"],
      }),
    ).toBeNull();
    expect(
      sanitizeBusinessMcpDescriptor({
        ...VALID_DESCRIPTOR,
        extra: true,
      }),
    ).toBeNull();
    expect(sanitizeBusinessMcpDescriptor(clean)).toEqual(clean);

    // DECK-STUDIO-S3 raised the ceiling 48 → 50: exactly 50 passes, 51 is null.
    const fifty = Array.from({ length: 50 }, (_, i) => `tool_${i}`);
    expect(
      sanitizeBusinessMcpDescriptor({
        ...VALID_DESCRIPTOR,
        allowedTools: fifty,
        unlockableTools: fifty,
      }),
    ).not.toBeNull();
    const fiftyOne = Array.from({ length: 51 }, (_, i) => `tool_${i}`);
    expect(
      sanitizeBusinessMcpDescriptor({
        ...VALID_DESCRIPTOR,
        allowedTools: fiftyOne,
        unlockableTools: fiftyOne,
      }),
    ).toBeNull();

    expect(
      sanitizeBusinessTurnContext({
        conversationId: "conv-1",
        turnKey: "msg-1",
        sessionId: "business-turn-1",
      }),
    ).toEqual({
      conversationId: "conv-1",
      turnKey: "msg-1",
      sessionId: "business-turn-1",
    });
    expect(
      sanitizeBusinessTurnContext({
        conversationId: "conv-1",
        turnKey: "bad turn",
        sessionId: "business-turn-1",
      }),
    ).toBeNull();
  });

  it("normalizes in-ceiling tool events and flags out-of-ceiling tools as violations", () => {
    const tracker = createBusinessToolTracker({
      ceilingTools: ["today_plan"],
      turnSessionId: "claude-turn-1",
      turnKey: "msg-1",
      conversationId: "conv-1",
    });

    expect(tracker.resolveTool("today_plan")).toEqual({ tool: "today_plan" });
    expect(tracker.resolveTool("bash")).toEqual({ violation: true });

    const callEvt = tracker.toolCall({
      itemId: "toolu_1",
      tool: "today_plan",
      input: { action: "add", items: ["录音1", "录音2", "录音3", "录音4"] },
    });
    expect(callEvt).toMatchObject({
      type: "native-event",
      version: 1,
      kind: "tool_call",
      conversationId: "conv-1",
      nativeSessionId: "claude-turn-1",
      nativeTurnId: "msg-1",
      itemId: "toolu_1",
      payload: {
        tool: "today_plan",
        status: "running",
      },
    });
    expect(callEvt.payload.argumentsSummary).toContain("录音4");
  });
});

describe("Claude ACT-S2 single-turn vocatrya_business MCP adapter", () => {
  it("writes an env-placeholder strict MCP config without persisting the raw token and keeps built-in tools disabled", () => {
    const workDir = makeTmp();
    const mcp = sanitizeBusinessMcpDescriptor(VALID_DESCRIPTOR);
    const inv = buildClaudeBusinessMcpInvocation({
      executablePath: "C:\\runtimes\\claude.exe",
      profileDir: "C:\\managed\\profiles\\claude_p1",
      baseEnv: { PATH: "C:\\Windows", ANTHROPIC_API_KEY: "sk-poison" },
      workingDirectory: workDir,
      model: "sonnet",
      prompt: "帮我创建今天的待办，听完 4 个 AI 产品录音并分别写笔记",
      mcp,
    });

    expect(inv.args).toContain("--tools");
    expect(inv.args[inv.args.indexOf("--tools") + 1]).toBe("");
    expect(inv.args).toContain("--strict-mcp-config");
    expect(inv.args).toContain("--setting-sources=");
    expect(inv.args).toContain("--no-session-persistence");
    expect(inv.args).not.toContain("--safe-mode");
    expect(inv.args[inv.args.indexOf("--allowedTools") + 1]).toBe(
      `mcp__${BUSINESS_MCP_SERVER_NAME}__*`,
    );

    const configPath = inv.args[inv.args.indexOf("--mcp-config") + 1];
    const rawConfig = fs.readFileSync(configPath, "utf8");
    expect(rawConfig).not.toContain(VALID_DESCRIPTOR.token);
    expect(JSON.parse(rawConfig)).toEqual({
      mcpServers: {
        [BUSINESS_MCP_SERVER_NAME]: {
          type: "http",
          url: VALID_DESCRIPTOR.url,
          headers: {
            Authorization: `Bearer \${${BUSINESS_MCP_TOKEN_ENV}}`,
          },
        },
      },
    });

    expect(inv.env[BUSINESS_MCP_TOKEN_ENV]).toBe(VALID_DESCRIPTOR.token);
    expect(inv.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(inv.env.CLAUDE_CONFIG_DIR).toBe("C:\\managed\\profiles\\claude_p1");
  });

  it("preserves image input through the Claude stream-json business invocation", () => {
    const workDir = makeTmp();
    const mcp = sanitizeBusinessMcpDescriptor(VALID_DESCRIPTOR);
    const attachments = [
      { type: "image", mediaType: "image/png", base64: "AAAA" },
    ];
    const inv = buildClaudeBusinessMcpInvocation({
      executablePath: "C:\\runtimes\\claude.exe",
      profileDir: "C:\\managed\\profiles\\claude_p1",
      baseEnv: { PATH: "C:\\Windows" },
      workingDirectory: workDir,
      model: "sonnet",
      prompt: "看图写笔记",
      attachments,
      mcp,
    });
    expect(inv.args).toContain("--input-format");
    expect(inv.args[inv.args.indexOf("--input-format") + 1]).toBe("stream-json");
    let payload = "";
    inv.onStdinReady({
      write(chunk) { payload += chunk; },
      end(chunk) { if (typeof chunk === "string") payload += chunk; },
      on() {},
    });
    const parsed = JSON.parse(payload.trim());
    expect(parsed.message.content[0]).toEqual({ type: "text", text: "看图写笔记" });
    expect(parsed.message.content[1]).toEqual({
      type: "image",
      source: { type: "base64", media_type: "image/png", data: "AAAA" },
    });
  });

  it("streams multi-step tool_use + tool_result + text deltas in one process and fails closed on foreign tools", () => {
    const parser = createClaudeBusinessStreamParser({
      ceilingTools: ["today_plan_read", "today_plan"],
      turnSessionId: "claude-s1",
      turnKey: "turn-1",
      conversationId: "conv-1",
    });

    const lines = [
      {
        type: "assistant",
        message: {
          id: "msg_step1",
          content: [
            {
              type: "tool_use",
              id: "toolu_plan",
              name: "mcp__vocatrya_business__today_plan",
              input: { action: "add", items: ["A", "B", "C", "D"] },
            },
          ],
        },
      },
      {
        type: "stream_event",
        event: { type: "message_stop" },
      },
      {
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_plan",
              content: [{ type: "text", text: '{"status":"ok","added":4}' }],
            },
          ],
        },
      },
      {
        type: "stream_event",
        event: {
          type: "content_block_delta",
          delta: { type: "text_delta", text: "已创建 4 项今日待办。" },
        },
      },
      {
        type: "result",
        subtype: "success",
        is_error: false,
        result: "已创建 4 项今日待办。",
      },
    ];

    const emitted = [];
    for (const frame of lines) {
      emitted.push(...parser.push(`${JSON.stringify(frame)}\n`));
    }
    emitted.push(...parser.finish());

    expect(emitted).toMatchObject([
      {
        type: "native-event",
        kind: "tool_call",
        itemId: "toolu_plan",
        payload: { tool: "today_plan", status: "running" },
      },
      {
        type: "native-event",
        kind: "tool_result",
        itemId: "toolu_plan",
        payload: { tool: "today_plan", status: "completed" },
      },
      { type: "text-delta", delta: "已创建 4 项今日待办。" },
      { type: "completed", text: "已创建 4 项今日待办。" },
    ]);

    const badParser = createClaudeBusinessStreamParser({
      ceilingTools: ["today_plan"],
      turnSessionId: "claude-s2",
      turnKey: "turn-2",
      conversationId: "conv-2",
    });
    const breach = badParser.push(
      `${JSON.stringify({
        type: "assistant",
        message: {
          id: "msg_bad",
          content: [{ type: "tool_use", id: "toolu_bash", name: "Bash", input: { command: "whoami" } }],
        },
      })}\n`,
    );
    expect(breach).toEqual([{ type: "error", code: "CLI_BUSINESS_UNEXPECTED_TOOL" }]);
  });

  it("classifies Claude terminal tool-capability and bridge handshake failures distinctly", () => {
    const params = {
      ceilingTools: ["today_plan"],
      turnSessionId: "claude-errors",
      turnKey: "turn-errors",
      conversationId: "conv-errors",
    };
    const unsupported = createClaudeBusinessStreamParser(params);
    expect(
      unsupported.push(
        `${JSON.stringify({
          type: "result",
          subtype: "error_during_execution",
          is_error: true,
          result: "The selected model does not support tool use",
        })}\n`,
      ),
    ).toEqual([{ type: "error", code: "TOOLS_NOT_SUPPORTED" }]);

    const handshake = createClaudeBusinessStreamParser(params);
    expect(
      handshake.push(
        `${JSON.stringify({
          type: "error",
          error: { message: "MCP server vocatrya_business handshake failed: 401 Unauthorized" },
        })}\n`,
      ),
    ).toEqual([{ type: "error", code: "TOOL_BRIDGE_UNAVAILABLE" }]);
  });
});
