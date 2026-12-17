// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { NextRequest } from "next/server";
import type { UIMessage } from "ai";
import { seedAccount } from "../helpers/backupTestDb";
import type { ConversationRequest } from "@/lib/agent/conversationRequest";
import {
  executeNativeBusinessToolCall,
  resetNativeBusinessTickets,
  resolveNativeBusinessTicket,
} from "@/lib/agent/nativeBusinessMcp.server";
import { getOperationProposal, type OperationProposalReceipt } from "@/lib/agent/operationProposal";
import { parseConversationContext } from "@/lib/agent/conversationContext";
import { AGENT_NATIVE_TOOL_PART_TYPE } from "@/models/agent.model";
import { AIBusinessError } from "@/lib/ai/connections";
import db from "@/lib/db";

const ctx = await vi.hoisted(async () => {
  const h = await import("../helpers/backupTestDb");
  const d = h.makeTestDbUrl();
  h.pushSchema(d.url);
  return d;
});

const mocks = vi.hoisted(() => ({
  executeAIConnectionTextStream: vi.fn(),
  precheckUnifiedPlanSteps: vi.fn(),
  buildNativeModelMessages: vi.fn(),
  prepareWorkspaceTruthDelta: vi.fn(async () => ({})),
  prepareNativeTurnTailDelivery: vi.fn(async () => ({ proposalReceipts: [] })),
}));

vi.mock("@/lib/db", async () => {
  const { PrismaClient } = await import("@prisma/client");
  return { default: new PrismaClient({ datasources: { db: { url: ctx.url } } }) };
});

vi.mock("@/lib/ai/streaming-execution", () => ({
  executeAIConnectionTextStream: mocks.executeAIConnectionTextStream,
  fetchAccountRuntimeState: vi.fn(),
  checkStreamingTurnReadiness: vi.fn(),
}));

vi.mock("@/lib/agent/unifiedModelResolver.server", () => ({
  precheckUnifiedPlanSteps: mocks.precheckUnifiedPlanSteps,
  userHasUnifiedModelConfig: vi.fn(async () => true),
}));

vi.mock("@/lib/agent/nativeContextBuilder", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/agent/nativeContextBuilder")>();
  return {
    ...actual,
    buildNativeModelMessages: mocks.buildNativeModelMessages,
    buildNativeSystemPrompt: ({ baseSystemPrompt }: { baseSystemPrompt: string }) => baseSystemPrompt,
    prepareWorkspaceTruthDelta: mocks.prepareWorkspaceTruthDelta,
    prepareNativeTurnTailDelivery: mocks.prepareNativeTurnTailDelivery,
  };
});

vi.mock("@/lib/agent/longTermMemory.server", () => ({
  managedMemoryBlockForConversation: vi.fn(async () => ""),
  nativeMemoryBlockForConversation: vi.fn(async () => ""),
}));
vi.mock("@/lib/agent/longTermMemoryExtractor.server", () => ({
  scheduleLongTermMemoryExtraction: vi.fn(),
}));
vi.mock("@/lib/agent/conversationSummaryStore", () => ({
  loadConversationSummaryStatus: vi.fn(async () => ({
    freshSummary: null,
    circuitBreakerOpen: false,
    failureCount: 0,
  })),
}));
vi.mock("@/lib/agent/conversationSummaryScheduler", () => ({
  scheduleCareerDialogueSummary: vi.fn(),
}));
vi.mock("@/lib/agent/task/agentTaskHandoffTrigger", () => ({
  scheduleTaskHandoff: vi.fn(),
}));
vi.mock("@/lib/agent/conversationStream", () => ({
  conversationCommitStream: (stream: ReadableStream) => stream,
}));
vi.mock("@/lib/scheduler", () => ({ syncSchedulerState: vi.fn() }));

import { unifiedChatResponse } from "@/lib/agent/unifiedTurnOrchestrator.server";

let userId: string;
beforeAll(async () => {
  userId = await seedAccount(db, "account-orchestration@vocatrya.test");
});
afterAll(async () => {
  await db.$disconnect();
});

const USER_TEXT = "听完 4 个 AI 产品录音并分别写笔记，然后加入今天计划";
const userMessage = {
  id: "u-business-1",
  role: "user",
  parts: [{ type: "text", text: USER_TEXT }],
} as UIMessage;

function accountTarget(objective = USER_TEXT) {
  return {
    role: "voca" as const,
    objective,
    connectionId: "conn-devin",
    model: "swe-2",
    provider: "DEVIN",
    backendKind: "DEVIN_RUNTIME",
    connectionDisplayName: "Devin Workstation",
    executionPath: "ACCOUNT_BUSINESS_MCP_V1" as const,
    configSource: "default" as const,
    connectionClass: "ACCOUNT_LOGIN" as const,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  resetNativeBusinessTickets();
  mocks.precheckUnifiedPlanSteps.mockResolvedValue([accountTarget()]);
  mocks.buildNativeModelMessages.mockImplementation(async () => ({
    modelMessages: [{ role: "user", content: USER_TEXT }],
  }));
});

async function createConversation() {
  const requestId = randomUUID();
  const context = JSON.stringify({ version: 1, items: [], permissionMode: "ask" });
  const row = await db.chatConversation.create({
    data: {
      userId,
      title: "account business orchestration",
      messages: JSON.stringify([userMessage]),
      context,
      chatMode: "UNIFIED",
      executionPath: "ACCOUNT_BUSINESS_MCP_V1",
      activeRequestId: requestId,
      activeRequestExpiresAt: new Date(Date.now() + 60_000),
    },
  });
  const request: ConversationRequest = {
    operation: "send",
    userId,
    conversationId: row.id,
    requestId,
    revision: 0,
    messages: [userMessage],
    responseMessageId: "assistant-1",
    released: false,
    wrote: false,
  };
  return { row, request };
}

function fakeNextRequest() {
  return {
    cookies: { get: () => undefined },
    signal: new AbortController().signal,
    nextUrl: { origin: "http://127.0.0.1:3000" },
  } as unknown as NextRequest;
}

function orchestrationInput(row: Awaited<ReturnType<typeof createConversation>>["row"], request: ConversationRequest) {
  return {
    req: fakeNextRequest(),
    userId,
    conversationId: row.id,
    conversation: row,
    request,
    operation: "send" as const,
    permissionMode: "ask" as const,
    personalInstructions: "",
    fileTexts: [],
    conversationContext: { version: 1 as const, items: [], permissionMode: "ask" as const },
    freshNativeFull: true,
    canonicalJobs: true,
    notionTools: [],
    feishuTools: [],
    taskSession: null,
  };
}

async function consumeResponse(response: Response) {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let text = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  return text;
}

type BusinessStreamInput = {
  prompt: string;
  nativeBusinessMcp: {
    token: string;
    allowedTools: string[];
    unlockableTools: string[];
  };
  businessTurn: {
    conversationId: string;
    turnKey: string;
    sessionId: string;
  };
  attachments?: unknown;
};

function receiptText(result: Awaited<ReturnType<typeof executeNativeBusinessToolCall>>): string {
  if (!result.ok) throw new Error(`tool call failed: ${result.error}`);
  const first = result.content[0] as { type?: string; text?: string } | undefined;
  return first?.type === "text" && typeof first.text === "string" ? first.text : "{}";
}

function bridgeToolEvent(input: BusinessStreamInput, event: {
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
    kind: event.kind,
    conversationId: input.businessTurn.conversationId,
    nativeSessionId: input.businessTurn.sessionId,
    nativeTurnId: input.businessTurn.turnKey,
    itemId: event.itemId,
    occurredAt: new Date().toISOString(),
    payload: {
      tool: event.tool,
      status: event.status,
      ...(event.argumentsSummary ? { argumentsSummary: event.argumentsSummary } : {}),
      ...(event.resultSummary ? { resultSummary: event.resultSummary } : {}),
    },
  };
}

describe("unifiedTurnOrchestrator — ACCOUNT_BUSINESS_MCP_V1", () => {
  it("orchestrates direct writes, same-turn group unlock, approval proposal persistence, UI cards, and ticket revocation", async () => {
    const { row, request } = await createConversation();
    const todayItems = [
      "整理 Claude 产品录音笔记",
      "整理 ChatGPT 产品录音笔记",
      "整理 Gemini 产品录音笔记",
      "整理 Devin 产品录音笔记",
    ];
    const proposalTitle = `跨工具提案-${randomUUID()}`;
    let captured: BusinessStreamInput | undefined;
    let ticketToken = "";
    let proposalId = "";

    mocks.executeAIConnectionTextStream.mockImplementation(async function* (input: BusinessStreamInput) {
      captured = input;
      ticketToken = input.nativeBusinessMcp.token;
      const ticket = resolveNativeBusinessTicket(ticketToken);
      expect(ticket).not.toBeNull();

      const today = await executeNativeBusinessToolCall({
        record: ticket!,
        name: "today_plan",
        args: { action: "add", target: "today", items: todayItems },
        db,
      });
      yield bridgeToolEvent(input, {
        itemId: "call-today-plan",
        kind: "tool_result",
        tool: "today_plan",
        status: "completed",
        resultSummary: receiptText(today),
      });

      const unlock = await executeNativeBusinessToolCall({
        record: ticket!,
        name: "load_tool_group",
        args: { group: "workspace_admin" },
        db,
      });
      yield bridgeToolEvent(input, {
        itemId: "call-unlock-workspace",
        kind: "tool_result",
        tool: "load_tool_group",
        status: "completed",
        resultSummary: receiptText(unlock),
      });

      const write = await executeNativeBusinessToolCall({
        record: ticket!,
        name: "task_write",
        args: { action: "create", title: proposalTitle, priority: 4 },
        db,
      });
      const writeReceipt = JSON.parse(receiptText(write)) as { proposalId?: string };
      proposalId = writeReceipt.proposalId ?? "";
      yield bridgeToolEvent(input, {
        itemId: "call-task-write",
        kind: "tool_result",
        tool: "task_write",
        status: "completed",
        resultSummary: receiptText(write),
      });
      yield { type: "text-delta", delta: "已写入今天计划，并创建了一条待确认提案。" };
      yield { type: "completed", text: "已写入今天计划，并创建了一条待确认提案。" };
    });

    const response = await unifiedChatResponse(orchestrationInput(row, request));
    const wire = await consumeResponse(response);

    expect(captured).toBeDefined();
    expect(captured!.prompt).toContain(USER_TEXT);
    expect(captured!.prompt).not.toContain("text-only mode");
    expect(captured!.attachments).toBeUndefined();
    expect(Object.keys(captured!.nativeBusinessMcp).sort()).toEqual([
      "allowedTools",
      "bearerTokenEnvVar",
      "token",
      "unlockableTools",
      "url",
    ]);
    expect(captured!.nativeBusinessMcp.allowedTools).toContain("today_plan");
    expect(captured!.nativeBusinessMcp.allowedTools).not.toContain("task_write");
    expect(captured!.nativeBusinessMcp.unlockableTools).toEqual(
      expect.arrayContaining(["today_plan", "task_write", "list_tasks"]),
    );
    expect(captured!.businessTurn).toMatchObject({
      conversationId: row.id,
      turnKey: userMessage.id,
    });
    expect(captured!.businessTurn.sessionId).toMatch(/^turn-/);

    expect(wire).toContain("data-native-tool");
    expect(wire).toContain("approval_required");
    expect(wire).not.toContain(ticketToken);

    const persistedRow = await db.chatConversation.findUniqueOrThrow({ where: { id: row.id } });
    const persistedMessages = JSON.parse(persistedRow.messages) as UIMessage[];
    const assistant = persistedMessages.find(
      (message) => message.role === "assistant" && message.id !== userMessage.id,
    );
    expect(assistant).toBeDefined();
    expect((assistant!.metadata as { executionPath?: string } | undefined)?.executionPath).toBe("ACCOUNT_BUSINESS_MCP_V1");
    const nativeParts = (assistant!.parts ?? []).filter((part) => part.type === AGENT_NATIVE_TOOL_PART_TYPE) as Array<{
      data: { itemId: string; tool: string; status: string; proposalId?: string };
    }>;
    expect(nativeParts.map((part) => part.data.tool)).toEqual([
      "today_plan",
      "load_tool_group",
      "task_write",
    ]);
    expect(nativeParts[0].data).toMatchObject({
      todayPlanReceipt: { status: "ok", saved: true, undoable: true, operationId: expect.any(String) },
    });
    expect(nativeParts[2].data).toMatchObject({
      status: "approval_required",
      proposalId,
    });

    const todayRows = await db.todayPlanItem.findMany({
      where: { userId, conversationId: row.id },
      include: { task: true },
    });
    expect(todayRows).toHaveLength(4);
    expect(todayRows.map((item) => item.task.title)).toEqual(expect.arrayContaining(todayItems));
    expect(await db.task.count({ where: { userId, title: proposalTitle } })).toBe(0);

    const proposal = await getOperationProposal(db, { userId, proposalId });
    expect(proposal).toMatchObject({
      conversationId: row.id,
      toolName: "task_write",
      status: "PROPOSED",
    });

    const steps = await db.chatTurnStep.findMany({ where: { conversationId: row.id } });
    expect(steps).toHaveLength(1);
    expect(steps[0]).toMatchObject({
      executionPath: "ACCOUNT_BUSINESS_MCP_V1",
      status: "BLOCKED_APPROVAL",
    });
    const turn = await db.chatTurn.findFirstOrThrow({ where: { conversationId: row.id } });
    expect(turn.status).toBe("BLOCKED_APPROVAL");
    expect(resolveNativeBusinessTicket(ticketToken)).toBeNull();
  });

  it("persists an undo receipt when the runtime fails after a committed plan write", async () => {
    const { row, request } = await createConversation();
    let operationId = "";
    mocks.executeAIConnectionTextStream.mockImplementation(async function* (input: BusinessStreamInput) {
      const ticket = resolveNativeBusinessTicket(input.nativeBusinessMcp.token);
      const result = await executeNativeBusinessToolCall({
        record: ticket!,
        name: "today_plan",
        args: { action: "add", target: "today", items: ["已保存的任务"] },
        db,
      });
      operationId = JSON.parse(receiptText(result)).operationId;
      throw new AIBusinessError("TOOL_BRIDGE_UNAVAILABLE", "runtime disconnected");
    });
    const wire = await consumeResponse(await unifiedChatResponse(orchestrationInput(row, request)));
    expect(wire).toContain("data-native-tool");
    expect(wire).toContain("TOOL_BRIDGE_UNAVAILABLE");
    const persisted = await db.chatConversation.findUniqueOrThrow({ where: { id: row.id } });
    expect(JSON.parse(persisted.messages).at(-1)).toMatchObject({
      role: "assistant",
      parts: [{
        type: AGENT_NATIVE_TOOL_PART_TYPE,
        data: { todayPlanReceipt: { operationId, undoable: true } },
      }],
    });
    const turn = await db.chatTurn.findFirstOrThrow({ where: { conversationId: row.id } });
    expect(turn.status).toBe("FAILED");
  });

  it("returns the attributed bridge preflight failure before opening a stream", async () => {
    const { row, request } = await createConversation();
    mocks.precheckUnifiedPlanSteps.mockRejectedValue(
      new AIBusinessError("TOOL_BRIDGE_UNAVAILABLE", "desktop rejected the business handshake", undefined, {
        connectionDisplayName: "Devin Workstation",
      }),
    );

    const response = await unifiedChatResponse(orchestrationInput(row, request));
    expect(response.status).toBe(503);
    const body = await response.json() as {
      code?: string;
      error?: string;
      details?: { connectionDisplayName?: string };
    };
    expect(body.code).toBe("TOOL_BRIDGE_UNAVAILABLE");
    expect(body.error).toContain("Devin Workstation");
    expect(body.error).not.toContain("conn-devin");
    expect(body.details?.connectionDisplayName).toBe("Devin Workstation");
    expect(mocks.executeAIConnectionTextStream).not.toHaveBeenCalled();
  });

  const receiptFixture = (proposalId: string): OperationProposalReceipt => ({
    proposalId,
    revision: 3,
    toolName: "questions_write",
    decision: "approved",
    outcome: "succeeded",
    outcomeStatus: "SUCCEEDED",
    edited: false,
    editedFields: [],
    noChanges: false,
    partial: false,
    conflict: false,
    conflictFields: [],
    entity: "question",
    entityId: "q-receipt",
    target: "update question q-receipt",
    contentSummary: "fields: answer",
    changedFields: ["answer"],
    terminalAt: new Date().toISOString(),
  });

  it("passes the durable receipt tail into the account-business prompt and marks codex delivery only after completion", async () => {
    const { row, request } = await createConversation();
    const receipt = receiptFixture(`proposal-${randomUUID()}`);
    const receiptBlock = `<operation-proposal-receipt proposalId="${receipt.proposalId}" revision="3" tool="questions_write" decision="approved" outcome="succeeded" entity="question" entityId="q-receipt" changedFields="answer" />`;
    let builderSawBlock = false;
    mocks.prepareNativeTurnTailDelivery.mockResolvedValue({
      block: receiptBlock,
      operationProposalReceiptBlock: receiptBlock,
      proposalReceipts: [receipt],
    } as never);
    mocks.buildNativeModelMessages.mockImplementation(async (input: { operationProposalReceiptBlock?: string }) => {
      builderSawBlock = input.operationProposalReceiptBlock === receiptBlock;
      return {
        modelMessages: [{ role: "user", content: `${USER_TEXT}\n\n${input.operationProposalReceiptBlock ?? ""}` }],
      };
    });
    let captured: BusinessStreamInput | undefined;
    mocks.executeAIConnectionTextStream.mockImplementation(async function* (input: BusinessStreamInput) {
      captured = input;
      yield { type: "text-delta", delta: "回执已核对。" };
      yield { type: "completed", text: "回执已核对。" };
    });

    await consumeResponse(await unifiedChatResponse(orchestrationInput(row, request)));

    expect(builderSawBlock).toBe(true);
    expect(mocks.executeAIConnectionTextStream).toHaveBeenCalledTimes(1);
    expect(captured).toBeDefined();
    expect(captured!.prompt).toContain(USER_TEXT);
    expect(captured!.prompt).toContain(receiptBlock);
    expect(captured!.prompt.indexOf(USER_TEXT)).toBeLessThan(captured!.prompt.indexOf(receiptBlock));
    const persisted = parseConversationContext(
      (await db.chatConversation.findUniqueOrThrow({ where: { id: row.id } })).context,
    );
    expect(persisted.operationProposalReceipts?.delivered[receipt.proposalId]).toMatchObject({
      revision: 3,
      paths: ["codex"],
    });
  });

  it("does not mark account-business receipt delivery when the runtime turn fails", async () => {
    const { row, request } = await createConversation();
    const receipt = receiptFixture(`proposal-${randomUUID()}`);
    const receiptBlock = `<operation-proposal-receipt proposalId="${receipt.proposalId}" revision="3" tool="questions_write" decision="approved" outcome="succeeded" />`;
    mocks.prepareNativeTurnTailDelivery.mockResolvedValue({
      block: receiptBlock,
      operationProposalReceiptBlock: receiptBlock,
      proposalReceipts: [receipt],
    } as never);
    mocks.executeAIConnectionTextStream.mockImplementation(async function* () {
      yield { type: "text-delta", delta: "partial" };
      throw new AIBusinessError("TOOL_BRIDGE_UNAVAILABLE", "runtime disconnected");
    });

    await consumeResponse(await unifiedChatResponse(orchestrationInput(row, request)));

    const persisted = parseConversationContext(
      (await db.chatConversation.findUniqueOrThrow({ where: { id: row.id } })).context,
    );
    expect(persisted.operationProposalReceipts?.delivered[receipt.proposalId]).toBeUndefined();
  });

  it("does not select or mark receipts on an assistant-tailed approval continuation", async () => {
    const { row, request } = await createConversation();
    const receipt = receiptFixture(`proposal-${randomUUID()}`);
    const receiptBlock = `<operation-proposal-receipt proposalId="${receipt.proposalId}" revision="3" tool="questions_write" decision="approved" outcome="succeeded" />`;
    mocks.prepareNativeTurnTailDelivery.mockResolvedValue({
      block: receiptBlock,
      operationProposalReceiptBlock: receiptBlock,
      proposalReceipts: [receipt],
    } as never);
    const assistantContinuation = {
      id: "assistant-approval-continuation",
      role: "assistant",
      parts: [{
        type: "tool-task_write",
        toolCallId: "approval-tool-1",
        state: "approval-responded",
        input: { action: "create", title: "Prepare" },
        approval: { id: "approval-1", approved: true },
      }],
    } as UIMessage;
    const approvalRequest: ConversationRequest = {
      ...request,
      operation: "approval",
      messages: [userMessage, assistantContinuation],
      responseMessageId: assistantContinuation.id,
      responseMessageIds: [assistantContinuation.id],
      approvalToolCallIds: ["approval-tool-1"],
    };
    mocks.executeAIConnectionTextStream.mockImplementation(async function* () {
      yield { type: "text-delta", delta: "continued" };
      yield { type: "completed", text: "continued" };
    });

    await consumeResponse(await unifiedChatResponse({
      ...orchestrationInput(row, approvalRequest),
      operation: "approval",
    }));

    expect(mocks.executeAIConnectionTextStream).toHaveBeenCalledTimes(1);
    expect(mocks.prepareNativeTurnTailDelivery).not.toHaveBeenCalled();
    const persisted = parseConversationContext(
      (await db.chatConversation.findUniqueOrThrow({ where: { id: row.id } })).context,
    );
    expect(persisted.operationProposalReceipts?.delivered[receipt.proposalId]).toBeUndefined();
  });
});
