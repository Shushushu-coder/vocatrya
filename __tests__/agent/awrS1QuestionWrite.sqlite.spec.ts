// @vitest-environment node
// AWR-S0/S1: question-bank write correctness against isolated SQLite.
//
// S0 reproduction evidence: before the fix, every correctness group below
// fails — no-op updates report a spurious save, waiting-period user edits are
// silently overwritten, non-empty answers that render empty are silently
// stored as NULL, and receipts carry no changed-field evidence. The control
// group passes already, proving the basic write pipeline itself is intact.
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { executeQuestionsWrite } from "@/lib/agent/questionWrite";
import { previewQuestionsWrite } from "@/lib/agent/writeDiffPreview.server";
import { observedEntityCapturesFromToolOutput } from "@/lib/agent/conversationContext";
import { renderQuestionAnswerMarkdown } from "@/lib/questions/createQuestionFromNames";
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
  userId = await seedAccount(db, `awr-s1-${randomUUID()}@example.com`);
});

async function seedQuestion(answerMarkdown = "original answer") {
  const answerHtml = renderQuestionAnswerMarkdown(answerMarkdown);
  return db.question.create({
    data: {
      createdBy: userId,
      question: "谈谈你的项目经历",
      answer: answerHtml,
      isActive: true,
    },
  });
}

async function seedTag(label: string) {
  const value = label.trim().replace(/\s+/g, " ").toLocaleLowerCase();
  return db.tag.create({
    data: { label, value, createdBy: userId },
  });
}

describe("AWR-S0 control: the basic write pipeline itself works", () => {
  it("persists a well-formed answer update as rendered HTML", async () => {
    const row = await seedQuestion();
    const result = await executeQuestionsWrite({
      userId,
      rawInput: {
        action: "update",
        questionId: row.id,
        answer: "brand **new** answer",
      },
      db,
    });
    expect(result.status).toBe("ok");
    expect(result.saved).toBe(true);
    const after = await db.question.findUniqueOrThrow({ where: { id: row.id } });
    expect(after.answer).toBe(renderQuestionAnswerMarkdown("brand **new** answer"));
  });
});

describe("AWR-S1.2 storage-semantics comparison and no-op honesty", () => {
  it("reports noChanges when question/answer/tags are semantically identical", async () => {
    const tag = await seedTag("行为面");
    const row = await seedQuestion("hello **world**");
    await db.question.update({ where: { id: row.id }, data: { tags: { connect: { id: tag.id } } } });
    const before = await db.question.findUniqueOrThrow({ where: { id: row.id } });

    const result = await executeQuestionsWrite({
      userId,
      rawInput: {
        action: "update",
        questionId: row.id,
        // whitespace/case variants of the same normalized question text
        question: "谈谈你的项目经历",
        // different markdown, same rendered HTML
        answer: "hello __world__",
        tags: ["行为面"],
      },
      db,
    });

    expect(result.status).toBe("ok");
    expect(result).toMatchObject({ noChanges: true, changedFields: [] });
    const after = await db.question.findUniqueOrThrow({ where: { id: row.id } });
    // A true no-op must not touch the row at all.
    expect(after.updatedAt.getTime()).toBe(before.updatedAt.getTime());
  });

  it("treats tag reordering as no change but tag substitution as a change", async () => {
    const alpha = await seedTag("alpha");
    const beta = await seedTag("beta");
    const row = await seedQuestion();
    await db.question.update({
      where: { id: row.id },
      data: { tags: { connect: [{ id: alpha.id }, { id: beta.id }] } },
    });

    const reordered = await executeQuestionsWrite({
      userId,
      rawInput: { action: "update", questionId: row.id, tags: ["beta", "alpha"] },
      db,
    });
    expect(reordered).toMatchObject({ status: "ok", noChanges: true });

    const substituted = await executeQuestionsWrite({
      userId,
      rawInput: { action: "update", questionId: row.id, tags: ["alpha"] },
      db,
    });
    expect(substituted).toMatchObject({ status: "ok", noChanges: false });
    expect((substituted as { changedFields?: string[] }).changedFields).toContain("tags");
  });

  it("clears the answer on explicit empty string and marks the diff as cleared", async () => {
    const row = await seedQuestion();
    const result = await executeQuestionsWrite({
      userId,
      rawInput: { action: "update", questionId: row.id, answer: "" },
      db,
    });
    expect(result.status).toBe("ok");
    const after = await db.question.findUniqueOrThrow({ where: { id: row.id } });
    expect(after.answer).toBeNull();
    const diffs = (result as { fieldDiffs?: { field: string; cleared?: boolean }[] }).fieldDiffs ?? [];
    const answerDiff = diffs.find((d) => d.field === "answer");
    expect(answerDiff).toMatchObject({ cleared: true, after: null });
  });

  it("rejects a whitespace-only replacement question instead of trimming it into an empty stem", async () => {
    const row = await seedQuestion();
    const result = await executeQuestionsWrite({
      userId,
      rawInput: { action: "update", questionId: row.id, question: "     " },
      db,
    });
    expect(result.status).toBe("failed");
    expect(result.saved).toBe(false);
    expect((result as { validationError?: string }).validationError).toMatch(/question|too small|at least/i);
    expect((await db.question.findUniqueOrThrow({ where: { id: row.id } })).question).toBe(row.question);
  });

  it("aborts when a non-empty answer renders to empty stored HTML instead of silently clearing", async () => {
    const row = await seedQuestion("real content that must survive");
    const result = await executeQuestionsWrite({
      userId,
      // Long enough to pass the schema minimum, but renders to bare <hr>
      // markup with no visible text: the stored answer would collapse to
      // NULL and look exactly like a silent wipe.
      rawInput: { action: "update", questionId: row.id, answer: "***\n\n***\n\n***" },
      db,
    });
    expect(result.status).toBe("failed");
    expect(result.saved).toBe(false);
    expect((result as { validationError?: string }).validationError).toMatch(/empty|renders/i);
    const after = await db.question.findUniqueOrThrow({ where: { id: row.id } });
    expect(after.answer).toBe(renderQuestionAnswerMarkdown("real content that must survive"));
  });
});

describe("AWR-S1.3 waiting-period overwrite protection", () => {
  it("blocks execution with a conflict when the user edited the answer after the proposal was frozen", async () => {
    const row = await seedQuestion("answer v1");
    // Freeze-time preview captures the original-value basis.
    const preview = await previewQuestionsWrite({
      userId,
      rawInput: { action: "update", questionId: row.id, answer: "answer v2 from model" },
      db,
    });
    expect(preview.originalVersions).toBeTruthy();

    // The user edits the answer in the page UI while the approval is pending.
    await db.question.update({
      where: { id: row.id },
      data: { answer: renderQuestionAnswerMarkdown("answer v3 from user") },
    });

    const result = await executeQuestionsWrite({
      userId,
      rawInput: { action: "update", questionId: row.id, answer: "answer v2 from model" },
      db,
      expectedOriginals: preview.originalVersions ?? null,
    });

    expect(result.status).toBe("failed");
    expect(result.saved).toBe(false);
    expect((result as { conflictFields?: string[] }).conflictFields).toContain("answer");
    const after = await db.question.findUniqueOrThrow({ where: { id: row.id } });
    // The user's waiting-period edit must survive — no silent overwrite.
    expect(after.answer).toBe(renderQuestionAnswerMarkdown("answer v3 from user"));
  });

  it("fails closed without overwriting when the durable original-value evidence is missing", async () => {
    const row = await seedQuestion("answer v1");
    const result = await executeQuestionsWrite({
      userId,
      rawInput: { action: "update", questionId: row.id, answer: "answer v2 from model" },
      db,
      expectedOriginals: null,
    });
    expect(result.status).toBe("failed");
    expect(result.saved).toBe(false);
    expect((result as { conflictFields?: string[] }).conflictFields).toContain("answer");
    expect((result as { evidenceMissingFields?: string[] }).evidenceMissingFields).toEqual(["answer"]);
    expect((result as { latestSnapshot?: Record<string, { value: unknown }> }).latestSnapshot?.answer?.value).toBe(
      renderQuestionAnswerMarkdown("answer v1"),
    );
    expect((result as { validationError?: string }).validationError).toMatch(/evidence.*missing|missing.*evidence/i);
    const after = await db.question.findUniqueOrThrow({ where: { id: row.id } });
    expect(after.answer).toBe(renderQuestionAnswerMarkdown("answer v1"));
  });

  it("proceeds when the row was not touched during the waiting period", async () => {
    const row = await seedQuestion("answer v1");
    const preview = await previewQuestionsWrite({
      userId,
      rawInput: { action: "update", questionId: row.id, answer: "answer v2 from model" },
      db,
    });
    const result = await executeQuestionsWrite({
      userId,
      rawInput: { action: "update", questionId: row.id, answer: "answer v2 from model" },
      db,
      expectedOriginals: preview.originalVersions ?? null,
    });
    expect(result.status).toBe("ok");
    const after = await db.question.findUniqueOrThrow({ where: { id: row.id } });
    expect(after.answer).toBe(renderQuestionAnswerMarkdown("answer v2 from model"));
  });

  it("does not flag a conflict when the waiting-period edit already matches the write target", async () => {
    const row = await seedQuestion("answer v1");
    const preview = await previewQuestionsWrite({
      userId,
      rawInput: { action: "update", questionId: row.id, answer: "answer v2 from model" },
      db,
    });
    // The user independently makes the same edit the model proposed.
    await db.question.update({
      where: { id: row.id },
      data: { answer: renderQuestionAnswerMarkdown("answer v2 from model") },
    });
    const result = await executeQuestionsWrite({
      userId,
      rawInput: { action: "update", questionId: row.id, answer: "answer v2 from model" },
      db,
      expectedOriginals: preview.originalVersions ?? null,
    });
    expect(result.status).toBe("ok");
    // The field is already at target: honest no-op, not a conflict.
    expect(result).toMatchObject({ noChanges: true });
  });

  it("distinguishes a target deleted during the wait from a value conflict", async () => {
    const row = await seedQuestion();
    const preview = await previewQuestionsWrite({
      userId,
      rawInput: { action: "update", questionId: row.id, answer: "answer v2 extended" },
      db,
    });
    await db.question.update({ where: { id: row.id }, data: { deletedAt: new Date() } });
    const result = await executeQuestionsWrite({
      userId,
      rawInput: { action: "update", questionId: row.id, answer: "answer v2 extended" },
      db,
      expectedOriginals: preview.originalVersions ?? null,
    });
    expect(result.status).toBe("failed");
    expect((result as { conflictFields?: string[] }).conflictFields ?? []).not.toContain("answer");
    expect((result as { detail?: string }).detail).toMatch(/not found|unavailable|deleted/i);
  });

  it("settles a conditional-write zero hit as a conflict instead of reporting success", async () => {
    const original = {
      id: "q-zero-hit",
      question: "Zero hit question",
      answer: "<p>original answer</p>",
      updatedAt: new Date("2026-01-01T00:00:00Z"),
      tags: [],
    };
    const drifted = {
      ...original,
      answer: "<p>concurrently changed answer</p>",
      updatedAt: new Date("2026-01-01T00:00:01Z"),
    };
    let reads = 0;
    const fakeTx = {
      question: {
        findFirst: vi.fn(async () => {
          reads += 1;
          return reads === 1 ? original : drifted;
        }),
        updateMany: vi.fn(async () => ({ count: 0 })),
        update: vi.fn(),
      },
    };
    const result = await executeQuestionsWrite({
      userId,
      rawInput: { action: "update", questionId: original.id, answer: "approved replacement answer" },
      db: fakeTx as never,
    });
    expect(result).toMatchObject({
      action: "update",
      status: "failed",
      saved: false,
      conflictFields: ["answer"],
    });
    expect((result as { validationError?: string }).validationError).toMatch(/changed while the write was being applied/i);
    expect(fakeTx.question.update).not.toHaveBeenCalled();
  });

  it("only conflicts on fields the write actually touches", async () => {
    const row = await seedQuestion("answer v1");
    const preview = await previewQuestionsWrite({
      userId,
      rawInput: { action: "update", questionId: row.id, answer: "answer v2 extended" },
      db,
    });
    // The user edits the question TEXT during the wait — but the write only
    // touches the answer, so it must not be blocked.
    await db.question.update({ where: { id: row.id }, data: { question: "用户改过的题干" } });
    const result = await executeQuestionsWrite({
      userId,
      rawInput: { action: "update", questionId: row.id, answer: "answer v2 extended" },
      db,
      expectedOriginals: preview.originalVersions ?? null,
    });
    expect(result.status).toBe("ok");
    const after = await db.question.findUniqueOrThrow({ where: { id: row.id } });
    expect(after.question).toBe("用户改过的题干");
    expect(after.answer).toBe(renderQuestionAnswerMarkdown("answer v2 extended"));
  });
});

describe("AWR-S1.4 honest business receipts", () => {
  it("returns question positioning, changed fields and field diffs for a real update", async () => {
    const row = await seedQuestion("old answer");
    const fixedOldVersion = new Date("2020-01-01T00:00:00.000Z");
    await db.question.update({ where: { id: row.id }, data: { updatedAt: fixedOldVersion } });
    const result = await executeQuestionsWrite({
      userId,
      rawInput: { action: "update", questionId: row.id, answer: "new answer" },
      db,
    });
    expect(result.status).toBe("ok");
    expect(result).toMatchObject({
      questionId: row.id,
      question: "谈谈你的项目经历",
      noChanges: false,
    });
    expect((result as { changedFields?: string[] }).changedFields).toEqual(["answer"]);
    const diffs = (result as { fieldDiffs?: { field: string; before: unknown; after: unknown }[] }).fieldDiffs ?? [];
    const answerDiff = diffs.find((d) => d.field === "answer");
    expect(answerDiff?.before).toBe(renderQuestionAnswerMarkdown("old answer"));
    expect(answerDiff?.after).toBe(renderQuestionAnswerMarkdown("new answer"));
    const after = await db.question.findUniqueOrThrow({ where: { id: row.id } });
    expect(after.updatedAt.getTime()).toBeGreaterThan(fixedOldVersion.getTime());
  });

  it("keeps a batch partial failure itemized without rolling back the valid created item", async () => {
    const result = await executeQuestionsWrite({
      userId,
      rawInput: {
        action: "create",
        items: [
          { question: "Valid partial-batch question", answer: "This answer is safely persisted." },
          { question: "Invalid empty-render question", answer: "***\n\n***\n\n***" },
        ],
      },
      db,
    });
    expect(result).toMatchObject({
      action: "create",
      status: "partial",
      saved: true,
      createdCount: 1,
      duplicateCount: 0,
      failedCount: 1,
    });
    if (result.action !== "create") throw new Error("expected create");
    expect(result.items.map((item) => item.status)).toEqual(["created", "failed"]);
    expect(result.items[1]?.detail).toMatch(/renders to empty/i);
    expect(await db.question.count({ where: { createdBy: userId, question: "Valid partial-batch question" } })).toBe(1);
    expect(await db.question.count({ where: { createdBy: userId, question: "Invalid empty-render question" } })).toBe(0);
  });

  it("feeds the session observation watermark through the existing diff-based capture", async () => {
    const row = await seedQuestion("old answer");
    const result = await executeQuestionsWrite({
      userId,
      rawInput: { action: "update", questionId: row.id, answer: "new answer" },
      db,
    });
    const input = { action: "update", questionId: row.id, answer: "new answer" };
    const captures = observedEntityCapturesFromToolOutput("questions_write", input, result);
    expect(captures).toEqual([
      expect.objectContaining({ entityKey: `question:${row.id}` }),
    ]);
    expect(captures[0]?.fields).toHaveProperty("answer");
  });
});
