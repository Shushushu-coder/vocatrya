// @vitest-environment node
import fs from "node:fs";
import { PrismaClient } from "@prisma/client";
import type { UIMessage } from "ai";
import { admitConversationRequest, admittedApprovalToolCallIds } from "@/lib/agent/conversationRequest";
import { AgentChatRequestSchema } from "@/models/agent.schema";
import { makeTestDbUrl, pushSchema, resetDisposableDb, seedAccount } from "../helpers/backupTestDb";

const ctx = makeTestDbUrl();
pushSchema(ctx.url);
const prisma = new PrismaClient({ datasources: { db: { url: ctx.url } } });
let userId: string;

const userMessage: UIMessage = {
  id: "u1",
  role: "user",
  parts: [{ type: "text", text: "prepare the interview" }],
};

function pendingAssistant(): UIMessage {
  return {
    id: "a1",
    role: "assistant",
    parts: [
      { type: "tool-task_write", toolCallId: "call-task", input: { action: "create", title: "Original task" }, state: "approval-requested", approval: { id: "ap-task" } },
      { type: "tool-job_note_write", toolCallId: "call-note", input: { action: "add", jobId: "job-1", content: "note" }, state: "approval-requested", approval: { id: "ap-note" } },
      { type: "tool-reminder_write", toolCallId: "call-reminder", input: { action: "create", title: "Call", remindAt: "2030-01-01T09:00:00+08:00" }, state: "approval-requested", approval: { id: "ap-reminder" } },
    ] as never,
  };
}

beforeAll(async () => {
  userId = await seedAccount(prisma, "mhnl-s3-batch@example.com");
});
beforeEach(async () => {
  await resetDisposableDb(prisma);
  userId = await seedAccount(prisma, `mhnl-s3-${Date.now()}-${Math.random()}@example.com`);
});
afterAll(async () => {
  await prisma.$disconnect();
  if (ctx.dir.includes("jobsync-backup-")) fs.rmSync(ctx.dir, { recursive: true, force: true });
});

describe("MHNL-S3 batch approval admission", () => {
  it("atomically admits mixed approve/edit/reject decisions into one resume request", async () => {
    const row = await prisma.chatConversation.create({ data: { userId, messages: JSON.stringify([userMessage, pendingAssistant()]) } });
    const request = await admitConversationRequest({
      userId,
      conversationId: row.id,
      requestId: "batch-request",
      expectedRevision: row.revision,
      operation: "approval",
      decisions: [
        { approvalId: "ap-task", decision: true, editedInput: { action: "create", title: "Edited task" } },
        { approvalId: "ap-note", decision: false, reason: "wrong company" },
        { approvalId: "ap-reminder", decision: true },
      ],
    }, prisma);

    expect(admittedApprovalToolCallIds(request)).toEqual(["call-task", "call-note", "call-reminder"]);
    const stored = await prisma.chatConversation.findUniqueOrThrow({ where: { id: row.id } });
    expect(stored.revision).toBe(row.revision + 1);
    expect(stored.activeRequestId).toBe("batch-request");
    const messages = JSON.parse(stored.messages) as UIMessage[];
    expect(messages[0]).toEqual(userMessage);
    const parts = messages.flatMap((message) => message.parts).filter((part) => part.type.startsWith("tool-")) as any[];
    expect(parts.map((part) => part.state)).toEqual(["approval-responded", "approval-responded", "approval-responded"]);
    expect(parts[0].input).toEqual({ action: "create", title: "Edited task" });
    expect(parts[0].approval).toMatchObject({ id: "ap-task", approved: true });
    expect(parts[1].approval).toMatchObject({ id: "ap-note", approved: false, reason: "wrong company" });
    expect(parts[2].approval).toMatchObject({ id: "ap-reminder", approved: true });
  });

  it("rejects duplicate batch decisions without mutating the durable transcript", async () => {
    const row = await prisma.chatConversation.create({ data: { userId, messages: JSON.stringify([userMessage, pendingAssistant()]) } });
    const before = (await prisma.chatConversation.findUniqueOrThrow({ where: { id: row.id } })).messages;
    await expect(admitConversationRequest({
      userId,
      conversationId: row.id,
      requestId: "duplicate-request",
      expectedRevision: row.revision,
      operation: "approval",
      decisions: [
        { approvalId: "ap-task", decision: true },
        { approvalId: "ap-task", decision: false },
      ],
    }, prisma)).rejects.toMatchObject({ code: "CONVERSATION_TURN_CONFLICT" });
    const after = await prisma.chatConversation.findUniqueOrThrow({ where: { id: row.id } });
    expect(after.messages).toBe(before);
    expect(after.activeRequestId).toBeNull();
  });

  it("keeps the single-approval wire shape backward compatible and validates batch shape", () => {
    const base = { conversationId: "c1", expectedRevision: 0, requestId: "r1" };
    expect(AgentChatRequestSchema.safeParse({ ...base, operation: "approval", approvalId: "ap1", decision: true }).success).toBe(true);
    expect(AgentChatRequestSchema.safeParse({
      ...base,
      operation: "approval",
      decisions: [
        { approvalId: "ap1", decision: true },
        { approvalId: "ap2", decision: false, reason: "no" },
      ],
    }).success).toBe(true);
    expect(AgentChatRequestSchema.safeParse({
      ...base,
      operation: "approval",
      approvalId: "ap1",
      decision: true,
      decisions: [{ approvalId: "ap2", decision: false }],
    }).success).toBe(false);
    expect(AgentChatRequestSchema.safeParse({ ...base, operation: "approval" }).success).toBe(false);
  });
});
