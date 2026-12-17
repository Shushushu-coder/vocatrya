// @vitest-environment node
import fs from "node:fs";
import { seedAccount } from "../helpers/backupTestDb";
import { removeQuestionTag, saveQuestionTags } from "@/actions/questionTag.actions";
import { listQuestionsForUser, listTagsWithQuestionCountsForUser } from "@/lib/questions/questionListService";
import { UNTAGGED_QUESTIONS } from "@/models/question.model";

const ctx = await vi.hoisted(async () => {
  const { PrismaClient } = await import("@prisma/client");
  const { makeTestDbUrl, pushSchema } = await import("../helpers/backupTestDb");
  const { url, dir } = makeTestDbUrl();
  pushSchema(url);
  return { dir, userId: "", db: new PrismaClient({ datasources: { db: { url } } }) };
});
vi.mock("@/lib/db", () => ({ default: ctx.db }));
vi.mock("@/actions/shared", () => ({ requireUser: async () => ({ id: ctx.userId }) }));

const db = ctx.db;
beforeAll(async () => {
  ctx.userId = await seedAccount(db, "tags@example.com");
});
afterAll(async () => {
  await db.$disconnect();
  fs.rmSync(ctx.dir, { recursive: true, force: true, maxRetries: 3 });
});

function tag(label: string, createdBy = ctx.userId) {
  return db.tag.create({ data: { label, value: label, createdBy } });
}

function add(question: string, tags: { id: string }[], folderId?: string) {
  return db.question.create({
    data: { question, answer: "original", createdBy: ctx.userId, folderId,
      tags: { connect: tags.map(({ id }) => ({ id })) } },
  });
}

it("removes the last tag, preserving content, folder and scoped untagged results on reopen", async () => {
  const folder = await db.questionFolder.create({ data: {
    name: "Test", nameKey: "test", userId: ctx.userId,
  } });
  const a = await tag("redis");
  const q = await add("cache", [a], folder.id);
  await add("cache elsewhere", []);
  await expect(removeQuestionTag({ source: a.id, label: a.label, expectedCount: 1 })).resolves.toEqual({ retained: false });
  await db.$disconnect();
  const list = await listQuestionsForUser({ userId: ctx.userId, page: 1, limit: 20,
    filter: UNTAGGED_QUESTIONS, scopeFolderId: folder.id, search: "cache" });
  expect(list.data).toMatchObject([{ id: q.id, question: "cache", answer: "original", tags: [], folderId: folder.id }]);
  expect(await listTagsWithQuestionCountsForUser(ctx.userId, { folderId: folder.id, search: "cache" })).toMatchObject({ untaggedCount: 1 });
  expect(await db.tag.findUnique({ where: { id: a.id } })).toBeNull();
});

it("merges once per active question while preserving other tags, archived material and deleted questions", async () => {
  const a = await tag("old"), b = await tag("new"), c = await tag("other");
  const first = await add("one", [a, b, c]);
  const second = await add("two", [a]);
  const hidden = await add("hidden", [a]);
  await db.question.update({ where: { id: hidden.id }, data: { deletedAt: new Date() } });
  const detail = await db.careerSkillDetail.create({ data: {
    tag: { connect: { id: a.id } },
    materialItem: { create: { userId: ctx.userId, title: "Skill", type: "SKILL", archivedAt: new Date() } },
  } });
  const input = { source: a.id, label: a.label, target: b.id, expectedCount: 2 };
  await expect(removeQuestionTag({ ...input, expectedCount: 1 })).rejects.toThrow();
  await expect(removeQuestionTag(input)).resolves.toEqual({ retained: true });
  await db.$disconnect();
  const ids = async (id: string) => (await db.question.findUniqueOrThrow({ where: { id }, include: { tags: true } })).tags.map(t => t.id).sort();
  expect(await ids(first.id)).toEqual([b.id, c.id].sort());
  expect(await ids(second.id)).toEqual([b.id]);
  expect(await ids(hidden.id)).toEqual([a.id]);
  await db.question.update({ where: { id: hidden.id }, data: { tags: { set: [] } } });
  expect(await removeQuestionTag({ source: a.id, label: a.label, expectedCount: 0 })).toEqual({ retained: true });
  expect(await db.careerSkillDetail.findUnique({ where: { id: detail.id } })).toMatchObject({ tagId: a.id });
});

it("rejects foreign tags and stale edits without losing the current selection", async () => {
  const a = await tag("safe");
  const foreign = await tag("foreign", await seedAccount(db, "other-tags@example.com"));
  const q = await add("safe", []);
  const input = { questionId: q.id, previous: [], selected: [a.id] };
  await expect(saveQuestionTags({ ...input, selected: [foreign.id] })).rejects.toThrow();
  await saveQuestionTags(input);
  await expect(saveQuestionTags({ ...input, selected: [] })).rejects.toThrow();
  await expect(removeQuestionTag({ source: a.id, label: a.label, target: foreign.id, expectedCount: 1 })).rejects.toThrow();
  await expect(removeQuestionTag({ source: foreign.id, label: foreign.label, expectedCount: 0 })).rejects.toThrow();
  expect(await db.question.findUnique({ where: { id: q.id }, include: { tags: true } })).toMatchObject({ tags: [a] });
});
