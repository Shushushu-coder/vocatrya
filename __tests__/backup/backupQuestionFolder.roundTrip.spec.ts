// @vitest-environment node
import fs from "fs";
import { PrismaClient } from "@prisma/client";
import JSZip from "jszip";
import { buildBackupZip } from "@/lib/backup/export";
import { importBackup } from "@/lib/backup/import";
import { seedAccount } from "../helpers/backupTestDb";

const ctx = await vi.hoisted(async () => {
  const helpers = await import("../helpers/backupTestDb");
  const { url, dir } = helpers.makeTestDbUrl();
  helpers.pushSchema(url);
  return { url, dir };
});

vi.mock("@/lib/db", async () => {
  const { PrismaClient } = await import("@prisma/client");
  return {
    default: new PrismaClient({ datasources: { db: { url: ctx.url } } }),
  };
});
vi.mock("@/lib/scheduler", () => ({ syncSchedulerState: vi.fn() }));

const prisma = new PrismaClient({ datasources: { db: { url: ctx.url } } });

afterAll(async () => {
  await prisma.$disconnect();
  try {
    fs.rmSync(ctx.dir, { recursive: true, force: true });
  } catch {
    // Windows can retain a short-lived SQLite handle after disconnect.
  }
});

describe("question folder backup round trip", () => {
  it("restores folders, question ownership, ordering, tags and soft-delete state", async () => {
    const sourceUserId = await seedAccount(prisma, "iqb-source@example.com");
    const targetUserId = await seedAccount(prisma, "iqb-target@example.com");
    const tag = await prisma.tag.create({
      data: { label: "React", value: "react", createdBy: sourceUserId },
    });
    const folder = await prisma.questionFolder.create({
      data: {
        userId: sourceUserId,
        name: "一面",
        nameKey: "一面",
      },
    });
    await prisma.question.create({
      data: {
        question: "自我介绍",
        createdBy: sourceUserId,
        folderId: folder.id,
        folderSortOrder: 2,
        locale: null,
        presetBankKey: "iqb-test-bank",
        presetItemKey: "intro",
        tags: { connect: [{ id: tag.id }] },
      },
    });
    await prisma.question.create({
      data: {
        question: "隐藏题",
        createdBy: sourceUserId,
        folderId: folder.id,
        folderSortOrder: 3,
        deletedAt: new Date("2026-12-11T01:00:00Z"),
        isActive: false,
      },
    });

    const { buffer } = await buildBackupZip(sourceUserId, "iqb-source@example.com");
    const result = await importBackup(buffer, targetUserId, "iqb-target@example.com", false);
    expect(result.counts.QuestionFolder).toBe(1);
    expect(result.counts.Question).toBe(2);

    const restoredFolder = await prisma.questionFolder.findFirst({
      where: { userId: targetUserId, name: "一面" },
    });
    expect(restoredFolder).toBeTruthy();
    const restored = await prisma.question.findMany({
      where: { createdBy: targetUserId },
      include: { tags: true },
      orderBy: { question: "asc" },
    });
    expect(restored).toHaveLength(2);
    expect(restored.every((row) => row.folderId === restoredFolder!.id)).toBe(true);
    const visible = restored.find((row) => row.question === "自我介绍")!;
    const hidden = restored.find((row) => row.question === "隐藏题")!;
    expect(visible.folderSortOrder).toBe(2);
    expect(visible.locale).toBeNull();
    expect(visible.presetBankKey).toBeNull();
    expect(visible.presetItemKey).toBeNull();
    expect(visible.tags.map((row) => row.label)).toEqual(["React"]);
    expect(hidden.folderSortOrder).toBe(3);
    expect(hidden.isActive).toBe(false);
    expect(hidden.deletedAt?.toISOString()).toBe("2026-12-11T01:00:00.000Z");
  }, 120_000);


  it("atomically rejects a corrupt backup containing duplicate folder keys", async () => {
    const sourceUserId = await seedAccount(prisma, "iqb-corrupt-source@example.com");
    const targetUserId = await seedAccount(prisma, "iqb-corrupt-target@example.com");
    const sourceFolder = await prisma.questionFolder.create({
      data: { userId: sourceUserId, name: "Behavioral", nameKey: "behavioral" },
    });
    await prisma.question.create({
      data: {
        question: "Tell me about a conflict?",
        createdBy: sourceUserId,
        folderId: sourceFolder.id,
      },
    });
    const targetFolder = await prisma.questionFolder.create({
      data: { userId: targetUserId, name: "Existing", nameKey: "existing" },
    });
    await prisma.question.create({
      data: {
        question: "Existing target question?",
        createdBy: targetUserId,
        folderId: targetFolder.id,
      },
    });

    const { buffer } = await buildBackupZip(sourceUserId, "iqb-corrupt-source@example.com");
    const zip = await JSZip.loadAsync(buffer);
    const data = JSON.parse(await zip.file("data.json")!.async("string"));
    data.QuestionFolder.push({
      ...data.QuestionFolder[0],
      id: "corrupt-duplicate-folder-id",
    });
    zip.file("data.json", JSON.stringify(data));
    const corruptBuffer = await zip.generateAsync({ type: "nodebuffer" });

    await expect(
      importBackup(corruptBuffer, targetUserId, "iqb-corrupt-target@example.com", true),
    ).rejects.toThrow();

    const survivingFolder = await prisma.questionFolder.findFirst({
      where: { userId: targetUserId, name: "Existing" },
    });
    expect(survivingFolder?.id).toBe(targetFolder.id);
    expect(await prisma.question.count({ where: { createdBy: targetUserId } })).toBe(1);
    expect(await prisma.questionFolder.count({ where: { userId: targetUserId } })).toBe(1);
  }, 120_000);

});
