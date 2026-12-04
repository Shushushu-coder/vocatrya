// @vitest-environment node
import fs from "node:fs";
import { PrismaClient } from "@prisma/client";
import type { UIMessage } from "ai";

const ctx = await vi.hoisted(async () => {
  const helpers = await import("./helpers/backupTestDb");
  const { url, dir } = helpers.makeTestDbUrl();
  helpers.pushSchema(url);
  return { url, dir };
});
const seam = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/lib/db", async () => {
  const { PrismaClient } = await import("@prisma/client");
  return { default: new PrismaClient({ datasources: { db: { url: ctx.url } } }) };
});
vi.mock("@/actions/shared", () => ({ requireUser: async () => ({ id: seam.userId }) }));

import { undoOptimisticAgentWriteAction } from "@/actions/operationProposal.actions";
import { buildAgentTools } from "@/lib/agent/tools";
import { optimisticUndoMetaOf } from "@/lib/agent/optimisticUndo";
import { resetDisposableDb, seedAccount } from "./helpers/backupTestDb";

const prisma = new PrismaClient({ datasources: { db: { url: ctx.url } } });
let userId: string;

beforeEach(async () => {
  await resetDisposableDb(prisma);
  userId = await seedAccount(prisma, `mhnl-s3-undo-${Date.now()}-${Math.random()}@example.com`);
  seam.userId = userId;
});
afterAll(async () => {
  await prisma.$disconnect();
  try { if (ctx.dir.includes("jobsync-backup-")) fs.rmSync(ctx.dir, { recursive: true, force: true }); } catch {}
});

const writer = { write: () => undefined, merge: () => undefined, onError: () => undefined } as never;
const toolsFor = (permissionMode: "ask" | "rules" | "full") => buildAgentTools({
  userId,
  permissionMode,
  model: { id: "test-model" } as never,
  provider: "test",
  modelName: "test-model",
  writer,
  agentRole: "pilot",
  notionTools: ["notion_create_page", "notion_append_content", "notion_update_record", "notion_update_content", "notion_delete_pages"],
  feishuTools: ["feishu_create_doc", "feishu_append_content", "feishu_update_content"],
});
const needs = async (tools: ReturnType<typeof toolsFor>, name: string, input: Record<string, unknown>) => {
  const gate = (tools as any)[name]?.needsApproval;
  return typeof gate === "function" ? await gate(input, { toolCallId: "tc", messages: [] }) : gate === true;
};

describe("MHNL-S3 permission matrix", () => {
  it("runs only the precise low-risk whitelist optimistically in rules mode", async () => {
    const tools = toolsFor("rules");
    expect(await needs(tools, "task_write", { action: "create", title: "x" })).toBe(false);
    expect(await needs(tools, "task_write", { action: "complete", taskId: "t1" })).toBe(false);
    expect(await needs(tools, "task_write", { action: "update", taskId: "t1", title: "x" })).toBe(true);
    expect(await needs(tools, "job_note_write", { action: "add", content: "x" })).toBe(false);
    expect(await needs(tools, "job_note_write", { action: "update", content: "x" })).toBe(true);
    expect(await needs(tools, "reminder_write", { action: "create", title: "x" })).toBe(false);
    expect(await needs(tools, "reminder_write", { action: "cancel", reminderId: "r1" })).toBe(true);
    expect(await needs(tools, "questions_write", { action: "create", items: [{ question: "Why this role?" }] })).toBe(false);
    expect(await needs(tools, "questions_write", { action: "update", questionId: "q1", question: "changed" })).toBe(true);
  });

  it("keeps low-risk writes gated in ask/full and red-line writes gated in every mode", async () => {
    for (const mode of ["ask", "full"] as const) {
      const tools = toolsFor(mode);
      expect(await needs(tools, "task_write", { action: "create", title: "x" })).toBe(true);
      expect(await needs(tools, "job_note_write", { action: "add", content: "x" })).toBe(true);
      expect(await needs(tools, "reminder_write", { action: "create", title: "x" })).toBe(true);
      expect(await needs(tools, "questions_write", { action: "create", items: [{ question: "Why this role?" }] })).toBe(true);
    }
    for (const mode of ["ask", "rules", "full"] as const) {
      const tools = toolsFor(mode);
      const inputs: Record<string, Record<string, unknown>> = {
        update_job: { jobId: "job-1", jobTitle: "Updated" },
        update_application_status: { jobId: "job-1", status: "applied" },
        interview_write: { action: "upsert_round", jobId: "job-1", label: "Round 1" },
      };
      for (const name of [
        "update_job", "update_application_status", "interview_write", "resume_variant_write",
        "update_application_profile", "automation_write", "notion_create_page", "notion_append_content",
        "notion_update_record", "notion_update_content", "notion_delete_pages",
        "feishu_create_doc", "feishu_append_content", "feishu_update_content",
      ]) {
        expect(await needs(tools, name, inputs[name] ?? {}), `${mode}:${name}`).toBe(true);
      }
    }
  });
});

describe("MHNL-S3 optimistic undo", () => {
  it("builds auditable undo metadata only for successful reversible outputs", () => {
    expect(optimisticUndoMetaOf("task_write", { action: "create" }, { status: "ok", saved: true, taskId: "task-1", title: "Prepare" }))
      .toMatchObject({ toolName: "task_write", entityKind: "task", entityId: "task-1", status: "available" });
    expect(optimisticUndoMetaOf("job_note_write", {}, { status: "ok", saved: true, noteId: "note-1", jobTitle: "Eng", canonical: true }))
      .toMatchObject({ toolName: "job_note_write", action: "add", entityKind: "job_note", entityId: "note-1", canonical: true, status: "available" });
    expect(optimisticUndoMetaOf("task_write", { action: "update" }, { status: "ok", saved: true, taskId: "task-1" })).toBeNull();
    expect(optimisticUndoMetaOf("reminder_write", { action: "create" }, { status: "failed", saved: false })).toBeNull();
  });

  it("rolls back a created task idempotently and marks the durable receipt single-use", async () => {
    const task = await prisma.task.create({ data: { userId, title: "Optimistic task", status: "in-progress" } });
    const undo = { version: 1, toolName: "task_write", action: "create", status: "available", entityKind: "task", entityId: task.id };
    const messages: UIMessage[] = [{
      id: "a-write",
      role: "assistant",
      parts: [{
        type: "tool-task_write",
        toolCallId: "optimistic-call",
        input: { action: "create", title: "Optimistic task" },
        state: "output-available",
        output: { status: "ok", saved: true, taskId: task.id, undo },
      } as never],
    }];
    const row = await prisma.chatConversation.create({ data: { userId, messages: JSON.stringify(messages) } });

    const first = await undoOptimisticAgentWriteAction({ conversationId: row.id, toolCallId: "optimistic-call" });
    expect(first).toMatchObject({ success: true, data: { status: "ok", revision: 1 } });
    expect(await prisma.task.findUnique({ where: { id: task.id } })).toBeNull();
    const stored = await prisma.chatConversation.findUniqueOrThrow({ where: { id: row.id } });
    expect(stored.messages).toContain('"status":"undone"');

    const second = await undoOptimisticAgentWriteAction({ conversationId: row.id, toolCallId: "optimistic-call" });
    expect(second).toMatchObject({ success: true, data: { status: "already_undone", revision: 1 } });
  });

  it("refuses to clobber a task whose state changed after a status toggle", async () => {
    const task = await prisma.task.create({ data: { userId, title: "Toggle task", status: "paused", percentComplete: 30 } });
    const undo = {
      version: 1,
      toolName: "task_write",
      action: "complete",
      status: "available",
      entityKind: "task",
      entityId: task.id,
      previousStatus: "in-progress",
      previousPercentComplete: 20,
    };
    const row = await prisma.chatConversation.create({ data: { userId, messages: JSON.stringify([{ id: "a", role: "assistant", parts: [{ type: "tool-task_write", toolCallId: "toggle-call", input: {}, state: "output-available", output: { status: "ok", saved: true, undo } }] }]) } });
    const result = await undoOptimisticAgentWriteAction({ conversationId: row.id, toolCallId: "toggle-call" });
    expect(result).toMatchObject({ success: true, data: { status: "conflict" } });
    expect((await prisma.task.findUniqueOrThrow({ where: { id: task.id } })).status).toBe("paused");
  });
});
