// @vitest-environment node
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { buildBackupZip, collectBackupData } from "@/lib/backup/export";
import { importBackup } from "@/lib/backup/import";
import { BackupDataSchema } from "@/lib/backup/schema";
import { backupCoverageStatus } from "@/lib/backup/coverage";
import { resetDisposableDb, seedAccount } from "../helpers/backupTestDb";

const ctx = await vi.hoisted(async () => {
  const helpers = await import("../helpers/backupTestDb");
  const { url, dir } = helpers.makeTestDbUrl();
  helpers.pushSchema(url);
  return { url, dir };
});

vi.mock("@/lib/db", async () => {
  const { PrismaClient } = await import("@prisma/client");
  return { default: new PrismaClient({ datasources: { db: { url: ctx.url } } }) };
});
vi.mock("@/lib/scheduler", () => ({ syncSchedulerState: vi.fn() }));

const prisma = new PrismaClient({ datasources: { db: { url: ctx.url } } });

afterAll(async () => {
  await prisma.$disconnect();
  try { fs.rmSync(ctx.dir, { recursive: true, force: true }); } catch {}
});

beforeEach(async () => {
  await resetDisposableDb(prisma);
});

function sourceData(userId: string) {
  return {
    userId,
    companyName: "Example Corp",
    listUrl: "https://boards.greenhouse.io/example",
    normalizedListUrl: "https://boards.greenhouse.io/example",
    adapterKind: "GREENHOUSE",
    seedKeywordsJson: JSON.stringify(["engineer"]),
    matchMode: "RELATED",
    strictTermsJson: JSON.stringify(["backend"]),
    relatedTermsJson: JSON.stringify(["platform"]),
    termsCustomized: true,
    locationsJson: JSON.stringify(["上海"]),
    isEnabled: true,
    baselineInitializedAt: new Date("2026-12-01T00:00:00Z"),
    lastRunStatus: "OK",
    lastFoundTotal: 2,
  };
}

it("classifies patrol tables: sources/postings backed up, seen fingerprints intentionally excluded", () => {
  expect(backupCoverageStatus("PatrolSource")).toBe("BACKED_UP");
  expect(backupCoverageStatus("PatrolDiscoveredPosting")).toBe("BACKED_UP");
  expect(backupCoverageStatus("PatrolSeenFingerprint")).toBe("INTENTIONALLY_EXCLUDED");
  expect(BackupDataSchema.shape).toHaveProperty("PatrolSource");
  expect(BackupDataSchema.shape).toHaveProperty("PatrolDiscoveredPosting");
  expect(BackupDataSchema.shape).not.toHaveProperty("PatrolSeenFingerprint");
});

it("exports patrol configuration and discoveries but never the rebuildable seen cursor rows", async () => {
  const userId = await seedAccount(prisma, `bk-patrol-${randomUUID()}@x.com`);
  const source = await prisma.patrolSource.create({ data: sourceData(userId) });
  await prisma.patrolDiscoveredPosting.create({
    data: {
      userId,
      sourceId: source.id,
      fingerprint: "fp-export",
      title: "Backend Engineer",
      postingUrl: "https://boards.greenhouse.io/example/jobs/1",
      matchTier: "STRICT",
      matchedTerm: "backend",
      status: "NEW",
    },
  });
  await prisma.patrolSeenFingerprint.create({
    data: { userId, sourceId: source.id, fingerprint: "fp-export" },
  });

  const data = await collectBackupData(userId);
  expect(data.PatrolSource).toHaveLength(1);
  expect(data.PatrolDiscoveredPosting).toHaveLength(1);
  expect((data.PatrolSource[0] as Record<string, unknown>).userId).toBeUndefined();
  expect(JSON.stringify(data)).not.toContain("PatrolSeenFingerprint");
  expect(BackupDataSchema.parse(data)).toBeTruthy();
});

it("round-trips patrol rows with re-minted ids and remaps acceptedJobOpportunityId", async () => {
  const userId = await seedAccount(prisma, `bk-patrol-rt-${randomUUID()}@x.com`);
  const company = await prisma.company.create({
    data: { label: "Acme", value: `acme-${randomUUID()}`, createdBy: userId },
  });
  const opportunity = await prisma.jobOpportunity.create({
    data: { userId, companyId: company.id, title: "Platform Engineer" },
  });
  const source = await prisma.patrolSource.create({ data: sourceData(userId) });
  const posting = await prisma.patrolDiscoveredPosting.create({
    data: {
      userId,
      sourceId: source.id,
      fingerprint: "fp-roundtrip",
      title: "Platform Engineer",
      postingUrl: "https://jobs.example.com/positions/42",
      locationText: "上海",
      matchTier: "RELATED",
      matchedTerm: "platform",
      status: "ACCEPTED",
      acceptedJobOpportunityId: opportunity.id,
      decidedAt: new Date("2026-12-02T08:00:00Z"),
    },
  });
  await prisma.patrolSeenFingerprint.create({
    data: { userId, sourceId: source.id, fingerprint: "fp-roundtrip" },
  });

  const { buffer } = await buildBackupZip(userId, "bk-patrol@example.com");
  const result = await importBackup(buffer, userId, "bk-patrol@example.com", true);
  expect(result.counts.PatrolSource).toBe(1);
  expect(result.counts.PatrolDiscoveredPosting).toBe(1);

  const restoredSource = await prisma.patrolSource.findFirstOrThrow({ where: { userId } });
  const restoredPosting = await prisma.patrolDiscoveredPosting.findFirstOrThrow({ where: { userId } });
  const restoredOpportunity = await prisma.jobOpportunity.findFirstOrThrow({ where: { userId } });
  expect(restoredSource.id).not.toBe(source.id);
  expect(restoredPosting.id).not.toBe(posting.id);
  expect(restoredPosting.sourceId).toBe(restoredSource.id);
  expect(restoredOpportunity.id).not.toBe(opportunity.id);
  expect(restoredPosting.acceptedJobOpportunityId).toBe(restoredOpportunity.id);
  expect(restoredPosting.status).toBe("ACCEPTED");
  expect(restoredPosting.decidedAt?.toISOString()).toBe("2026-12-02T08:00:00.000Z");
});
