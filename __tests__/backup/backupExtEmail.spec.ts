// @vitest-environment node
/**
 * EXT-EMAIL backup contract: connection/cursor/scan rows are intentionally
 * excluded (sealed credentials and derived local state cannot travel), while
 * EmailIntakeProposal travels as minimized user decision facts with re-minted
 * ids.
 */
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
    // Windows EPERM on temp cleanup is a known flake.
  }
});

beforeEach(async () => {
  await resetDisposableDb(prisma);
});

it("classifies connection/cursor/scan as excluded and proposals as backed up", () => {
  expect(backupCoverageStatus("EmailConnection")).toBe("INTENTIONALLY_EXCLUDED");
  expect(backupCoverageStatus("EmailSyncState")).toBe("INTENTIONALLY_EXCLUDED");
  expect(backupCoverageStatus("EmailMessageScan")).toBe("INTENTIONALLY_EXCLUDED");
  expect(backupCoverageStatus("EmailIntakeProposal")).toBe("BACKED_UP");
  expect(BackupDataSchema.shape).not.toHaveProperty("EmailConnection");
  expect(BackupDataSchema.shape).not.toHaveProperty("EmailSyncState");
  expect(BackupDataSchema.shape).not.toHaveProperty("EmailMessageScan");
  expect(BackupDataSchema.shape).toHaveProperty("EmailIntakeProposal");
});

it("export carries only the proposal, never credential-bearing rows", async () => {
  const userId = await seedAccount(prisma, `bk-em-${randomUUID()}@x.com`);
  const connection = await prisma.emailConnection.create({
    data: {
      userId,
      provider: "NETEASE",
      accountEmail: "seeker@163.com",
      status: "CONNECTED",
      encryptedCredential: "ciphertext-never-travels",
      credentialIv: "os:v1",
    },
  });
  await prisma.emailSyncState.create({
    data: { connectionId: connection.id, userId, cursorJson: "{\"uid\":41}" },
  });
  await prisma.emailMessageScan.create({
    data: {
      userId,
      connectionId: connection.id,
      providerMessageId: "uid-41",
      folderKey: "INBOX",
      subject: "面试邀请",
      fromAddress: "hr@example.com",
      receivedAt: new Date("2026-12-01T02:00:00Z"),
      contentHash: "hash-1",
      scanStatus: "PROPOSED",
    },
  });
  await prisma.emailIntakeProposal.create({
    data: {
      userId,
      provider: "NETEASE",
      accountEmail: "seeker@163.com",
      dedupeKey: "dedupe-1",
      kind: "INTERVIEW_INVITE",
      confidence: 82,
      sourceJson: JSON.stringify({ subject: "面试邀请", from: "hr@example.com" }),
      extractionJson: JSON.stringify({ companyName: "示例科技", jobTitle: "后端工程师" }),
    },
  });

  const data = await collectBackupData(userId);
  expect(data.EmailIntakeProposal).toHaveLength(1);
  const row = data.EmailIntakeProposal[0] as Record<string, unknown>;
  expect(row.userId).toBeUndefined();
  expect(row.dedupeKey).toBe("dedupe-1");
  expect(JSON.stringify(data)).not.toContain("ciphertext-never-travels");
  expect(BackupDataSchema.parse(data)).toBeTruthy();
});

it("round-trips proposals with re-minted ids and intact payloads", async () => {
  const userId = await seedAccount(prisma, `bk-em-rt-${randomUUID()}@x.com`);
  const original = await prisma.emailIntakeProposal.create({
    data: {
      userId,
      provider: "OUTLOOK",
      accountEmail: "me@outlook.com",
      dedupeKey: "dedupe-rt",
      kind: "OFFER",
      status: "DISMISSED",
      confidence: 91,
      sourceJson: JSON.stringify({ subject: "录用通知" }),
      extractionJson: JSON.stringify({ companyName: "Example", jobTitle: null }),
      decidedAt: new Date("2026-12-02T08:00:00Z"),
    },
  });

  const { buffer } = await buildBackupZip(userId, "bk-em-rt@example.com");
  const result = await importBackup(buffer, userId, "bk-em-rt@example.com", true);
  expect(result.counts.EmailIntakeProposal).toBe(1);

  const rows = await prisma.emailIntakeProposal.findMany({ where: { userId } });
  expect(rows).toHaveLength(1);
  expect(rows[0].id).not.toBe(original.id);
  expect(rows[0].dedupeKey).toBe("dedupe-rt");
  expect(rows[0].status).toBe("DISMISSED");
  expect(rows[0].kind).toBe("OFFER");
  expect(JSON.parse(rows[0].extractionJson)).toMatchObject({ companyName: "Example" });
  expect(rows[0].decidedAt?.toISOString()).toBe("2026-12-02T08:00:00.000Z");
});
