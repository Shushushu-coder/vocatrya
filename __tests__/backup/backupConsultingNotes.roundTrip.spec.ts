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

describe("career consulting note backup round trip", () => {
  it("exports notes and rebinds userId on restore", async () => {
    const sourceUserId = await seedAccount(prisma, "notes-source@example.com");
    const targetUserId = await seedAccount(prisma, "notes-target@example.com");
    const pinnedAt = new Date("2026-12-20T02:00:00.000Z");
    const archivedAt = new Date("2026-12-21T03:00:00.000Z");

    await prisma.careerConsultingNote.create({
      data: {
        userId: sourceUserId,
        title: "Coffee chat",
        consultedOn: "2026-12-20",
        advisorName: "张学长",
        advisorBackground: "前大厂数据负责人",
        tagsJson: JSON.stringify(["Coffee Chat", "数据"]),
        highlightsJson: JSON.stringify(["看重业务 sense"]),
        content: "聊了转行路径。",
        pinnedAt,
      },
    });
    await prisma.careerConsultingNote.create({
      data: {
        userId: sourceUserId,
        title: "Archived note",
        highlightsJson: JSON.stringify(["旧要点"]),
        archivedAt,
      },
    });

    const { buffer } = await buildBackupZip(sourceUserId, "notes-source@example.com");
    const result = await importBackup(buffer, targetUserId, "notes-target@example.com", false);
    expect(result.counts.CareerConsultingNote).toBe(2);

    const restored = await prisma.careerConsultingNote.findMany({
      where: { userId: targetUserId },
      orderBy: { title: "asc" },
    });
    expect(restored).toHaveLength(2);
    expect(restored.every((note) => note.userId === targetUserId)).toBe(true);

    const coffee = restored.find((note) => note.title === "Coffee chat");
    expect(coffee?.consultedOn).toBe("2026-12-20");
    expect(coffee?.advisorName).toBe("张学长");
    expect(coffee?.tagsJson).toBe(JSON.stringify(["Coffee Chat", "数据"]));
    expect(coffee?.highlightsJson).toBe(JSON.stringify(["看重业务 sense"]));
    expect(coffee?.pinnedAt?.toISOString()).toBe(pinnedAt.toISOString());

    const archived = restored.find((note) => note.title === "Archived note");
    expect(archived?.archivedAt?.toISOString()).toBe(archivedAt.toISOString());
  }, 120_000);

  it("loads a v20 backup with an empty consulting note collection", async () => {
    const sourceUserId = await seedAccount(prisma, "notes-v20-source@example.com");
    const targetUserId = await seedAccount(prisma, "notes-v20-target@example.com");
    await prisma.careerConsultingNote.create({
      data: {
        userId: sourceUserId,
        title: "v21-only note",
        content: "new in v21",
      },
    });
    const { buffer } = await buildBackupZip(sourceUserId, "notes-v20-source@example.com");
    const zip = await JSZip.loadAsync(buffer);
    const manifest = JSON.parse(await zip.file("manifest.json")!.async("string"));
    const data = JSON.parse(await zip.file("data.json")!.async("string"));
    manifest.formatVersion = 20;
    delete data.CareerConsultingNote;
    zip.file("manifest.json", JSON.stringify(manifest));
    zip.file("data.json", JSON.stringify(data));
    const v20Buffer = await zip.generateAsync({ type: "nodebuffer" });

    const result = await importBackup(v20Buffer, targetUserId, "notes-v20-target@example.com", false);
    expect(result.counts.CareerConsultingNote ?? 0).toBe(0);
    expect(await prisma.careerConsultingNote.count({ where: { userId: targetUserId } })).toBe(0);
  }, 120_000);
});
