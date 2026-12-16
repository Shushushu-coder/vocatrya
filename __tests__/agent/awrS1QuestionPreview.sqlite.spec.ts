// @vitest-environment node
// AWR-S1.1: the shared question-write preview. Both write entry points
// (API streaming needsApproval and the Codex-native MCP bridge freeze) must
// consult this one logic, so approval cards and frozen proposals carry
// question-stem positioning plus complete old→new field evidence.
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { previewQuestionsWrite } from "@/lib/agent/writeDiffPreview.server";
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
  userId = await seedAccount(db, `awr-s1p-${randomUUID()}@example.com`);
});

describe("AWR-S1.1 previewQuestionsWrite — update", () => {
  it("diffs only actually changed fields and strips no-op input keys", async () => {
    const row = await db.question.create({
      data: {
        createdBy: userId,
        question: "谈谈你的项目经历",
        answer: renderQuestionAnswerMarkdown("hello **world**"),
        isActive: true,
      },
    });
    const preview = await previewQuestionsWrite({
      userId,
      rawInput: {
        action: "update",
        questionId: row.id,
        question: "谈谈你的项目经历",
        answer: "hello __world__",
        tags: ["新标签"],
      },
      db,
    });
    expect(preview.noChanges).toBe(false);
    // semantically identical question/answer are stripped; only tags remain
    expect(preview.input.question).toBeUndefined();
    expect(preview.input.answer).toBeUndefined();
    expect(preview.input.tags).toEqual(["新标签"]);
    expect(preview.fieldDiffs.map((d) => d.field)).toEqual(["tags"]);
    const tagDiff = preview.fieldDiffs[0];
    expect(tagDiff?.before).toEqual([]);
    expect((tagDiff?.after as string[])).toEqual(["新标签"]);
  });

  it("reports noChanges for a fully identical update", async () => {
    const row = await db.question.create({
      data: {
        createdBy: userId,
        question: "自我介绍",
        answer: renderQuestionAnswerMarkdown("answer"),
        isActive: true,
      },
    });
    const preview = await previewQuestionsWrite({
      userId,
      rawInput: { action: "update", questionId: row.id, answer: "answer" },
      db,
    });
    expect(preview.noChanges).toBe(true);
    expect(preview.fieldDiffs).toEqual([]);
    expect(preview.input.answer).toBeUndefined();
  });

  it("marks explicit empty-string answer clearing with cleared: true", async () => {
    const row = await db.question.create({
      data: {
        createdBy: userId,
        question: "自我介绍",
        answer: renderQuestionAnswerMarkdown("answer"),
        isActive: true,
      },
    });
    const preview = await previewQuestionsWrite({
      userId,
      rawInput: { action: "update", questionId: row.id, answer: "" },
      db,
    });
    expect(preview.noChanges).toBe(false);
    const answerDiff = preview.fieldDiffs.find((d) => d.field === "answer");
    expect(answerDiff).toMatchObject({ cleared: true, after: null });
    expect(typeof answerDiff?.before).toBe("string");
  });

  it("captures original-value versions for waiting-period verification", async () => {
    const tag = await db.tag.create({
      data: { label: "行为面", value: "行为面", createdBy: userId },
    });
    const row = await db.question.create({
      data: {
        createdBy: userId,
        question: "自我介绍",
        answer: renderQuestionAnswerMarkdown("answer v1"),
        isActive: true,
        tags: { connect: { id: tag.id } },
      },
    });
    const preview = await previewQuestionsWrite({
      userId,
      rawInput: { action: "update", questionId: row.id, answer: "answer v2" },
      db,
    });
    expect(preview.originalVersions).toBeTruthy();
    expect(preview.originalVersions?.answer).toMatchObject({
      hash: expect.any(String),
      length: expect.any(Number),
    });
    expect(preview.originalVersions?.question).toMatchObject({ hash: expect.any(String) });
    expect(preview.originalVersions?.tags).toMatchObject({ hash: expect.any(String) });
  });

  it("stamps empty fields as null versions rather than absent keys", async () => {
    const row = await db.question.create({
      data: {
        createdBy: userId,
        question: "自我介绍",
        answer: null,
        isActive: true,
      },
    });
    const preview = await previewQuestionsWrite({
      userId,
      rawInput: { action: "update", questionId: row.id, answer: "answer v2" },
      db,
    });
    // "Was empty at freeze" is evidence the executor verifies against: a
    // waiting-period user edit that ADDS content must still conflict.
    expect(preview.originalVersions?.answer).toBeNull();
    expect(preview.originalVersions?.tags).toBeNull();
    expect(preview.originalVersions?.question).not.toBeNull();
  });

  it("positions the target by question stem and folder, not the bare UUID", async () => {
    const folder = await db.questionFolder.create({
      data: { userId, name: "行为面试", nameKey: "行为面试" },
    });
    const row = await db.question.create({
      data: {
        createdBy: userId,
        question: "谈谈你的项目经历",
        answer: null,
        isActive: true,
        folderId: folder.id,
      },
    });
    const preview = await previewQuestionsWrite({
      userId,
      rawInput: { action: "update", questionId: row.id, answer: "new" },
      db,
    });
    expect(preview.target).toMatchObject({
      questionId: row.id,
      question: "谈谈你的项目经历",
      folder: "行为面试",
    });
  });

  it("returns a blank preview for rows outside ownership or soft-deleted", async () => {
    const row = await db.question.create({
      data: { createdBy: userId, question: "q", isActive: true, deletedAt: new Date() },
    });
    const preview = await previewQuestionsWrite({
      userId,
      rawInput: { action: "update", questionId: row.id, answer: "new" },
      db,
    });
    expect(preview.fieldDiffs).toEqual([]);
    expect(preview.originalVersions ?? null).toBeNull();
    expect(preview.inputError).toMatch(/not found|no longer active/i);
  });
});

describe("AWR-S1.1 previewQuestionsWrite — create", () => {
  it("flags items whose normalized question text already exists", async () => {
    await db.question.create({
      data: { createdBy: userId, question: "你的缺点是什么", isActive: true },
    });
    const preview = await previewQuestionsWrite({
      userId,
      rawInput: {
        action: "create",
        items: [
          { question: "你的缺点是什么", answer: "dup" },
          { question: "全新的问题", answer: "brand new" },
        ],
      },
      db,
    });
    expect(preview.createItems).toEqual([
      expect.objectContaining({ index: 0, question: "你的缺点是什么", duplicate: true }),
      expect.objectContaining({ index: 1, question: "全新的问题", duplicate: false }),
    ]);
  });
});
