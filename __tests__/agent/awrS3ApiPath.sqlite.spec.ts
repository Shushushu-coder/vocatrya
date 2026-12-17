// @vitest-environment node
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { simulateReadableStream, tool, type ToolSet, type UIMessage } from "ai";
import { z } from "zod";
import { seedAccount } from "../helpers/backupTestDb";
import { parseConversationContext } from "@/lib/agent/conversationContext";
import { runNativeStreamingTurn } from "@/lib/agent/nativeStreamingTurn";
import { buildAgentTools } from "@/lib/agent/tools";
import db from "@/lib/db";

const ctx = await vi.hoisted(async () => {
  const h = await import("../helpers/backupTestDb");
  const d = h.makeTestDbUrl();
  h.pushSchema(d.url);
  return d;
});
vi.mock("@/lib/db", async () => {
  const { PrismaClient } = await import("@prisma/client");
  return { default: new PrismaClient({ datasources: { db: { url: ctx.url } } }) };
});
vi.mock("@/lib/agent/tools", () => ({
  buildAgentTools: vi.fn(),
}));
vi.mock("@/lib/scheduler", () => ({ syncSchedulerState: vi.fn() }));

let userId: string;
beforeAll(async () => {
  userId = await seedAccount(db, "awr-s3-api@vocatrya.test");
});
afterAll(async () => {
  await db.$disconnect();
  try { fs.rmSync(ctx.dir, { recursive: true, force: true }); } catch { /* Windows temp cleanup flake */ }
});
beforeEach(() => {
  vi.clearAllMocks();
  (buildAgentTools as any).mockReturnValue({} satisfies Partial<ToolSet>);
});

const userMsg = (text: string): UIMessage => ({
  id: "u-api-receipt",
  role: "user",
  parts: [{ type: "text", text }],
}) as UIMessage;

function captureWriter() {
  const chunks: Array<{ type: string; [key: string]: unknown }> = [];
  return {
    chunks,
    writer: {
      write: (part: { type: string }) => {
        chunks.push(part as { type: string });
      },
      merge: () => {},
    } as never,
  };
}

const usage = {
  inputTokens: { total: 20, noCache: 10, cacheRead: 10, cacheWrite: 0 },
  outputTokens: { total: 10, text: 8, reasoning: 2 },
};

async function createConversationWithReceipt(suffix: string) {
  const row = await db.chatConversation.create({
    data: {
      userId,
      messages: "[]",
      context: '{"version":1,"items":[],"permissionMode":"ask"}',
      executionPath: "API_STREAM",
    },
  });
  const identity = randomUUID();
  const proposal = await db.agentOperationProposal.create({
    data: {
      userId,
      conversationId: row.id,
      messageId: `message-${identity}`,
      toolCallId: `tool-${identity}`,
      approvalId: `approval-${identity}`,
      turnKey: `turn-${identity}`,
      toolName: "questions_write",
      inputJson: JSON.stringify({ action: "update", questionId: `q-${suffix}`, answer: "committed answer" }),
      inputHash: `hash-${identity}`,
      status: "APPROVED",
      revision: 4,
      decidedAt: new Date(),
      expiresAt: new Date(Date.now() + 3_600_000),
      outcomeStatus: "SUCCEEDED",
      outcomeJson: JSON.stringify({
        action: "update",
        saved: true,
        changedFields: ["answer"],
        questionId: `q-${suffix}`,
      }),
    },
  });
  return { row, proposal };
}

function successfulLanguageModel(capture: { options?: unknown }) {
  return {
    specificationVersion: "v3" as const,
    provider: "deepseek",
    modelId: "deepseek-chat",
    supportedUrls: {},
    doGenerate: vi.fn(),
    doStream: vi.fn(async (options: unknown) => {
      capture.options = options;
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: "stream-start" as const, warnings: [] },
            { type: "text-start" as const, id: "t-1" },
            { type: "text-delta" as const, id: "t-1", delta: "回执已核对。" },
            { type: "text-end" as const, id: "t-1" },
            {
              type: "finish" as const,
              finishReason: { unified: "stop" as const, raw: "stop" },
              usage,
            },
          ],
        }),
      };
    }),
  };
}

function baseTurnInput(row: { id: string }, writer: never) {
  return {
    userId,
    conversationId: row.id,
    connectionId: "conn-1",
    provider: "DEEPSEEK",
    backendKind: "LOCAL_BYOK",
    modelName: "deepseek-chat",
    systemPrompt: "BASE SYSTEM",
    messages: [userMsg("请继续")],
    writer,
    signal: new AbortController().signal,
    conversationContext: { version: 1 as const, items: [], permissionMode: "ask" as const },
  };
}

describe("AWR-S3 API streaming-path receipt delivery", () => {
  it("injects the receipt into the actual model-call tail once and marks api delivery after a completed stream", async () => {
    const { row, proposal } = await createConversationWithReceipt("api-success");
    const capture: { options?: unknown } = {};
    const lm = successfulLanguageModel(capture);
    const { writer, chunks } = captureWriter();

    const result = await runNativeStreamingTurn({
      ...baseTurnInput(row, writer),
      deps: { languageModel: lm as never },
    });

    expect(result.paused).toBe(false);
    expect(lm.doStream).toHaveBeenCalledTimes(1);
    const wire = JSON.stringify(capture.options);
    expect(wire.match(/operation-proposal-receipt/g)).toHaveLength(1);
    expect(wire).toContain(proposal.id);
    expect(wire).toContain("请继续");
    expect(wire.indexOf("请继续")).toBeLessThan(wire.indexOf("operation-proposal-receipt"));
    expect(chunks.some((chunk) => chunk.type === "text-delta")).toBe(true);

    const persisted = parseConversationContext(
      (await db.chatConversation.findUniqueOrThrow({ where: { id: row.id } })).context,
    );
    expect(persisted.operationProposalReceipts?.delivered[proposal.id]).toMatchObject({
      revision: 4,
      paths: ["api"],
    });
  });

  it("does not mark api delivery when the model stream fails", async () => {
    const { row, proposal } = await createConversationWithReceipt("api-failure");
    const lm = {
      specificationVersion: "v3" as const,
      provider: "deepseek",
      modelId: "deepseek-chat",
      supportedUrls: {},
      doGenerate: vi.fn(),
      doStream: vi.fn(async () => {
        throw new Error("upstream disconnected");
      }),
    };
    const { writer } = captureWriter();

    await expect(runNativeStreamingTurn({
      ...baseTurnInput(row, writer),
      deps: { languageModel: lm as never },
    })).rejects.toThrow("upstream disconnected");

    const persisted = parseConversationContext(
      (await db.chatConversation.findUniqueOrThrow({ where: { id: row.id } })).context,
    );
    expect(persisted.operationProposalReceipts?.delivered[proposal.id]).toBeUndefined();
  });

  it("marks api delivery when the stream pauses only after a successful approval-request response", async () => {
    const { row, proposal } = await createConversationWithReceipt("api-approval");
    (buildAgentTools as any).mockReturnValue({
      task_write: tool({
        description: "write task",
        inputSchema: z.object({ action: z.string(), title: z.string().optional() }),
        needsApproval: async () => true,
        execute: async () => ({ status: "ok", saved: true }),
      }),
    } satisfies Partial<ToolSet>);
    const lm = {
      specificationVersion: "v3" as const,
      provider: "deepseek",
      modelId: "deepseek-chat",
      supportedUrls: {},
      doGenerate: vi.fn(),
      doStream: vi.fn(async () => ({
        stream: simulateReadableStream({
          chunks: [
            { type: "stream-start" as const, warnings: [] },
            { type: "tool-call" as const, toolCallId: "write-1", toolName: "task_write", input: '{"action":"create","title":"Prepare"}' },
            { type: "finish" as const, finishReason: { unified: "tool-calls" as const, raw: "tool_calls" }, usage },
          ],
        }),
      })),
    };
    const { writer, chunks } = captureWriter();

    const result = await runNativeStreamingTurn({
      ...baseTurnInput(row, writer),
      agentRole: "pilot",
      conversationContext: { version: 1, items: [], permissionMode: "ask", unlockedToolGroups: ["workspace_admin"] },
      deps: { languageModel: lm as never },
    });

    expect(result.paused).toBe(true);
    expect(chunks.some((chunk) => chunk.type === "tool-approval-request")).toBe(true);
    const persisted = parseConversationContext(
      (await db.chatConversation.findUniqueOrThrow({ where: { id: row.id } })).context,
    );
    expect(persisted.operationProposalReceipts?.delivered[proposal.id]).toMatchObject({
      revision: 4,
      paths: ["api"],
    });
  });

  it("does not inject or mark receipts on an assistant-tailed approval continuation", async () => {
    const { row, proposal } = await createConversationWithReceipt("api-continuation");
    const capture: { options?: unknown } = {};
    const lm = successfulLanguageModel(capture);
    const { writer } = captureWriter();
    const assistantContinuation = {
      id: "assistant-approval-continuation",
      role: "assistant",
      parts: [{ type: "text", text: "The write is waiting for its approval decision." }],
    } as UIMessage;

    await runNativeStreamingTurn({
      ...baseTurnInput(row, writer),
      messages: [userMsg("original request"), assistantContinuation],
      deps: { languageModel: lm as never },
    });

    expect(lm.doStream).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(capture.options)).not.toContain("operation-proposal-receipt");
    const persisted = parseConversationContext(
      (await db.chatConversation.findUniqueOrThrow({ where: { id: row.id } })).context,
    );
    expect(persisted.operationProposalReceipts?.delivered[proposal.id]).toBeUndefined();
  });
});
