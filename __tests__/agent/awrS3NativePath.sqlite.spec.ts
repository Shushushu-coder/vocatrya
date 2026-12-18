// @vitest-environment node
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { seedAccount } from "../helpers/backupTestDb";
import { executeNativeTurn } from "@/lib/agent/nativeSession.server";
import { agentErrorCopy, categorizeAgentErrorCode } from "@/lib/agent/chatErrorUx";
import { parseConversationContext } from "@/lib/agent/conversationContext";
import type { ConversationRequest } from "@/lib/agent/conversationRequest";
import db from "@/lib/db";

const ctx = await vi.hoisted(async () => {
  const h = await import("../helpers/backupTestDb");
  const d = h.makeTestDbUrl();
  h.pushSchema(d.url);
  return { ...d, runtimeVersion: "0.169.0" };
});
vi.mock("@/lib/db", async () => {
  const { PrismaClient } = await import("@prisma/client");
  return { default: new PrismaClient({ datasources: { db: { url: ctx.url } } }) };
});
vi.mock("@/lib/ai/streaming-execution", () => ({
  fetchAccountRuntimeState: vi.fn(async () => ({
    runtimeReady: true,
    runtimeVersion: ctx.runtimeVersion,
    nativeSession: {
      ready: true,
      version: "0.169.0",
      models: ["gpt-6.1-sol"],
      configHash: "config",
    },
  })),
}));
vi.mock("@/lib/scheduler", () => ({ syncSchedulerState: vi.fn() }));

let userId: string;
let connectionId: string;
beforeAll(async () => {
  userId = await seedAccount(db, "awr-s3-native@vocatrya.test");
  connectionId = (await db.aIConnection.create({
    data: {
      userId,
      provider: "OPENAI",
      backendKind: "CODEX_RUNTIME",
      displayName: "fixture",
      runtimeProfileRef: "rp_fixture",
    },
  })).id;
});
afterAll(async () => {
  await db.$disconnect();
  try { fs.rmSync(ctx.dir, { recursive: true, force: true }); } catch { /* Windows temp cleanup flake */ }
});
beforeEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete process.env.VOCATRYA_DESKTOP_EXEC_URL;
  delete process.env.VOCATRYA_DESKTOP_INTERNAL_TOKEN;
});

async function createConversationWithReceipt(suffix: string) {
  const row = await db.chatConversation.create({
    data: {
      userId,
      messages: "[]",
      context: '{"version":1,"items":[],"permissionMode":"ask"}',
      resolvedConnectionId: connectionId,
      resolvedModel: "gpt-6.1-sol",
      executionPath: "NATIVE_CODEX_V1",
      activeRequestId: randomUUID(),
      activeRequestExpiresAt: new Date(Date.now() + 60_000),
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
      revision: 3,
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
  const request: ConversationRequest = {
    userId,
    conversationId: row.id,
    requestId: row.activeRequestId!,
    revision: row.revision,
    messages: [],
    responseMessageId: "answer",
    released: false,
    wrote: false,
  };
  return { row, proposal, request };
}

function mockNativeFetch(lines: Array<Record<string, unknown>>) {
  const fetchMock = vi.fn(async (_url: unknown, _init?: unknown) => new Response(`${lines.map((line) => JSON.stringify(line)).join("\n")}\n`));
  vi.stubGlobal("fetch", fetchMock);
  process.env.VOCATRYA_DESKTOP_EXEC_URL = "http://127.0.0.1:43111";
  process.env.VOCATRYA_DESKTOP_INTERNAL_TOKEN = "internal-token";
  return fetchMock;
}

describe("AWR-S3 native persistent-path receipt delivery", () => {
  it("distinguishes instruction overflow from connection failures", async () => {
    const { request } = await createConversationWithReceipt("overflow");
    mockNativeFetch([]).mockResolvedValueOnce(Response.json(
      { ok: false, code: "NATIVE_INSTRUCTIONS_TOO_LONG" }, { status: 413 },
    ));
    const turn = executeNativeTurn({
      request, connectionId, model: "gpt-6.1-sol", prompt: "hello",
      instructions: "x".repeat(32_769), signal: new AbortController().signal,
      origin: "http://127.0.0.1:3000", allowedBusinessTools: ["list_jobs"],
    });
    await expect(turn.next()).rejects.toMatchObject({ code: "NATIVE_INSTRUCTIONS_TOO_LONG" });
    expect(agentErrorCopy(categorizeAgentErrorCode("NATIVE_INSTRUCTIONS_TOO_LONG")))
      .toMatchObject({ bodyKey: "nativeSession.instructionsTooLong", action: null });
  });

  it("appends the receipt only to the submitted prompt tail and marks codex delivery after completion", async () => {
    const { row, proposal, request } = await createConversationWithReceipt("success");
    const fetchMock = mockNativeFetch([
      {
        type: "native-session",
        threadId: `thread-${randomUUID()}`,
        resumed: false,
        runtimeVersion: "0.169.0",
        runtimeProfileRef: "rp_fixture",
        configHash: "config",
      },
      { type: "text-delta", delta: "已核对回执。" },
      { type: "completed", text: "已核对回执。" },
    ]);

    const events: Array<{ type: string }> = [];
    for await (const event of executeNativeTurn({
      request,
      connectionId,
      model: "gpt-6.1-sol",
      prompt: "BASE PROMPT",
      instructions: "INSTRUCTIONS",
      signal: new AbortController().signal,
      origin: "http://127.0.0.1:3000",
      allowedBusinessTools: ["list_jobs"],
    })) {
      events.push(event);
    }

    expect(events.some((event) => event.type === "completed")).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = JSON.parse(String((fetchMock.mock.calls[0]?.[1] as RequestInit).body)) as { prompt: string };
    expect(body.prompt.startsWith("BASE PROMPT\n\n<operation-proposal-receipt ")).toBe(true);
    expect(body.prompt).toContain(`proposalId="${proposal.id}"`);
    expect(body.prompt).toContain('revision="3"');
    expect(body.prompt).toContain('changedFields="answer"');
    expect(body.prompt.indexOf("BASE PROMPT")).toBe(0);

    const persisted = parseConversationContext(
      (await db.chatConversation.findUniqueOrThrow({ where: { id: row.id } })).context,
    );
    expect(persisted.operationProposalReceipts?.delivered[proposal.id]).toMatchObject({
      revision: 3,
      paths: ["codex"],
    });
  });

  it("leaves the batch unmarked when the native stream ends before completion", async () => {
    const { row, proposal, request } = await createConversationWithReceipt("lost");
    mockNativeFetch([
      {
        type: "native-session",
        threadId: `thread-${randomUUID()}`,
        resumed: false,
        runtimeVersion: "0.169.0",
        runtimeProfileRef: "rp_fixture",
        configHash: "config",
      },
      { type: "text-delta", delta: "partial" },
    ]);

    await expect((async () => {
      for await (const event of executeNativeTurn({
        request,
        connectionId,
        model: "gpt-6.1-sol",
        prompt: "BASE PROMPT",
        instructions: "INSTRUCTIONS",
        signal: new AbortController().signal,
        origin: "http://127.0.0.1:3000",
        allowedBusinessTools: ["list_jobs"],
      })) void event;
    })()).rejects.toMatchObject({ code: "NATIVE_CONTEXT_LOST" });

    const persisted = parseConversationContext(
      (await db.chatConversation.findUniqueOrThrow({ where: { id: row.id } })).context,
    );
    expect(persisted.operationProposalReceipts?.delivered[proposal.id]).toBeUndefined();
  });

  it("does not inject or mark a receipt when the caller disables tail injection for an approval continuation", async () => {
    const { row, proposal, request } = await createConversationWithReceipt("continuation");
    const fetchMock = mockNativeFetch([
      {
        type: "native-session",
        threadId: `thread-${randomUUID()}`,
        resumed: true,
        runtimeVersion: "0.169.0",
        runtimeProfileRef: "rp_fixture",
        configHash: "config",
      },
      { type: "completed", text: "approval continuation completed" },
    ]);

    for await (const event of executeNativeTurn({
      request,
      connectionId,
      model: "gpt-6.1-sol",
      prompt: "BASE PROMPT",
      instructions: "INSTRUCTIONS",
      signal: new AbortController().signal,
      origin: "http://127.0.0.1:3000",
      allowedBusinessTools: ["list_jobs"],
      tailCanBeInjected: false,
    })) void event;

    const body = JSON.parse(String((fetchMock.mock.calls[0]?.[1] as RequestInit).body)) as { prompt: string };
    expect(body.prompt).toBe("BASE PROMPT");
    const persisted = parseConversationContext(
      (await db.chatConversation.findUniqueOrThrow({ where: { id: row.id } })).context,
    );
    expect(persisted.operationProposalReceipts?.delivered[proposal.id]).toBeUndefined();
  });

});
