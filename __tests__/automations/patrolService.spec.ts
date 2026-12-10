// @vitest-environment node
import { PrismaClient } from "@prisma/client";
import {
  acceptPatrolPosting,
  createPatrolSource,
  listPatrolDashboard,
  cancelActivePatrolRun,
  dismissPatrolPosting,
  dismissPatrolPostings,
  PATROL_AUTO_CHECK_INTERVAL_MS,
  PATROL_MANUAL_REFRESH_COOLDOWN_MS,
  resetPatrolServiceStateForTests,
  runAutoPatrolCheck,
  startManualPatrolRun,
} from "@/lib/patrol/service";
import { processPatrolSourceCandidates } from "@/lib/patrol/matcher/pipeline";
import type { PatrolMatchPipelineSummary } from "@/lib/patrol/matcher/pipeline";
import { computePatrolFingerprint } from "@/lib/patrol/matcher/fingerprint";
import { activateFreshAbNative, AB_ROLLOUT_SCOPE_ENV, AB_RUNTIME_FEATURE_ENV } from "@/lib/career";
import { seedAccount } from "../helpers/backupTestDb";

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

const prisma = new PrismaClient({ datasources: { db: { url: ctx.url } } });
let userId: string;

beforeAll(async () => {
  vi.stubEnv(AB_RUNTIME_FEATURE_ENV, "true");
  vi.stubEnv(AB_ROLLOUT_SCOPE_ENV, "full");
  userId = await seedAccount(prisma, "patrol-service@example.com");
  await activateFreshAbNative(prisma);
}, 180_000);

afterAll(async () => {
  vi.unstubAllEnvs();
  await prisma.$disconnect();
  const fs = await import("node:fs");
  fs.rmSync(ctx.dir, { recursive: true, force: true });
});

beforeEach(async () => {
  resetPatrolServiceStateForTests();
  await prisma.patrolSeenFingerprint.deleteMany();
  await prisma.patrolDiscoveredPosting.deleteMany();
  await prisma.patrolSource.deleteMany();
  await prisma.jobDescriptionVersion.deleteMany();
  await prisma.jobOpportunity.deleteMany();
});

function summary(sourceId: string, createdCount = 0): PatrolMatchPipelineSummary {
  return {
    status: "OK", sourceId, baseline: false, fetchedTotal: 1, candidateCount: 1,
    newCandidateCount: createdCount, eligibleCandidateCount: createdCount, duplicateInBatchCount: 0,
    locationRejectedCount: 0, literalStrictCount: createdCount, literalRelatedCount: 0,
    reviewedRelatedCount: 0, createdCount, createdPostings: [], seenFingerprintCount: 1,
    fingerprintPrunedCount: 0,
    review: { attempted: false, operationCount: 0, aiInvocationCount: 0, candidateCount: 0, selectedCount: 0 },
  };
}

async function createSource(overrides: Record<string, unknown> = {}) {
  return prisma.patrolSource.create({
    data: {
      userId,
      companyName: "Acme",
      listUrl: "https://careers.example.com/jobs",
      normalizedListUrl: `https://careers.example.com/jobs/${crypto.randomUUID()}`,
      seedKeywordsJson: JSON.stringify(["后端工程师"]),
      strictTermsJson: JSON.stringify(["后端工程师"]),
      relatedTermsJson: JSON.stringify([]),
      matchMode: "STRICT",
      ...overrides,
    },
  });
}

describe("patrol accept posting transaction", () => {
  it("creates one canonical opportunity with the stable patrol key under repeated concurrent clicks", async () => {
    const source = await createSource();
    const posting = await prisma.patrolDiscoveredPosting.create({
      data: {
        userId, sourceId: source.id, fingerprint: "fp-1", title: "后端工程师",
        postingUrl: "https://careers.example.com/jobs/1?utm_source=x", locationText: "杭州",
        matchTier: "STRICT", matchedTerm: "后端工程师", status: "NEW",
      },
    });

    const results = await Promise.all([
      acceptPatrolPosting(userId, posting.id, { dbClient: prisma }),
      acceptPatrolPosting(userId, posting.id, { dbClient: prisma }),
      acceptPatrolPosting(userId, posting.id, { dbClient: prisma }),
    ]);

    expect(new Set(results.map((result) => result.jobOpportunityId)).size).toBe(1);
    expect(await prisma.jobOpportunity.count()).toBe(1);
    const opportunity = await prisma.jobOpportunity.findFirstOrThrow();
    expect(opportunity.externalSourceKey).toBe(`patrol:${posting.id}`);
    expect(opportunity.sourceUrl).not.toContain("utm_source");
    expect(await prisma.job.count()).toBe(0);
    const stored = await prisma.patrolDiscoveredPosting.findUniqueOrThrow({ where: { id: posting.id } });
    expect(stored.status).toBe("ACCEPTED");
    expect(stored.acceptedJobOpportunityId).toBe(opportunity.id);
  });

  it("dismisses a posting and the matcher never resurrects its fingerprint", async () => {
    const source = await createSource({ baselineInitializedAt: new Date() });
    const candidate = { title: "后端工程师", url: "https://careers.example.com/jobs/1" };
    const posting = await prisma.patrolDiscoveredPosting.create({
      data: {
        userId, sourceId: source.id, fingerprint: computePatrolFingerprint(candidate),
        title: "后端工程师", postingUrl: "https://careers.example.com/jobs/1",
        matchTier: "STRICT", matchedTerm: "后端工程师", status: "NEW",
      },
    });
    await dismissPatrolPosting(userId, posting.id, { dbClient: prisma });
    const first = await processPatrolSourceCandidates({
      userId, sourceId: source.id,
      candidates: [{ title: "后端工程师", url: "https://careers.example.com/jobs/1" }],
      fetchMeta: { adapterKind: "GENERIC_HTML", tier: 2, finalUrl: source.listUrl, foundTotal: 1 },
    }, { dbClient: prisma });
    expect(first.createdCount).toBe(0);
    expect((await prisma.patrolDiscoveredPosting.findUniqueOrThrow({ where: { id: posting.id } })).status).toBe("DISMISSED");
    expect(await prisma.patrolDiscoveredPosting.count({ where: { sourceId: source.id } })).toBe(1);
  });

  it("bulk-dismisses only NEW postings in the selected source", async () => {
    const source = await createSource();
    const makePosting = (fingerprint: string, status: string) => prisma.patrolDiscoveredPosting.create({
      data: {
        userId, sourceId: source.id, fingerprint, title: "后端工程师",
        postingUrl: `https://careers.example.com/jobs/${fingerprint}`, matchTier: "STRICT",
        matchedTerm: "后端工程师", status,
      },
    });
    await makePosting("bulk-new-1", "NEW");
    await makePosting("bulk-new-2", "NEW");
    const accepted = await makePosting("bulk-accepted", "ACCEPTED");
    const result = await dismissPatrolPostings(userId, { sourceId: source.id }, { dbClient: prisma });
    expect(result.count).toBe(2);
    expect(await prisma.patrolDiscoveredPosting.count({ where: { sourceId: source.id, status: "DISMISSED" } })).toBe(2);
    expect((await prisma.patrolDiscoveredPosting.findUniqueOrThrow({ where: { id: accepted.id } })).status).toBe("ACCEPTED");
  });
});

describe("patrol batch scheduling", () => {
  it("auto-check selects only enabled sources at or beyond the 12h threshold", async () => {
    const now = new Date("2026-12-07T12:00:00Z");
    const dueNull = await createSource({ companyName: "Due Null", lastCheckedAt: null });
    const dueOld = await createSource({ companyName: "Due Old", lastCheckedAt: new Date(now.getTime() - PATROL_AUTO_CHECK_INTERVAL_MS) });
    await createSource({ companyName: "Recent", lastCheckedAt: new Date(now.getTime() - PATROL_AUTO_CHECK_INTERVAL_MS + 1) });
    await createSource({ companyName: "Disabled", isEnabled: false, lastCheckedAt: null });
    const calls: string[] = [];
    const result = await runAutoPatrolCheck(userId, {
      dbClient: prisma,
      now: () => now,
      runInspection: async ({ sourceId }) => {
        calls.push(sourceId);
        return summary(sourceId);
      },
    });
    expect(result.started).toBe(true);
    await result.completion;
    expect(new Set(calls)).toEqual(new Set([dueNull.id, dueOld.id]));
  });

  it("does not start a zero-cost auto batch when nothing is due", async () => {
    const now = new Date("2026-12-07T12:00:00Z");
    await createSource({ lastCheckedAt: new Date(now.getTime() - 1000) });
    const runInspection = vi.fn(async ({ sourceId }: { sourceId: string }) => summary(sourceId));
    const result = await runAutoPatrolCheck(userId, { dbClient: prisma, now: () => now, runInspection });
    expect(result).toMatchObject({ started: false, reason: "NO_DUE_SOURCES", dueCount: 0 });
    expect(runInspection).not.toHaveBeenCalled();
  });

  it("manual and automatic starts share the single-user in-flight batch", async () => {
    const source = await createSource({ lastCheckedAt: null });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const runInspection = vi.fn(async ({ sourceId }: { sourceId: string }) => {
      await gate;
      return summary(sourceId);
    });
    const deps = { dbClient: prisma, runInspection };
    const auto = await runAutoPatrolCheck(userId, deps);
    const manual = await startManualPatrolRun(userId, {}, deps);
    expect(auto.started).toBe(true);
    expect(manual.reused).toBe(true);
    expect(manual.run?.id).toBe(auto.run?.id);
    expect(runInspection).toHaveBeenCalledTimes(1);
    release();
    await auto.completion;
    expect(runInspection).toHaveBeenCalledTimes(1);
  });

  it("applies the 30 second manual refresh cooldown after a completed run", async () => {
    const source = await createSource();
    let nowMs = Date.parse("2026-12-07T12:00:00Z");
    const deps = {
      dbClient: prisma,
      now: () => new Date(nowMs),
      runInspection: async ({ sourceId }: { sourceId: string }) => summary(sourceId),
    };
    const first = await startManualPatrolRun(userId, { sourceId: source.id }, deps);
    expect(first.started).toBe(true);
    await first.completion;
    const second = await startManualPatrolRun(userId, { sourceId: source.id }, deps);
    expect(second.reason).toBe("COOLDOWN");
    expect(second.cooldownRemainingMs).toBeGreaterThan(0);
    nowMs += PATROL_MANUAL_REFRESH_COOLDOWN_MS + 1;
    const third = await startManualPatrolRun(userId, { sourceId: source.id }, deps);
    expect(third.started).toBe(true);
    await third.completion;
  });

  it("caps cross-user source inspection concurrency at two", async () => {
    const otherUsers = await Promise.all([
      seedAccount(prisma, "patrol-user-2@example.com"),
      seedAccount(prisma, "patrol-user-3@example.com"),
    ]);
    const sourceIds = [userId, ...otherUsers];
    for (const id of sourceIds) {
      await prisma.patrolSource.create({
        data: {
          userId: id, companyName: "Acme", listUrl: "https://careers.example.com/jobs",
          normalizedListUrl: `https://careers.example.com/jobs/${crypto.randomUUID()}`,
          seedKeywordsJson: JSON.stringify(["后端工程师"]), strictTermsJson: JSON.stringify(["后端工程师"]),
        },
      });
    }
    let active = 0;
    let maxActive = 0;
    const deps = {
      dbClient: prisma,
      runInspection: async ({ sourceId }: { sourceId: string }) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 20));
        active -= 1;
        return summary(sourceId);
      },
    };
    const starts = await Promise.all(sourceIds.map((id) => startManualPatrolRun(id, {}, deps)));
    await Promise.all(starts.map((start) => start.completion));
    expect(maxActive).toBeLessThanOrEqual(2);
  });

  it("cancels an in-flight batch without starting queued sources", async () => {
    const first = await createSource({ companyName: "First" });
    const second = await createSource({ companyName: "Second" });
    await createSource({ companyName: "Third" });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const calls: string[] = [];
    const deps = {
      dbClient: prisma,
      runInspection: async ({ sourceId }: { sourceId: string }) => {
        calls.push(sourceId);
        await gate;
        return summary(sourceId);
      },
    };
    const started = await startManualPatrolRun(userId, {}, deps);
    expect(started.started).toBe(true);
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    expect(cancelActivePatrolRun(userId).cancelled).toBe(true);
    release();
    await started.completion;
    expect(new Set(calls)).toEqual(new Set([first.id, second.id]));
    expect(started.run?.status).toBe("RUNNING");
  });
});

it("persists local terms before deferred generation and preserves later edits", async () => {
  const work: Array<() => Promise<void>> = [];
  const executeStructured = vi.fn(async () => {
    await prisma.patrolSource.updateMany({
      where: { userId },
      data: { termsCustomized: true, strictTermsJson: JSON.stringify(["Custom"]) },
    });
    return { status: "NOT_CONFIGURED" as const };
  });
  const result = await createPatrolSource(userId, {
    companyName: "Example", listUrl: "https://careers.example.com", seedKeywords: ["产品经理"],
  }, { dbClient: prisma, afterCreate: task => work.push(task), executeStructured });
  expect(executeStructured).not.toHaveBeenCalled();
  expect(result.source.strictTerms).toContain("产品经理");
  expect((await listPatrolDashboard(userId, { dbClient: prisma })).sources[0].id).toBe(result.source.id);
  await work[0]();
  expect(executeStructured).toHaveBeenCalledOnce();
  expect((await listPatrolDashboard(userId, { dbClient: prisma })).sources[0].strictTerms).toEqual(["Custom"]);
});
