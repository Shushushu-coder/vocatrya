// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { seedAccount } from "../helpers/backupTestDb";
import type { ConversationRequest } from "@/lib/agent/conversationRequest";
import { executeAccountBusinessTurn } from "@/lib/agent/nativeSession.server";
import {
  executeNativeBusinessToolCall,
  resetNativeBusinessTickets,
  resolveNativeBusinessTicket,
} from "@/lib/agent/nativeBusinessMcp.server";
import { getOperationProposal } from "@/lib/agent/operationProposal";
import { undoTodayPlanOperation } from "@/lib/todayPlan/service";
import db from "@/lib/db";

const ctx = await vi.hoisted(async () => {
  const h = await import("../helpers/backupTestDb");
  const d = h.makeTestDbUrl();
  h.pushSchema(d.url);
  return d;
});

const streamMock = vi.hoisted(() => ({
  executeAIConnectionTextStream: vi.fn(),
}));

vi.mock("@/lib/db", async () => {
  const { PrismaClient } = await import("@prisma/client");
  return { default: new PrismaClient({ datasources: { db: { url: ctx.url } } }) };
});

vi.mock("@/lib/ai/streaming-execution", () => ({
  executeAIConnectionTextStream: streamMock.executeAIConnectionTextStream,
  fetchAccountRuntimeState: vi.fn(),
  checkStreamingTurnReadiness: vi.fn(),
}));

vi.mock("@/lib/scheduler", () => ({ syncSchedulerState: vi.fn() }));

let userId: string;
beforeAll(async () => {
  userId = await seedAccount(db, "account-business-turn@vocatrya.test");
});
afterAll(async () => {
  await db.$disconnect();
});
beforeEach(() => {
  vi.clearAllMocks();
  resetNativeBusinessTickets();
});

type StreamInput = {
  nativeBusinessMcp?: {
    token: string;
    allowedTools: readonly string[];
    unlockableTools: readonly string[];
  };
  businessTurn?: {
    conversationId: string;
    turnKey: string;
    sessionId: string;
  };
};

async function createOwnedConversation(permissionMode: "ask" | "rules" | "full" = "ask") {
  const requestId = randomUUID();
  const row = await db.chatConversation.create({
    data: {
      userId,
      executionPath: "ACCOUNT_BUSINESS_MCP_V1",
      agentRole: "pilot",
      context: JSON.stringify({
        version: 1,
        items: [],
        permissionMode,
      }),
      messages: "[]",
      activeRequestId: requestId,
      activeRequestExpiresAt: new Date(Date.now() + 60_000),
    },
  });
  const turn = await db.chatTurn.create({
    data: {
      userId,
      conversationId: row.id,
      requestId,
      status: "RUNNING",
    },
  });
  const step = await db.chatTurnStep.create({
    data: {
      userId,
      conversationId: row.id,
      turnId: turn.id,
      stepIndex: 0,
      role: "pilot",
      objective: "执行用户请求",
      executionPath: "ACCOUNT_BUSINESS_MCP_V1",
      status: "RUNNING",
    },
  });
  return { conversation: row, requestId, stepId: step.id, sessionId: `turn-${step.id}` };
}

function requestFor(conversationId: string, requestId: string): ConversationRequest {
  return {
    operation: "send",
    userId,
    conversationId,
    requestId,
    revision: 0,
    messages: [],
    responseMessageId: "assistant-1",
    released: false,
    wrote: false,
  };
}

function nativeToolEvent(input: {
  conversationId: string;
  sessionId: string;
  turnKey: string;
  itemId: string;
  kind: "tool_call" | "tool_result";
  tool: string;
  status: "running" | "completed" | "failed";
  argumentsSummary?: string;
  resultSummary?: string;
}) {
  return {
    type: "native-event",
    version: 1,
    kind: input.kind,
    conversationId: input.conversationId,
    nativeSessionId: input.sessionId,
    nativeTurnId: input.turnKey,
    itemId: input.itemId,
    occurredAt: new Date().toISOString(),
    payload: {
      tool: input.tool,
      status: input.status,
      ...(input.argumentsSummary ? { argumentsSummary: input.argumentsSummary } : {}),
      ...(input.resultSummary ? { resultSummary: input.resultSummary } : {}),
    },
  };
}

function receiptText(result: Awaited<ReturnType<typeof executeNativeBusinessToolCall>>): string {
  if (!result.ok) return JSON.stringify({ status: "failed", error: result.error });
  const first = result.content[0] as { type?: string; text?: string } | undefined;
  return first?.type === "text" && typeof first.text === "string" ? first.text : "{}";
}

async function collectTurn(args: {
  conversationId: string;
  requestId: string;
  stepId: string;
  permissionMode?: "ask" | "rules" | "full";
}) {
  const events: unknown[] = [];
  for await (const event of executeAccountBusinessTurn({
    request: requestFor(args.conversationId, args.requestId),
    connectionId: "conn-devin",
    connectionDisplayName: "Devin Workstation",
    provider: "DEVIN",
    model: "swe-2",
    prompt: "完整转写后的用户请求",
    signal: new AbortController().signal,
    origin: "http://127.0.0.1:3000",
    allowedBusinessTools: ["load_tool_group", "today_plan", "today_plan_read", "list_jobs"],
    unlockableBusinessTools: [
      "load_tool_group",
      "today_plan",
      "today_plan_read",
      "list_jobs",
      "list_tasks",
      "task_write",
    ],
    permissionMode: args.permissionMode ?? "ask",
    agentRole: "pilot",
    unified: true,
    freshNativeFull: true,
    stepId: args.stepId,
    turnKey: "u-1",
  })) {
    events.push(event);
  }
  return events;
}

describe("executeAccountBusinessTurn — single-turn vocatrya_business orchestration", () => {
  it.each([false, true])("writes first-turn today_plan(add) with a trusted undo receipt (truncated output: %s)", async (truncated) => {
    const { conversation, requestId, stepId, sessionId } = await createOwnedConversation("ask");
    const items = [
      "听完 Claude 产品录音并写笔记",
      "听完 ChatGPT 产品录音并写笔记",
      "听完 Gemini 产品录音并写笔记",
      "听完 Devin 产品录音并写笔记",
    ];
    let captured: StreamInput | undefined;
    let token = "";
    let operationId = "";

    streamMock.executeAIConnectionTextStream.mockImplementation(async function* (input: StreamInput) {
      captured = input;
      token = input.nativeBusinessMcp!.token;
      const ticket = resolveNativeBusinessTicket(token);
      expect(ticket).not.toBeNull();
      const result = await executeNativeBusinessToolCall({
        record: ticket!,
        name: "today_plan",
        args: { action: "add", target: "today", items },
        db,
      });
      if (!result.ok) throw new Error(`today_plan failed: ${result.error}`);
      const receipt = receiptText(result);
      operationId = JSON.parse(receipt).operationId;
      yield nativeToolEvent({
        conversationId: conversation.id,
        sessionId,
        turnKey: "u-1",
        itemId: "call-today-plan-1",
        kind: "tool_call",
        tool: "today_plan",
        status: "running",
        argumentsSummary: JSON.stringify({ action: "add", target: "today", items }),
      });
      yield nativeToolEvent({
        conversationId: conversation.id,
        sessionId,
        turnKey: "u-1",
        itemId: "call-today-plan-1",
        kind: "tool_result",
        tool: "today_plan",
        status: "completed",
        resultSummary: truncated ? receipt.slice(0, 80) + "…" : receipt,
      });
      yield { type: "text-delta", delta: "已创建 4 条今日计划。" };
      yield { type: "completed", text: "已创建 4 条今日计划。" };
    });

    const events = await collectTurn({ conversationId: conversation.id, requestId, stepId });

    expect(captured?.nativeBusinessMcp?.allowedTools).toContain("today_plan");
    expect(captured?.nativeBusinessMcp?.allowedTools).not.toContain("task_write");
    expect(captured?.nativeBusinessMcp?.unlockableTools).toEqual(
      expect.arrayContaining(["today_plan", "list_tasks", "task_write"]),
    );
    expect(captured?.businessTurn).toEqual({
      conversationId: conversation.id,
      turnKey: "u-1",
      sessionId,
    });
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "native-event", kind: "tool_result" }),
        expect.objectContaining({ type: "completed", text: "已创建 4 条今日计划。" }),
      ]),
    );

    const persisted = await db.todayPlanItem.findMany({
      where: { userId, conversationId: conversation.id },
      include: { task: true },
    });
    expect(persisted).toHaveLength(4);
    expect(persisted.map((row) => row.task.title)).toEqual(expect.arrayContaining(items));
    expect(resolveNativeBusinessTicket(token)).toBeNull();
    expect(events.filter(event =>
      (event as { payload?: { todayPlanReceipt?: unknown } }).payload?.todayPlanReceipt,
    )).toMatchObject([{
      kind: "tool_result",
      payload: { todayPlanReceipt: { operationId, undoable: true, saved: true } },
    }]);
    expect(await undoTodayPlanOperation({ userId, conversationId: conversation.id }, operationId, db))
      .toMatchObject({ status: "ok", reverted: 4 });
  });

  it("supports same-turn load_tool_group then task_write, persists the approval proposal, and revokes the ticket", async () => {
    const { conversation, requestId, stepId, sessionId } = await createOwnedConversation("ask");
    let token = "";
    let proposalId = "";

    streamMock.executeAIConnectionTextStream.mockImplementation(async function* (input: StreamInput) {
      token = input.nativeBusinessMcp!.token;
      expect(input.nativeBusinessMcp!.allowedTools).not.toContain("task_write");
      expect(input.nativeBusinessMcp!.unlockableTools).toContain("task_write");
      const ticket = resolveNativeBusinessTicket(token);
      expect(ticket).not.toBeNull();

      const unlock = await executeNativeBusinessToolCall({
        record: ticket!,
        name: "load_tool_group",
        args: { group: "workspace_admin" },
        db,
      });
      if (!unlock.ok) throw new Error(`load_tool_group failed: ${unlock.error}`);
      yield nativeToolEvent({
        conversationId: conversation.id,
        sessionId,
        turnKey: "u-1",
        itemId: "call-unlock-1",
        kind: "tool_result",
        tool: "load_tool_group",
        status: "completed",
        resultSummary: receiptText(unlock),
      });

      const write = await executeNativeBusinessToolCall({
        record: ticket!,
        name: "task_write",
        args: { action: "create", title: "整理四段产品录音笔记", priority: 4 },
        db,
      });
      expect(write.ok).toBe(true);
      const writeReceipt = JSON.parse(receiptText(write)) as { proposalId?: string };
      proposalId = writeReceipt.proposalId ?? "";
      expect(proposalId).not.toBe("");
      yield nativeToolEvent({
        conversationId: conversation.id,
        sessionId,
        turnKey: "u-1",
        itemId: "call-task-write-1",
        kind: "tool_result",
        tool: "task_write",
        status: "completed",
        resultSummary: receiptText(write),
      });
      yield { type: "completed", text: "已创建待确认提案。" };
    });

    const events = await collectTurn({ conversationId: conversation.id, requestId, stepId });
    const approvalResult = events.find(
      (event) =>
        typeof event === "object" &&
        event !== null &&
        (event as { itemId?: string }).itemId === "call-task-write-1",
    ) as { payload?: Record<string, unknown> } | undefined;

    expect(approvalResult?.payload).toMatchObject({
      tool: "task_write",
      status: "approval_required",
      proposalId,
    });
    const proposal = await getOperationProposal(db, { userId, proposalId });
    expect(proposal).toMatchObject({
      conversationId: conversation.id,
      toolName: "task_write",
      status: "PROPOSED",
    });
    expect(await db.task.count({ where: { userId, title: "整理四段产品录音笔记" } })).toBe(0);
    expect(resolveNativeBusinessTicket(token)).toBeNull();
  });

  it("rejects cross-turn evidence as a business bridge failure and still revokes the ticket", async () => {
    const { conversation, requestId, stepId } = await createOwnedConversation("ask");
    let token = "";
    streamMock.executeAIConnectionTextStream.mockImplementation(async function* (input: StreamInput) {
      token = input.nativeBusinessMcp!.token;
      yield nativeToolEvent({
        conversationId: conversation.id,
        sessionId: "turn-other-step",
        turnKey: "u-1",
        itemId: "foreign-1",
        kind: "tool_result",
        tool: "today_plan",
        status: "completed",
        resultSummary: "{}",
      });
      yield { type: "completed", text: "untrusted" };
    });

    await expect(collectTurn({ conversationId: conversation.id, requestId, stepId })).rejects.toMatchObject({
      code: "TOOL_BRIDGE_UNAVAILABLE",
      details: { connectionDisplayName: "Devin Workstation" },
    });
    expect(resolveNativeBusinessTicket(token)).toBeNull();
  });

  it("passes through explicit model tool-support failure with safe display-name attribution", async () => {
    const { conversation, requestId, stepId } = await createOwnedConversation("ask");
    let token = "";
    streamMock.executeAIConnectionTextStream.mockImplementation(async function* (input: StreamInput) {
      token = input.nativeBusinessMcp!.token;
      const { AIBusinessError } = await import("@/lib/ai/connections");
      throw new AIBusinessError("TOOLS_NOT_SUPPORTED", "vendor CLI does not advertise MCP tools");
    });

    await expect(collectTurn({ conversationId: conversation.id, requestId, stepId })).rejects.toMatchObject({
      code: "TOOLS_NOT_SUPPORTED",
      details: { connectionDisplayName: "Devin Workstation" },
    });
    expect(resolveNativeBusinessTicket(token)).toBeNull();
  });
});
