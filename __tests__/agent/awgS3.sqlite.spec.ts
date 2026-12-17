// @vitest-environment node
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import {
  contextWithObservedCaptures,
  observedEntityCapturesFromToolOutput,
  parseConversationContext,
  serializeConversationContext,
} from "@/lib/agent/conversationContext";
import { listTasksForAgent } from "@/lib/agent/businessP1P2";
import { buildNativeModelMessages, prepareWorkspaceTruthDelta } from "@/lib/agent/nativeContextBuilder";
import { previewTaskWrite } from "@/lib/agent/writeDiffPreview.server";
import {
  makeTestDbUrl,
  pushSchema,
  resetDisposableDb,
  seedAccount,
} from "../helpers/backupTestDb";

const ctx = makeTestDbUrl();
let db = new PrismaClient({ datasources: { db: { url: ctx.url } } });
let userId: string;

beforeAll(() => pushSchema(ctx.url), 120_000);
afterAll(async () => {
  await db.$disconnect().catch(() => undefined);
  try { fs.rmSync(ctx.dir, { recursive: true, force: true }); } catch { /* Windows temp cleanup flake */ }
});
beforeEach(async () => {
  await resetDisposableDb(db);
  userId = await seedAccount(db, `awg-s3-${randomUUID()}@example.com`);
});

async function createConversation(context: unknown) {
  return db.chatConversation.create({
    data: {
      userId,
      executionPath: "API_STREAM",
      context: serializeConversationContext(context as never),
      messages: "[]",
    },
  });
}

describe("AWG-S3 isolated SQLite watermark, restart and truth-delta persistence", () => {
  it("reads a real task watermark, hard-blocks a stale overwrite after a direct UI DB edit, emits tail-only API/Codex deltas once, and survives reopen", async () => {
    const task = await db.task.create({
      data: { userId, title: "Original task title", status: "in-progress", priority: 5 },
    });
    const conversation = await createConversation({ version: 1, items: [] });

    // Production read-tool output -> production capture reducer -> real SQLite
    // conversation context. This is the session observation watermark.
    const readOutput = await listTasksForAgent(userId, { query: task.title }, db);
    const captures = observedEntityCapturesFromToolOutput("list_tasks", { query: task.title }, readOutput);
    expect(captures).toEqual([expect.objectContaining({ entityKey: `task:${task.id}` })]);
    const observedContext = contextWithObservedCaptures(
      parseConversationContext((await db.chatConversation.findUniqueOrThrow({ where: { id: conversation.id } })).context),
      captures,
      "OBSERVED",
    );
    await db.chatConversation.update({
      where: { id: conversation.id },
      data: { context: serializeConversationContext(observedContext) },
    });

    // The left-side UI writes SQLite directly, outside the agent conversation.
    await db.task.update({ where: { id: task.id }, data: { title: "User edited title" } });

    const beforeDeltaContext = parseConversationContext(
      (await db.chatConversation.findUniqueOrThrow({ where: { id: conversation.id } })).context,
    );
    const stalePreview = await previewTaskWrite({
      userId,
      rawInput: { action: "update", taskId: task.id, title: "Model stale overwrite" },
      db,
      observedEntityState: beforeDeltaContext.observedEntityState,
    });
    expect(stalePreview.casConflict).toMatchObject({
      entityKey: `task:${task.id}`,
      fields: ["title"],
    });
    expect(stalePreview.casConflict?.latestSnapshot.title).toMatchObject({
      value: "User edited title",
      authority: "OBSERVED",
    });
    expect(stalePreview.casConflict?.validationError).toContain("Stale write blocked");

    // API path: the delta is emitted once, persisted, and injected only as a
    // tail user block; prior history/system content is not rewritten.
    const apiDelta = await prepareWorkspaceTruthDelta({
      userId,
      conversationId: conversation.id,
      conversationContext: beforeDeltaContext,
      path: "api",
      db,
    });
    expect(apiDelta.block).toContain("<workspace-truth-delta");
    expect(apiDelta.block).toContain(`entity="task" taskId="${task.id}"`);
    expect(apiDelta.block).not.toContain(`jobId="${task.id}"`);
    expect(apiDelta.block).toContain("title=User edited title");
    expect(apiDelta.block).toContain('source="user_edit"');

    const built = await buildNativeModelMessages({
      systemPrompt: "BASE SYSTEM",
      messages: [{ id: "u1", role: "user", parts: [{ type: "text", text: "continue" }] }],
      conversationContext: apiDelta.context,
      workspaceTruthDeltaBlock: apiDelta.block,
    });
    const serializedMessages = JSON.stringify(built.modelMessages);
    expect(serializedMessages.match(/<workspace-truth-delta/g)).toHaveLength(1);
    expect(String((built.modelMessages.at(-1) as { content?: unknown })?.content)).toContain("<workspace-truth-delta");
    expect(JSON.stringify(built.modelMessages.slice(0, -1))).not.toContain("<workspace-truth-delta");

    const afterApiContext = parseConversationContext(
      (await db.chatConversation.findUniqueOrThrow({ where: { id: conversation.id } })).context,
    );
    expect(afterApiContext.observedEntityState?.observedFields[`task:${task.id}`]?.title).toMatchObject({
      value: "User edited title",
      authority: "USER_CONFIRMED",
    });
    const apiRepeat = await prepareWorkspaceTruthDelta({
      userId,
      conversationId: conversation.id,
      conversationContext: afterApiContext,
      path: "api",
      db,
    });
    expect(apiRepeat.block).toBeUndefined();

    // Codex native path uses its own independent one-shot consumption bit.
    const codexDelta = await prepareWorkspaceTruthDelta({
      userId,
      conversationId: conversation.id,
      conversationContext: afterApiContext,
      path: "codex",
      db,
    });
    expect(codexDelta.block).toContain("<workspace-truth-delta");
    expect(codexDelta.block).toContain("title=User edited title");

    // Simulate application restart: close the Prisma connection and reopen a
    // fresh client against the same isolated SQLite file. Watermark authority
    // and per-path consumption state survive exactly as persisted JSON.
    await db.$disconnect();
    db = new PrismaClient({ datasources: { db: { url: ctx.url } } });
    const reopened = parseConversationContext(
      (await db.chatConversation.findUniqueOrThrow({ where: { id: conversation.id } })).context,
    );
    expect(reopened.observedEntityState?.observedFields[`task:${task.id}`]?.title).toMatchObject({
      value: "User edited title",
      authority: "USER_CONFIRMED",
    });
    expect(reopened.observedEntityState?.truthDelta?.[`task:${task.id}`]).toMatchObject({
      entity: "task",
      entityId: task.id,
      source: "user_edit",
      notifiedPaths: expect.arrayContaining(["api", "codex"]),
    });

    for (const path of ["api", "codex"] as const) {
      const repeat = await prepareWorkspaceTruthDelta({
        userId,
        conversationId: conversation.id,
        conversationContext: reopened,
        path,
        db,
      });
      expect(repeat.block).toBeUndefined();
    }
  });
});
