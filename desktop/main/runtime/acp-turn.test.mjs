import { describe, expect, it, vi } from "vitest";
import acpTurn from "./acp-turn.js";

const {
  ACP_MCP_HTTP_UNSUPPORTED,
  createAcpTurnStreamParser,
} = acpTurn;

const MCP = {
  url: "http://127.0.0.1:43110/api/internal/native-business-mcp",
  bearerTokenEnvVar: "VOCATRYA_NATIVE_BUSINESS_MCP_TOKEN",
  token: "nbt_test_token",
  allowedTools: ["today_plan", "list_jobs"],
  unlockableTools: ["today_plan", "list_jobs", "task_write"],
};

const BUSINESS_TURN = {
  conversationId: "conv-1",
  turnKey: "turn-1",
  sessionId: "business-turn-1",
};

const ALLOW_ONCE = [
  { optionId: "allow-always", name: "Allow always", kind: "allow_always" },
  { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
];

function harness(options = {}) {
  const writes = [];
  const stdin = {
    write: (line) => writes.push(JSON.parse(line)),
    end: vi.fn(),
  };
  const parser = createAcpTurnStreamParser({
    prompt: "Use the business tools when needed",
    model: "model-x",
    workingDirectory: "C:\\tmp\\vocatrya-work",
    nativeBusinessMcp: MCP,
    businessTurn: BUSINESS_TURN,
    ...options,
  });
  parser.attachStdin(stdin);
  const push = (message) =>
    parser.push(Buffer.from(`${JSON.stringify(message)}\n`, "utf8"));
  const openSession = () => {
    push({
      id: 1,
      result: {
        agentCapabilities: {
          mcpCapabilities: { http: true },
          promptCapabilities: { image: true, embeddedContext: true },
        },
      },
    });
    push({ id: 2, result: { sessionId: "s1" } });
  };
  const permission = ({ id = 90, sessionId = "s1", toolCall, options = ALLOW_ONCE }) =>
    push({
      jsonrpc: "2.0",
      id,
      method: "session/request_permission",
      params: { sessionId, toolCall, options },
    });
  const toolUpdate = (toolCall) =>
    push({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "s1",
        update: { sessionUpdate: "tool_call", status: "in_progress", ...toolCall },
      },
    });
  const toolPatch = (toolCall) =>
    push({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "s1",
        update: { sessionUpdate: "tool_call_update", ...toolCall },
      },
    });
  return { parser, writes, stdin, push, openSession, permission, toolUpdate, toolPatch };
}

function lastPermissionOutcome(writes) {
  return writes.at(-1)?.result?.outcome;
}

describe("ACP vocatrya_business turn driver", () => {
  it("disables client fs/terminal and mounts exactly the per-turn HTTP business server", () => {
    const h = harness();
    expect(h.writes[0]).toMatchObject({
      method: "initialize",
      params: {
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
      },
    });
    h.openSession();
    expect(h.writes[1].method).toBe("session/new");
    expect(h.writes[1].params.mcpServers).toEqual([
      {
        type: "http",
        name: "vocatrya_business",
        url: MCP.url,
        headers: [{ name: "Authorization", value: `Bearer ${MCP.token}` }],
      },
    ]);
  });

  it("fails with the precise bridge capability error when HTTP MCP is unsupported", () => {
    const h = harness();
    const events = h.push({
      id: 1,
      result: {
        agentCapabilities: {
          mcpCapabilities: { sse: true },
          promptCapabilities: { image: true },
        },
      },
    });
    expect(events).toEqual([{ type: "error", code: ACP_MCP_HTTP_UNSUPPORTED }]);
    expect(h.writes).toHaveLength(1);
    expect(h.stdin.end).toHaveBeenCalled();
  });

  it("approves two consecutive Cursor vocatrya_business calls in one session and emits tool events", () => {
    const h = harness();
    h.openSession();
    const allEvents = [];

    for (const [toolCallId, tool] of [
      ["cursor-call-1", "today_plan"],
      ["cursor-call-2", "list_jobs"],
      ["cursor-call-3", "task_write"],
    ]) {
      allEvents.push(
        ...h.toolUpdate({
          toolCallId,
          title: `vocatrya_business: ${tool}`,
          kind: "other",
          rawInput: {
            providerIdentifier: "vocatrya_business",
            toolName: tool,
            args: tool === "today_plan" ? { action: "read" } : {},
          },
        }),
      );
      h.permission({
        toolCall: {
          toolCallId,
          title: `vocatrya_business: ${tool}`,
          kind: "other",
        },
      });
      expect(lastPermissionOutcome(h.writes)).toEqual({
        outcome: "selected",
        optionId: "allow-once",
      });
      allEvents.push(
        ...h.toolPatch({
          toolCallId,
          status: "completed",
          rawOutput: {
            content: [{ type: "text", text: JSON.stringify({ ok: true, tool }) }],
          },
        }),
      );
    }

    const native = allEvents.filter((event) => event.type === "native-event");
    expect(native.filter((event) => event.kind === "tool_call")).toHaveLength(3);
    expect(native.filter((event) => event.kind === "tool_result")).toHaveLength(3);
    expect(native.map((event) => event.payload.tool)).toEqual([
      "today_plan",
      "today_plan",
      "list_jobs",
      "list_jobs",
      "task_write",
      "task_write",
    ]);
    expect(native[0]).toMatchObject({
      conversationId: BUSINESS_TURN.conversationId,
      nativeSessionId: BUSINESS_TURN.sessionId,
      nativeTurnId: BUSINESS_TURN.turnKey,
    });
    expect(native[1].payload.status).toBe("completed");
  });

  it("emits an approval receipt supplied after a completed update", () => {
    const h = harness();
    h.openSession();
    h.toolUpdate({
      toolCallId: "approval",
      name: "mcp__vocatrya_business__task_write",
      kind: "other",
    });
    expect(h.toolPatch({
      toolCallId: "approval", status: "completed", rawOutput: { content: [] },
    })).toEqual([]);
    const receipt = JSON.stringify({
      status: "approval_required", saved: false, tool: "task_write", proposalId: "proposal-1",
    });
    expect(h.toolPatch({
      toolCallId: "approval",
      rawOutput: { content: [{ type: "text", text: receipt }] },
    })).toMatchObject([{
      kind: "tool_result", payload: { status: "completed", resultSummary: receipt },
    }]);
    expect(h.toolPatch({ toolCallId: "approval", rawOutput: receipt })).toEqual([]);
  });

  it("approves Devin qualified MCP names and Grok use_tool mediation structurally", () => {
    const h = harness();
    h.openSession();

    h.toolUpdate({
      toolCallId: "devin-call",
      name: "mcp__vocatrya_business__today_plan",
      kind: "other",
      rawInput: { action: "read" },
    });
    h.permission({
      id: 91,
      toolCall: { toolCallId: "devin-call", kind: "other" },
    });
    expect(lastPermissionOutcome(h.writes)).toEqual({
      outcome: "selected",
      optionId: "allow-once",
    });

    h.toolUpdate({
      toolCallId: "grok-call",
      name: "use_tool",
      kind: "other",
      rawInput: {
        tool_name: "vocatrya_business__list_jobs",
        tool_input: { status: "applied" },
      },
    });
    h.permission({
      id: 92,
      toolCall: { toolCallId: "grok-call", kind: "other" },
    });
    expect(lastPermissionOutcome(h.writes)).toEqual({
      outcome: "selected",
      optionId: "allow-once",
    });
  });

  it("approves Antigravity call_mcp_tool only for exact server and allowlisted tool", () => {
    const h = harness();
    h.openSession();
    const request = (id, server, tool) => {
      h.permission({
        id,
        toolCall: {
          toolCallId: `agy-${id}`,
          name: "call_mcp_tool",
          kind: "other",
          args: { ServerName: server, ToolName: tool, Arguments: {} },
        },
      });
      return lastPermissionOutcome(h.writes);
    };
    expect(request(93, "vocatrya_business", "today_plan")).toEqual({
      outcome: "selected",
      optionId: "allow-once",
    });
    expect(request(94, "vocatrya_business", "other_tool").outcome).toBe("cancelled");
    expect(request(95, "other_server", "today_plan").outcome).toBe("cancelled");
  });

  it("cancels built-in shell/file tools even when their text claims to be vocatrya_business", () => {
    const h = harness();
    h.openSession();
    for (const [id, kind, title] of [
      [96, "execute", "`vocatrya_business --shell`"],
      [97, "read", "Read `vocatrya_business`"],
      [98, "edit", "Write vocatrya_business"],
    ]) {
      h.permission({
        id,
        toolCall: {
          toolCallId: `builtin-${id}`,
          title,
          kind,
          rawInput: {
            providerIdentifier: "vocatrya_business",
            toolName: "today_plan",
            args: {},
          },
        },
      });
      expect(lastPermissionOutcome(h.writes).outcome).toBe("cancelled");
    }
  });

  it("cancels foreign MCP servers, ambiguous identities, title-only spoofs, wrong sessions, and missing allow_once", () => {
    const h = harness();
    h.openSession();

    h.toolUpdate({
      toolCallId: "foreign",
      kind: "other",
      rawInput: { providerIdentifier: "foreign_server", toolName: "today_plan", args: {} },
    });
    h.permission({ id: 99, toolCall: { toolCallId: "foreign", kind: "other" } });
    expect(lastPermissionOutcome(h.writes).outcome).toBe("cancelled");

    h.toolUpdate({
      toolCallId: "ambiguous",
      name: "mcp__vocatrya_business__today_plan",
      kind: "other",
      rawInput: { providerIdentifier: "vocatrya_business", toolName: "list_jobs", args: {} },
    });
    h.permission({ id: 100, toolCall: { toolCallId: "ambiguous", kind: "other" } });
    expect(lastPermissionOutcome(h.writes).outcome).toBe("cancelled");

    h.permission({
      id: 101,
      toolCall: { toolCallId: "title-only", title: "vocatrya_business: today_plan", kind: "other" },
    });
    expect(lastPermissionOutcome(h.writes).outcome).toBe("cancelled");

    h.toolUpdate({
      toolCallId: "wrong-session",
      kind: "other",
      rawInput: { providerIdentifier: "vocatrya_business", toolName: "today_plan", args: {} },
    });
    h.permission({
      id: 102,
      sessionId: "s2",
      toolCall: { toolCallId: "wrong-session", kind: "other" },
    });
    expect(lastPermissionOutcome(h.writes).outcome).toBe("cancelled");

    h.permission({
      id: 103,
      toolCall: { toolCallId: "wrong-session", kind: "other" },
      options: [{ optionId: "always", kind: "allow_always" }],
    });
    expect(lastPermissionOutcome(h.writes).outcome).toBe("cancelled");
  });

  it("rejects a malformed business bridge descriptor instead of degrading to text-only", () => {
    const h = harness({
      nativeBusinessMcp: { ...MCP, url: "https://example.test/mcp" },
    });
    expect(h.push("")).toEqual([
      { type: "error", code: "PERMISSION_BOUNDARY_NOT_READY" },
    ]);
    expect(h.writes).toHaveLength(0);

    const missingTurn = harness({ businessTurn: null });
    expect(missingTurn.push("")).toEqual([
      { type: "error", code: "PERMISSION_BOUNDARY_NOT_READY" },
    ]);
    expect(missingTurn.writes).toHaveLength(0);
  });
});
