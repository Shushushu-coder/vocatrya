// @vitest-environment node
import fs from "fs";
import { PrismaClient } from "@prisma/client";
import {
  createQuestionFolder,
  deleteQuestionFolder,
  getQuestionFolderOverview,
  listQuestionFolders,
  moveQuestionsToFolder,
  normalizeQuestionFolderName,
  reorderQuestion,
} from "@/lib/questions/questionFolderService";
import {
  applyQuestionReorder,
  orderQuestionRowsForDisplay,
} from "@/lib/questions/questionOrder";
import { updateQuestionForUser } from "@/lib/questions/questionWriteService";
import { seedAccount } from "../helpers/backupTestDb";

const ctx = await vi.hoisted(async () => {
  const helpers = await import("../helpers/backupTestDb");
  const { url, dir } = helpers.makeTestDbUrl();
  helpers.pushSchema(url);
  return { url, dir };
});

const prisma = new PrismaClient({ datasources: { db: { url: ctx.url } } });
let userId: string;

beforeAll(async () => {
  userId = await seedAccount(prisma, "iqb@example.com");
}, 120_000);

afterAll(async () => {
  await prisma.$disconnect();
  try {
    fs.rmSync(ctx.dir, { recursive: true, force: true });
  } catch {
    // Windows can retain a short-lived SQLite handle after disconnect.
  }
});

async function addQuestion(idSuffix: string, createdAtIso: string, folderId?: string | null) {
  return prisma.question.create({
    data: {
      question: `Question ${idSuffix}?`,
      createdBy: userId,
      createdAt: new Date(createdAtIso),
      folderId: folderId ?? null,
    },
  });
}

describe("question ordering primitives", () => {
  it("places unpositioned rows first by recency, then positioned rows densely", () => {
    const rows = [
      { id: "old-unpositioned", createdAt: new Date("2026-01-01"), folderId: null, folderSortOrder: null },
      { id: "positioned", createdAt: new Date("2026-01-03"), folderId: null, folderSortOrder: 0 },
      { id: "new-unpositioned", createdAt: new Date("2026-01-04"), folderId: null, folderSortOrder: null },
    ];
    expect(orderQuestionRowsForDisplay(rows).map((row) => row.id)).toEqual([
      "new-unpositioned",
      "old-unpositioned",
      "positioned",
    ]);
  });

  it("materializes an insert-after move without changing unrelated relative order", () => {
    const rows = ["a", "b", "c"].map((id, index) => ({
      id,
      createdAt: new Date(2026, 0, 3 - index),
      folderId: null,
      folderSortOrder: null,
    }));
    const result = applyQuestionReorder(rows, "c", "a");
    expect(result.orderedIds).toEqual(["a", "c", "b"]);
    expect(result.updates).toEqual([
      { id: "a", folderSortOrder: 0 },
      { id: "c", folderSortOrder: 1 },
      { id: "b", folderSortOrder: 2 },
    ]);
  });
});

describe("question folder service", () => {
  it("normalizes duplicate keys without folding punctuation away", () => {
    expect(normalizeQuestionFolderName("  Ａｃｍｅ   一面  ")).toBe("acme 一面");
    expect(normalizeQuestionFolderName("A,B")).not.toBe(normalizeQuestionFolderName("AB"));
  });

  it("maps a folder unique-constraint race to the stable duplicate error", async () => {
    const db = {
      questionFolder: {
        findFirst: vi.fn().mockResolvedValue(null),
        create: vi.fn().mockRejectedValue({ code: "P2002" }),
      },
    };

    await expect(createQuestionFolder(userId, "Behavioral", db as never)).rejects.toMatchObject({
      code: "DUPLICATE_NAME",
    });
  });

  it("creates, counts only active questions, and rejects normalized duplicate names", async () => {
    const folder = await createQuestionFolder(userId, "  Acme   一面  ", prisma);
    expect(folder.name).toBe("Acme 一面");
    await expect(createQuestionFolder(userId, "acme 一面", prisma)).rejects.toMatchObject({
      code: "DUPLICATE_NAME",
    });

    await addQuestion("active", "2026-01-02T00:00:00Z", folder.id);
    await addQuestion("inactive", "2026-01-01T00:00:00Z", folder.id).then((row) =>
      prisma.question.update({
        where: { id: row.id },
        data: { isActive: false, deletedAt: new Date("2026-01-03T00:00:00Z") },
      }),
    );
    const folders = await listQuestionFolders(userId, prisma);
    expect(folders.find((row) => row.id === folder.id)?._count.questions).toBe(1);
    const overview = await getQuestionFolderOverview(userId, prisma);
    expect(overview.folders.find((row) => row.id === folder.id)).toMatchObject({
      questionCount: 1,
      totalQuestionCount: 2,
    });
  });

  it("moves questions to the target end in caller order and materializes affected scopes", async () => {
    const source = await createQuestionFolder(userId, "source", prisma);
    const target = await createQuestionFolder(userId, "target", prisma);
    const existingTarget = await addQuestion("target-existing", "2026-01-01T00:00:00Z", target.id);
    const first = await addQuestion("first", "2026-01-02T00:00:00Z", source.id);
    const second = await addQuestion("second", "2026-01-03T00:00:00Z", source.id);

    const result = await moveQuestionsToFolder(userId, [second.id, first.id], target.id, prisma);
    expect(result.movedIds).toEqual([second.id, first.id]);
    expect(result.targetFolderId).toBe(target.id);

    const rows = await prisma.question.findMany({
      where: { id: { in: [first.id, second.id, existingTarget.id] } },
      select: { id: true, folderId: true, folderSortOrder: true },
    });
    const byId = new Map(rows.map((row) => [row.id, row]));
    expect(byId.get(existingTarget.id)).toMatchObject({ folderId: target.id, folderSortOrder: 0 });
    expect(byId.get(second.id)).toMatchObject({ folderId: target.id, folderSortOrder: 1 });
    expect(byId.get(first.id)).toMatchObject({ folderId: target.id, folderSortOrder: 2 });
  });

  it("keeps questions already in the target out of the moved set", async () => {
    const source = await createQuestionFolder(userId, "noop-source", prisma);
    const target = await createQuestionFolder(userId, "noop-target", prisma);
    const alreadyTarget = await addQuestion("already-target", "2026-01-01T00:00:00Z", target.id);
    const incoming = await addQuestion("incoming", "2026-01-02T00:00:00Z", source.id);

    const result = await moveQuestionsToFolder(userId, [alreadyTarget.id, incoming.id], target.id, prisma);

    expect(result.movedIds).toEqual([incoming.id]);
    const rows = await prisma.question.findMany({
      where: { id: { in: [alreadyTarget.id, incoming.id] } },
      select: { id: true, folderSortOrder: true },
    });
    const byId = new Map(rows.map((row) => [row.id, row]));
    expect(byId.get(alreadyTarget.id)?.folderSortOrder).toBe(0);
    expect(byId.get(incoming.id)?.folderSortOrder).toBe(1);
  });

  it("rejects invalid names and folders or questions outside the user's ownership", async () => {
    await expect(createQuestionFolder(userId, "bad\u0007name", prisma)).rejects.toMatchObject({
      code: "INVALID_NAME",
    });
    await expect(createQuestionFolder(userId, "x".repeat(81), prisma)).rejects.toMatchObject({
      code: "INVALID_NAME",
    });

    const otherUserId = await seedAccount(prisma, "iqb-other@example.com");
    const otherFolder = await createQuestionFolder(otherUserId, "other-owned", prisma);
    const ownQuestion = await addQuestion("own", "2026-01-04T00:00:00Z", null);
    const otherQuestion = await prisma.question.create({
      data: { question: "Other user question?", createdBy: otherUserId },
    });

    await expect(moveQuestionsToFolder(userId, [ownQuestion.id], otherFolder.id, prisma)).rejects.toMatchObject({
      code: "FOLDER_NOT_FOUND",
    });
    await expect(moveQuestionsToFolder(userId, [otherQuestion.id], null, prisma)).rejects.toMatchObject({
      code: "QUESTION_NOT_FOUND",
    });
    await expect(reorderQuestion(userId, otherFolder.id, otherQuestion.id, null, prisma)).rejects.toMatchObject({
      code: "FOLDER_NOT_FOUND",
    });
  });

  it("reorders within one scope and rejects a cross-scope insert-after target", async () => {
    const folder = await createQuestionFolder(userId, "ordered", prisma);
    const other = await createQuestionFolder(userId, "other", prisma);
    const a = await addQuestion("order-a", "2026-01-01T00:00:00Z", folder.id);
    const b = await addQuestion("order-b", "2026-01-02T00:00:00Z", folder.id);
    const outside = await addQuestion("outside", "2026-01-03T00:00:00Z", other.id);

    const reordered = await reorderQuestion(userId, folder.id, a.id, b.id, prisma);
    expect(reordered.orderedIds.slice(0, 2)).toEqual([b.id, a.id]);
    await expect(reorderQuestion(userId, folder.id, a.id, outside.id, prisma)).rejects.toMatchObject({
      code: "CROSS_SCOPE_REORDER",
    });
  });


  it("updates question content and appends edit-form folder moves through the write service", async () => {
    const target = await createQuestionFolder(userId, "edit-target", prisma);
    const existingTarget = await addQuestion("edit-target-existing", "2026-02-01T00:00:00Z", target.id);
    const row = await addQuestion("edit-moving", "2026-02-02T00:00:00Z", null);

    const updated = await updateQuestionForUser({
      userId,
      id: row.id,
      question: "Edited question content?",
      answer: "<p>Edited answer content</p>",
      tagIds: [],
      folderId: target.id,
    }, prisma);

    expect(updated.question).toBe("Edited question content?");
    expect(updated.answer).toBe("<p>Edited answer content</p>");
    expect(updated.folderId).toBe(target.id);
    const targetRows = await prisma.question.findMany({
      where: { createdBy: userId, folderId: target.id },
      select: { id: true, createdAt: true, folderId: true, folderSortOrder: true },
    });
    expect(orderQuestionRowsForDisplay(targetRows).map((item) => item.id)).toEqual([
      existingTarget.id,
      row.id,
    ]);
    expect(updated.folderSortOrder).toBe(1);
  });

  it("deletes a folder non-destructively and appends hidden rows to unfiled", async () => {
    const folder = await createQuestionFolder(userId, "delete-me", prisma);
    const visible = await addQuestion("visible", "2026-01-01T00:00:00Z", folder.id);
    const hidden = await addQuestion("hidden", "2026-01-02T00:00:00Z", folder.id);
    await prisma.question.update({
      where: { id: hidden.id },
      data: { deletedAt: new Date("2026-01-03T00:00:00Z"), isActive: false },
    });

    const result = await deleteQuestionFolder(userId, folder.id, prisma);
    expect(result.movedCount).toBe(2);
    const rows = await prisma.question.findMany({
      where: { id: { in: [visible.id, hidden.id] } },
      select: { id: true, folderId: true, folderSortOrder: true },
    });
    expect(rows.every((row) => row.folderId === null)).toBe(true);
    expect(rows.every((row) => typeof row.folderSortOrder === "number")).toBe(true);
    await expect(prisma.questionFolder.findUnique({ where: { id: folder.id } })).resolves.toBeNull();
  });
});
