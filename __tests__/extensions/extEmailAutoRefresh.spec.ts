// @vitest-environment node
/**
 * EXT-EMAIL S4 automatic refresh scheduler contract: only connected, opted-in,
 * due rows are attempted; overlapping rounds are skipped without duplicating
 * work; ordinary failures are pushed forward with jitter instead of looping hot.
 */
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import {
  runEmailAutoRefreshTick,
  stopEmailAutoRefreshScheduler,
} from "@/lib/extensions/email/autoRefresh";
import { syncEmailConnection } from "@/lib/extensions/email/sync";
import {
  EMAIL_AUTO_REFRESH_POLICY,
  EMAIL_ERROR,
  EmailError,
} from "@/lib/extensions/email/types";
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
vi.mock("@/lib/extensions/email/sync", () => ({ syncEmailConnection: vi.fn() }));

const prisma = new PrismaClient({ datasources: { db: { url: ctx.url } } });

afterAll(async () => {
  stopEmailAutoRefreshScheduler();
  await prisma.$disconnect();
  try {
    fs.rmSync(ctx.dir, { recursive: true, force: true });
  } catch {
    // Windows EPERM on temp cleanup is a known flake.
  }
});

beforeEach(async () => {
  vi.mocked(syncEmailConnection).mockReset();
  await resetDisposableDb(prisma);
});

async function createConnection(userId: string, data: Record<string, unknown> = {}) {
  return prisma.emailConnection.create({
    data: {
      userId,
      provider: "NETEASE",
      accountEmail: `seeker-${randomUUID()}@163.com`,
      status: "CONNECTED",
      encryptedCredential: "sealed-test-credential",
      credentialIv: "os:v1",
      autoRefreshEnabled: true,
      nextAutoRefreshAt: new Date(Date.now() - 1000),
      ...data,
    },
  });
}

it("attempts only connected, opted-in, due connections", async () => {
  const userId = await seedAccount(prisma, `auto-due-${randomUUID()}@x.com`);
  const due = await createConnection(userId);
  await createConnection(userId, { autoRefreshEnabled: false });
  await createConnection(userId, { nextAutoRefreshAt: new Date(Date.now() + 60_000) });
  await createConnection(userId, { status: "DISCONNECTED" });
  await createConnection(userId, { nextAutoRefreshAt: null });
  vi.mocked(syncEmailConnection).mockResolvedValue({
    fetched: 0,
    skippedUnchanged: 0,
    skippedNoise: 0,
    extracted: 0,
    proposalsCreated: 0,
    errors: 0,
    truncated: false,
    aiUnavailable: false,
  });

  const result = await runEmailAutoRefreshTick(new Date(), prisma);

  expect(result).toMatchObject({ due: 1, attempted: 1, skippedInFlight: 0, errors: 0 });
  expect(syncEmailConnection).toHaveBeenCalledTimes(1);
  expect(vi.mocked(syncEmailConnection).mock.calls[0][0]).toMatchObject({
    userId,
    connectionId: due.id,
  });
});

it("does not reschedule an overlapping in-flight round", async () => {
  const userId = await seedAccount(prisma, `auto-flight-${randomUUID()}@x.com`);
  const dueAt = new Date(Date.now() - 1000);
  const connection = await createConnection(userId, { nextAutoRefreshAt: dueAt });
  vi.mocked(syncEmailConnection).mockRejectedValue(
    new EmailError(EMAIL_ERROR.SYNC_IN_PROGRESS),
  );

  const result = await runEmailAutoRefreshTick(new Date(), prisma);

  expect(result).toMatchObject({ due: 1, attempted: 1, skippedInFlight: 1, errors: 0 });
  const reloaded = await prisma.emailConnection.findUniqueOrThrow({ where: { id: connection.id } });
  expect(reloaded.nextAutoRefreshAt?.toISOString()).toBe(dueAt.toISOString());
});

it("pushes ordinary failures forward inside the jittered retry window", async () => {
  const userId = await seedAccount(prisma, `auto-error-${randomUUID()}@x.com`);
  const connection = await createConnection(userId);
  const started = Date.now();
  vi.mocked(syncEmailConnection).mockRejectedValue(
    new EmailError(EMAIL_ERROR.CONNECT_FAILED),
  );

  const result = await runEmailAutoRefreshTick(new Date(started), prisma);

  expect(result).toMatchObject({ due: 1, attempted: 1, skippedInFlight: 0, errors: 1 });
  const reloaded = await prisma.emailConnection.findUniqueOrThrow({ where: { id: connection.id } });
  expect(reloaded.nextAutoRefreshAt).not.toBeNull();
  const delay = reloaded.nextAutoRefreshAt!.getTime() - started;
  expect(delay).toBeGreaterThanOrEqual(EMAIL_AUTO_REFRESH_POLICY.MIN_DELAY_MS - 1000);
  expect(delay).toBeLessThanOrEqual(EMAIL_AUTO_REFRESH_POLICY.MAX_DELAY_MS + 1000);
});
