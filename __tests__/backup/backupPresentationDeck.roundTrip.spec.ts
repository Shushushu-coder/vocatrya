// @vitest-environment node
import fs from "fs";
import { PrismaClient } from "@prisma/client";
import JSZip from "jszip";
import { buildBackupZip } from "@/lib/backup/export";
import { importBackup } from "@/lib/backup/import";
import { createEmptySlide, serializeDeckSlides } from "@/lib/decks/schema";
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

function deckSlidesJson(): string {
  const slide = createEmptySlide("star_overview", "backup-slide");
  slide.title = "备份恢复回归";
  slide.takeaway = "weak source ids must be rebound";
  return serializeDeckSlides([slide]);
}

async function seedInterviewStep(userId: string) {
  const company = await prisma.company.create({
    data: { label: "DeckCo", value: `deckco-${userId}`, createdBy: userId },
  });
  const opportunity = await prisma.jobOpportunity.create({
    data: {
      userId,
      companyId: company.id,
      title: "Deck Operator",
      status: "OPEN",
    },
  });
  const attempt = await prisma.applicationAttempt.create({
    data: {
      userId,
      jobOpportunityId: opportunity.id,
      channelLabel: "Portal",
    },
  });
  return prisma.applicationProcessStep.create({
    data: {
      applicationAttemptId: attempt.id,
      category: "INTERVIEW",
      label: "Hiring manager interview",
      status: "COMPLETED",
      sortOrder: 10,
    },
  });
}

afterAll(async () => {
  await prisma.$disconnect();
  try {
    fs.rmSync(ctx.dir, { recursive: true, force: true });
  } catch {
    // Windows can retain a short-lived SQLite handle after disconnect.
  }
});

describe("presentation deck backup round trip", () => {
  it("exports decks and rebinds user plus weak source ids on restore", async () => {
    const sourceUserId = await seedAccount(prisma, "deck-source@example.com");
    const targetUserId = await seedAccount(prisma, "deck-target@example.com");
    const material = await prisma.careerMaterialItem.create({
      data: {
        userId: sourceUserId,
        type: "PROJECT",
        title: "Deck source project",
      },
    });
    const step = await seedInterviewStep(sourceUserId);
    const pinnedAt = new Date("2026-12-15T02:00:00.000Z");
    const archivedAt = new Date("2026-12-15T03:00:00.000Z");

    await prisma.presentationDeck.create({
      data: {
        userId: sourceUserId,
        title: "项目答辩 Deck",
        category: "PROJECT",
        themeId: "slate-navy",
        slidesJson: deckSlidesJson(),
        sourceType: "CAREER_MATERIAL",
        sourceId: material.id,
        pinnedAt,
      },
    });
    await prisma.presentationDeck.create({
      data: {
        userId: sourceUserId,
        title: "面试复盘 Deck",
        category: "RETRO",
        themeId: "amber-retro",
        slidesJson: deckSlidesJson(),
        sourceType: "INTERVIEW_DEBRIEF",
        sourceId: step.id,
        archivedAt,
      },
    });
    await prisma.presentationDeck.create({
      data: {
        userId: sourceUserId,
        title: "缺失来源 Deck",
        category: "SOP",
        themeId: "teal-ops",
        slidesJson: deckSlidesJson(),
        sourceType: "INTERVIEW_DEBRIEF",
        sourceId: "source-id-not-in-this-backup",
      },
    });

    const { buffer } = await buildBackupZip(sourceUserId, "deck-source@example.com");
    const result = await importBackup(buffer, targetUserId, "deck-target@example.com", false);
    expect(result.counts.PresentationDeck).toBe(3);

    const restoredDecks = await prisma.presentationDeck.findMany({
      where: { userId: targetUserId },
      orderBy: { title: "asc" },
    });
    expect(restoredDecks).toHaveLength(3);
    expect(restoredDecks.every((deck) => deck.userId === targetUserId)).toBe(true);

    const restoredMaterial = await prisma.careerMaterialItem.findFirstOrThrow({
      where: { userId: targetUserId, title: "Deck source project" },
    });
    const restoredStep = await prisma.applicationProcessStep.findFirstOrThrow({
      where: {
        label: "Hiring manager interview",
        applicationAttempt: { userId: targetUserId },
      },
    });

    const projectDeck = restoredDecks.find((deck) => deck.title === "项目答辩 Deck");
    const interviewDeck = restoredDecks.find((deck) => deck.title === "面试复盘 Deck");
    const missingDeck = restoredDecks.find((deck) => deck.title === "缺失来源 Deck");
    expect(projectDeck?.sourceType).toBe("CAREER_MATERIAL");
    expect(projectDeck?.sourceId).toBe(restoredMaterial.id);
    expect(projectDeck?.sourceId).not.toBe(material.id);
    expect(projectDeck?.pinnedAt?.toISOString()).toBe(pinnedAt.toISOString());
    expect(interviewDeck?.sourceType).toBe("INTERVIEW_DEBRIEF");
    expect(interviewDeck?.sourceId).toBe(restoredStep.id);
    expect(interviewDeck?.sourceId).not.toBe(step.id);
    expect(interviewDeck?.archivedAt?.toISOString()).toBe(archivedAt.toISOString());
    expect(missingDeck?.sourceType).toBeNull();
    expect(missingDeck?.sourceId).toBeNull();
  }, 120_000);

  it("loads a v19 backup with an empty presentation deck collection", async () => {
    const sourceUserId = await seedAccount(prisma, "deck-v19-source@example.com");
    const targetUserId = await seedAccount(prisma, "deck-v19-target@example.com");
    await prisma.presentationDeck.create({
      data: {
        userId: sourceUserId,
        title: "v20-only deck",
        category: "PROJECT",
        themeId: "minimal-ink",
        slidesJson: deckSlidesJson(),
      },
    });
    const { buffer } = await buildBackupZip(sourceUserId, "deck-v19-source@example.com");
    const zip = await JSZip.loadAsync(buffer);
    const manifest = JSON.parse(await zip.file("manifest.json")!.async("string"));
    const data = JSON.parse(await zip.file("data.json")!.async("string"));
    manifest.formatVersion = 19;
    delete data.PresentationDeck;
    zip.file("manifest.json", JSON.stringify(manifest));
    zip.file("data.json", JSON.stringify(data));
    const v19Buffer = await zip.generateAsync({ type: "nodebuffer" });

    const result = await importBackup(v19Buffer, targetUserId, "deck-v19-target@example.com", false);
    expect(result.counts.PresentationDeck ?? 0).toBe(0);
    expect(await prisma.presentationDeck.count({ where: { userId: targetUserId } })).toBe(0);
  }, 120_000);
});
