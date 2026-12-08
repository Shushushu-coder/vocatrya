// @vitest-environment node
/**
 * PATROL-MATCH-ENGINE — incremental fingerprint matching pipeline.
 *
 * Covers:
 * - stable fingerprint precedence and tracking-free URL normalization
 * - literal STRICT/RELATED matching semantics
 * - STRICT mode: zero LLM invocations end to end
 * - RELATED mode: at most one title-only review batch of ≤15 {index,title} pairs
 * - city/province/remote/nationwide/missing-city filtering
 * - first-run baseline cap of 30 NEW postings while all fingerprints persist
 * - repeat runs: zero re-surfacing, including IGNORED/ACCEPTED postings
 * - per-source 2000-fingerprint pruning by oldest lastSeenAt (isolated SQLite)
 * - zero reads of Resume / ResumeVariant / Career* profile tables
 */
import { PrismaClient } from "@prisma/client";
import {
  computePatrolFingerprint,
  normalizePatrolPostingUrl,
} from "@/lib/patrol/matcher/fingerprint";
import { passesPatrolLocationFilter } from "@/lib/patrol/matcher/location";
import {
  matchPatrolTitleLiteral,
  evaluatePatrolCandidates,
} from "@/lib/patrol/matcher/match";
import {
  processPatrolSourceCandidates,
  runPatrolSourceInspection,
} from "@/lib/patrol/matcher/pipeline";
import type { PatrolStructuredExecutor } from "@/lib/patrol/matcher/types";
import type { PatrolPostingCandidate } from "@/lib/patrol/fetcher/types";
import { manualFailure } from "@/lib/patrol/fetcher/types";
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

const prisma = new PrismaClient({ datasources: { db: { url: ctx.url } } });

let userId: string;

beforeAll(async () => {
  userId = await seedAccount(prisma, "patrol-matcher@example.com");
}, 180_000);

afterAll(async () => {
  await prisma.$disconnect();
  try {
    const fs = await import("node:fs");
    fs.rmSync(ctx.dir, { recursive: true, force: true });
  } catch {
    // Windows can retain a short-lived SQLite handle after disconnect.
  }
});

beforeEach(async () => {
  await prisma.patrolSeenFingerprint.deleteMany();
  await prisma.patrolDiscoveredPosting.deleteMany();
  await prisma.patrolSource.deleteMany();
});

function candidate(index: number, title: string, extra: Partial<PatrolPostingCandidate> = {}): PatrolPostingCandidate {
  return {
    title,
    url: `https://careers.example.com/jobs/${index}`,
    ...extra,
  };
}

type ExecutorInput = { userId: string; purpose: string; prompt: string; schemaName: string };

function mockExecutor(impl: (input: ExecutorInput) => unknown) {
  const calls: ExecutorInput[] = [];
  const executeStructured = (async (input: ExecutorInput) => {
    calls.push(input);
    return impl(input);
  }) as unknown as PatrolStructuredExecutor;
  return { executeStructured, calls };
}

function okResult(value: unknown, attemptCount = 1) {
  return {
    status: "OK",
    value,
    resolvedConnectionId: "conn-1",
    resolvedModel: "model-1",
    provider: "DEVIN",
    backendKind: "DEVIN_RUNTIME",
    assignmentSource: "GLOBAL_DEFAULT",
    attemptCount,
    retried: false,
    attempts: [],
  };
}

function guardNoProfileReads(client: PrismaClient) {
  const hits: string[] = [];
  const proxy = new Proxy(client, {
    get(target, prop, receiver) {
      if (typeof prop === "string" && /^(resume|career)/i.test(prop)) {
        hits.push(prop);
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  return { client: proxy as PrismaClient, hits };
}

async function createSource(overrides: Record<string, unknown> = {}) {
  return prisma.patrolSource.create({
    data: {
      userId,
      companyName: "Acme",
      listUrl: "https://careers.example.com/jobs",
      normalizedListUrl: "https://careers.example.com/jobs",
      seedKeywordsJson: JSON.stringify(["后端工程师"]),
      strictTermsJson: JSON.stringify(["后端工程师"]),
      relatedTermsJson: JSON.stringify(["全栈工程师"]),
      matchMode: "STRICT",
      ...overrides,
    },
  });
}

function fetchMeta(foundTotal: number) {
  return {
    adapterKind: "GENERIC_HTML" as const,
    tier: 1 as const,
    finalUrl: "https://careers.example.com/jobs",
    foundTotal,
  };
}

describe("computePatrolFingerprint", () => {
  it("prefers the ATS external id over the URL", () => {
    const a = computePatrolFingerprint(candidate(1, "后端工程师", { externalId: "ATS-42" }));
    const b = computePatrolFingerprint(candidate(2, "后端工程师", { externalId: "ATS-42" }));
    const c = computePatrolFingerprint(candidate(1, "后端工程师", { externalId: "ATS-43" }));
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a.startsWith("id:")).toBe(true);
  });

  it("ignores tracking parameters and fragments in URL fingerprints", () => {
    const clean = computePatrolFingerprint(candidate(0, "后端工程师", {
      url: "https://careers.example.com/jobs/42?gh_jid=42",
    }));
    const tracked = computePatrolFingerprint(candidate(0, "后端工程师", {
      url: "https://careers.example.com/jobs/42?utm_source=newsletter&spm=a1z0k.1.2&gh_src=x&gh_jid=42#apply",
    }));
    expect(clean).toBe(tracked);
    expect(normalizePatrolPostingUrl("https://x.example.com/p?b=2&utm_medium=m&a=1#f")).toBe(
      "https://x.example.com/p?a=1&b=2",
    );
  });

  it("falls back to normalized title+location and is whitespace/case stable", () => {
    const a = computePatrolFingerprint({ title: "后端 工程师", url: "", locationText: "杭州 市" });
    const b = computePatrolFingerprint({ title: "后端工程师", url: "", locationText: "杭州市" });
    expect(a).toBe(b);
    expect(a.startsWith("meta:")).toBe(true);

    const en = computePatrolFingerprint({ title: "Backend Engineer", url: "", locationText: "Shanghai" });
    const en2 = computePatrolFingerprint({ title: "backend  engineer", url: "", locationText: "shanghai" });
    expect(en).toBe(en2);
  });
});

describe("matchPatrolTitleLiteral", () => {
  const strictTerms = ["后端工程师", "Backend Engineer"];
  const relatedTerms = ["全栈工程师"];

  it("hits strict terms as STRICT in both modes", () => {
    const hit = matchPatrolTitleLiteral("高级后端工程师（交易方向）", { strictTerms, matchMode: "STRICT" });
    expect(hit).toMatchObject({ tier: "STRICT", matchedTerm: "后端工程师", via: "LITERAL" });
  });

  it("matches whitespace-insensitively across Chinese/English terms", () => {
    const hit = matchPatrolTitleLiteral("BackendEngineer - Core", { strictTerms, matchMode: "STRICT" });
    expect(hit).toMatchObject({ tier: "STRICT", matchedTerm: "Backend Engineer" });
  });

  it("never consults relatedTerms in STRICT mode", () => {
    const hit = matchPatrolTitleLiteral("全栈工程师", { strictTerms, relatedTerms, matchMode: "STRICT" });
    expect(hit).toBeNull();
  });

  it("hits related terms as RELATED in RELATED mode", () => {
    const hit = matchPatrolTitleLiteral("全栈工程师（杭州）", { strictTerms, relatedTerms, matchMode: "RELATED" });
    expect(hit).toMatchObject({ tier: "RELATED", matchedTerm: "全栈工程师", via: "LITERAL" });
  });

  it("prefers the most specific matching term", () => {
    const hit = matchPatrolTitleLiteral("资深后端工程师", {
      strictTerms: ["后端", "后端工程师"],
      matchMode: "STRICT",
    });
    expect(hit?.matchedTerm).toBe("后端工程师");
  });
});

describe("passesPatrolLocationFilter", () => {
  it("matches city aliases and city-suffixed variants", () => {
    expect(passesPatrolLocationFilter("杭州市·西湖区", ["杭州"])).toBe(true);
    expect(passesPatrolLocationFilter("杭州", ["杭州市"])).toBe(true);
    expect(passesPatrolLocationFilter("Shanghai", ["上海"])).toBe(true);
    expect(passesPatrolLocationFilter("北京·海淀区", ["杭州"])).toBe(false);
  });

  it("understands province aliases expanding to their cities", () => {
    expect(passesPatrolLocationFilter("杭州", ["浙江"])).toBe(true);
    expect(passesPatrolLocationFilter("深圳市", ["广东"])).toBe(true);
    expect(passesPatrolLocationFilter("北京", ["浙江"])).toBe(false);
  });

  it("never kills nationwide, multi-city, unrestricted, or missing-city postings", () => {
    for (const location of ["全国", "多地", "不限", "全国各地", "", undefined]) {
      expect(passesPatrolLocationFilter(location, ["杭州"])).toBe(true);
    }
  });

  it("treats remote as an explicit opt-in location", () => {
    expect(passesPatrolLocationFilter("远程", ["远程"])).toBe(true);
    expect(passesPatrolLocationFilter("Remote", ["远程办公"])).toBe(true);
    expect(passesPatrolLocationFilter("杭州", ["远程"])).toBe(false);
    expect(passesPatrolLocationFilter("远程", ["杭州"])).toBe(false);
  });

  it("passes everything when no desired location is configured or unrestricted desired", () => {
    expect(passesPatrolLocationFilter("北京", [])).toBe(true);
    expect(passesPatrolLocationFilter("北京", undefined)).toBe(true);
    expect(passesPatrolLocationFilter("北京", ["不限"])).toBe(true);
  });
});

describe("evaluatePatrolCandidates — STRICT mode zero LLM", () => {
  it("never invokes the structured executor in STRICT mode", async () => {
    const { executeStructured, calls } = mockExecutor(() => {
      throw new Error("STRICT mode must never call AI");
    });
    const result = await evaluatePatrolCandidates(
      {
        userId,
        candidates: [
          candidate(1, "后端工程师"),
          candidate(2, "服务端架构师"),
          candidate(3, "完全无关岗位"),
        ],
        seedKeywords: ["后端工程师"],
        strictTerms: ["后端工程师"],
        relatedTerms: [],
        matchMode: "STRICT",
        baseline: true,
      },
      { executeStructured },
    );

    expect(calls).toHaveLength(0);
    expect(result.review.operationCount).toBe(0);
    expect(result.review.aiInvocationCount).toBe(0);
    expect(result.review.skippedReason).toBe("STRICT_MODE");
    expect(result.literalStrictCount).toBe(1);
    expect(result.matched).toHaveLength(1);
  });
});

describe("evaluatePatrolCandidates — RELATED title review", () => {
  function suspects(count: number): PatrolPostingCandidate[] {
    return Array.from({ length: count }, (_, i) =>
      candidate(i + 1, `服务端方向岗位${i + 1}`),
    );
  }

  const baseInput = {
    seedKeywords: ["后端工程师"],
    strictTerms: ["后端工程师"],
    relatedTerms: ["全栈工程师"],
    matchMode: "RELATED" as const,
    baseline: true,
  };

  it("merges all suspect titles into exactly one review batch and marks selected hits", async () => {
    const { executeStructured, calls } = mockExecutor(() => okResult({ relatedIndexes: [0, 2] }));
    const result = await evaluatePatrolCandidates(
      { userId, ...baseInput, candidates: suspects(5) },
      { executeStructured },
    );

    expect(calls).toHaveLength(1);
    expect(result.review.attempted).toBe(true);
    expect(result.review.operationCount).toBe(1);
    expect(result.review.aiInvocationCount).toBe(1);
    expect(result.review.candidateCount).toBe(5);
    expect(result.review.selectedCount).toBe(2);
    expect(result.reviewedRelatedCount).toBe(2);
    const reviewed = result.entries.filter((entry) => entry.hit?.via === "AI_REVIEW");
    expect(reviewed.every((entry) => entry.hit?.tier === "RELATED")).toBe(true);
  });

  it("caps the review batch at 15 title/index pairs and sends titles only", async () => {
    const { executeStructured, calls } = mockExecutor(() => okResult({ relatedIndexes: [] }));
    const candidates = suspects(30).map((entry, i) => ({
      ...entry,
      locationText: "绝密城市文本",
      departmentText: "保密部门",
    }));
    const result = await evaluatePatrolCandidates(
      { userId, ...baseInput, candidates },
      { executeStructured },
    );

    expect(calls).toHaveLength(1);
    expect(result.review.candidateCount).toBe(15);
    const prompt = calls[0].prompt;
    expect((prompt.match(/"index":/g) ?? []).length).toBe(15);
    // title-only payload: no URLs, locations, departments, or company content
    expect(prompt).not.toContain("careers.example.com/jobs/");
    expect(prompt).not.toContain("绝密城市文本");
    expect(prompt).not.toContain("保密部门");
    expect(prompt).toContain('"index":0');
    expect(prompt).toContain("服务端方向岗位1");
  });

  it("reviews only new suspect titles — literal hits and ineligible entries stay out", async () => {
    const { executeStructured, calls } = mockExecutor(() => okResult({ relatedIndexes: [] }));
    await evaluatePatrolCandidates(
      {
        userId,
        ...baseInput,
        candidates: [
          candidate(1, "后端工程师"), // literal strict hit — excluded
          candidate(2, "全栈工程师"), // literal related hit — excluded
          candidate(3, "服务端架构师"), // suspect — included
          candidate(4, "完全不相关岗位"), // no core root — excluded
        ],
      },
      { executeStructured },
    );
    expect(calls).toHaveLength(1);
    expect(calls[0].prompt).toContain("服务端架构师");
    expect(calls[0].prompt).not.toContain("全栈工程师");
    expect(calls[0].prompt).not.toContain("完全不相关岗位");
  });

  it("skips review smoothly when AI is not configured", async () => {
    const { executeStructured } = mockExecutor(() => ({ status: "NOT_CONFIGURED" }));
    const result = await evaluatePatrolCandidates(
      { userId, ...baseInput, candidates: suspects(3) },
      { executeStructured },
    );
    expect(result.review.skippedReason).toBe("NOT_CONFIGURED");
    expect(result.reviewedRelatedCount).toBe(0);
    expect(result.matched).toHaveLength(0);
  });

  it("skips review smoothly when the review fails", async () => {
    const { executeStructured } = mockExecutor(() => ({
      status: "FAILED",
      code: "AI_EXECUTION_FAILED",
      issueSummary: null,
      resolution: null,
      attempts: [{ code: "AI_EXECUTION_FAILED" }],
    }));
    const result = await evaluatePatrolCandidates(
      { userId, ...baseInput, candidates: suspects(2) },
      { executeStructured },
    );
    expect(result.review.skippedReason).toBe("FAILED");
    expect(result.reviewedRelatedCount).toBe(0);
  });

  it("does not attempt review when there are no suspect titles", async () => {
    const { executeStructured, calls } = mockExecutor(() => okResult({ relatedIndexes: [] }));
    const result = await evaluatePatrolCandidates(
      {
        userId,
        ...baseInput,
        candidates: [candidate(1, "后端工程师"), candidate(2, "前台接待")],
      },
      { executeStructured },
    );
    expect(calls).toHaveLength(0);
    expect(result.review.operationCount).toBe(0);
    expect(result.review.skippedReason).toBe("NO_CANDIDATES");
  });
});

describe("evaluatePatrolCandidates — incremental eligibility", () => {
  it("marks seen/posted fingerprints ineligible on later runs and dedupes within the batch", async () => {
    const seen = computePatrolFingerprint(candidate(1, "后端工程师"));
    const posted = computePatrolFingerprint(candidate(2, "后端工程师"));
    const result = await evaluatePatrolCandidates({
      candidates: [
        candidate(1, "后端工程师"),
        candidate(2, "后端工程师"),
        candidate(3, "后端工程师"),
        candidate(3, "后端工程师"), // exact duplicate within the batch
      ],
      seedKeywords: ["后端工程师"],
      strictTerms: ["后端工程师"],
      relatedTerms: [],
      matchMode: "STRICT",
      baseline: false,
      existingSeenFingerprints: [seen],
      existingPostingFingerprints: [posted],
    });

    expect(result.entries).toHaveLength(3);
    expect(result.duplicateInBatchCount).toBe(1);
    const [seenEntry, postedEntry, freshEntry] = result.entries;
    expect(seenEntry.wasSeen).toBe(true);
    expect(seenEntry.eligible).toBe(false);
    expect(seenEntry.hit).toBeNull();
    expect(postedEntry.alreadyRecorded).toBe(true);
    expect(postedEntry.eligible).toBe(false);
    expect(freshEntry.eligible).toBe(true);
    expect(freshEntry.hit?.tier).toBe("STRICT");
  });

  it("re-evaluates the full current page on baseline runs", async () => {
    const fp = computePatrolFingerprint(candidate(1, "后端工程师"));
    const result = await evaluatePatrolCandidates({
      candidates: [candidate(1, "后端工程师")],
      seedKeywords: ["后端工程师"],
      strictTerms: ["后端工程师"],
      relatedTerms: [],
      matchMode: "STRICT",
      baseline: true,
      existingSeenFingerprints: [fp],
    });
    expect(result.entries[0].wasSeen).toBe(true);
    expect(result.entries[0].eligible).toBe(true);
    expect(result.entries[0].hit?.tier).toBe("STRICT");
  });

  it("rejects mismatched cities before matching but never missing-city postings", async () => {
    const result = await evaluatePatrolCandidates({
      candidates: [
        candidate(1, "后端工程师", { locationText: "北京" }),
        candidate(2, "后端工程师", { locationText: "杭州市" }),
        candidate(3, "后端工程师", {}),
      ],
      seedKeywords: ["后端工程师"],
      strictTerms: ["后端工程师"],
      relatedTerms: [],
      matchMode: "STRICT",
      locations: ["杭州"],
      baseline: true,
    });
    expect(result.locationRejectedCount).toBe(1);
    expect(result.entries[0].locationAllowed).toBe(false);
    expect(result.entries[0].hit).toBeNull();
    expect(result.entries[1].hit?.tier).toBe("STRICT");
    expect(result.entries[2].hit?.tier).toBe("STRICT");
  });
});

describe("processPatrolSourceCandidates — isolated SQLite persistence", () => {
  it("caps the first baseline run at 30 NEW postings while recording every fingerprint", async () => {
    const source = await createSource();
    const candidates = Array.from({ length: 40 }, (_, i) =>
      candidate(i + 1, `后端工程师-岗位${i + 1}`, { locationText: "杭州" }),
    );
    const summary = await processPatrolSourceCandidates(
      { userId, sourceId: source.id, candidates, fetchMeta: fetchMeta(40) },
      { dbClient: prisma },
    );

    expect(summary.status).toBe("OK");
    expect(summary.baseline).toBe(true);
    expect(summary.createdCount).toBe(30);
    expect(summary.seenFingerprintCount).toBe(40);
    expect(await prisma.patrolDiscoveredPosting.count({ where: { sourceId: source.id } })).toBe(30);
    expect(await prisma.patrolSeenFingerprint.count({ where: { sourceId: source.id } })).toBe(40);

    const postings = await prisma.patrolDiscoveredPosting.findMany({ where: { sourceId: source.id } });
    expect(postings.every((row) => row.status === "NEW")).toBe(true);
    expect(postings.every((row) => row.matchTier === "STRICT")).toBe(true);
    expect(postings.every((row) => row.matchedTerm.length > 0)).toBe(true);

    const row = await prisma.patrolSource.findUniqueOrThrow({ where: { id: source.id } });
    expect(row.baselineInitializedAt).not.toBeNull();
    expect(row.lastRunStatus).toBe("OK");
    expect(row.lastSuccessAt).not.toBeNull();
  });

  it("surfaces zero repeats on later runs — including IGNORED/ACCEPTED postings", async () => {
    const source = await createSource();
    const candidates = Array.from({ length: 5 }, (_, i) =>
      candidate(i + 1, `后端工程师-${i + 1}`),
    );
    const input = { userId, sourceId: source.id, candidates, fetchMeta: fetchMeta(5) };

    const first = await processPatrolSourceCandidates(input, { dbClient: prisma });
    expect(first.createdCount).toBe(5);

    const second = await processPatrolSourceCandidates(input, { dbClient: prisma });
    expect(second.baseline).toBe(false);
    expect(second.createdCount).toBe(0);
    expect(second.newCandidateCount).toBe(0);

    // flip decisions, then simulate fingerprint pruning for exactly those rows:
    // the postings table alone must still suppress re-surfacing
    const decided = await prisma.patrolDiscoveredPosting.findMany({
      where: { sourceId: source.id },
      take: 3,
    });
    await prisma.patrolDiscoveredPosting.update({
      where: { id: decided[0].id },
      data: { status: "IGNORED", decidedAt: new Date() },
    });
    await prisma.patrolDiscoveredPosting.update({
      where: { id: decided[1].id },
      data: { status: "ACCEPTED", decidedAt: new Date() },
    });
    await prisma.patrolSeenFingerprint.deleteMany({
      where: { sourceId: source.id, fingerprint: { in: decided.slice(0, 2).map((row) => row.fingerprint) } },
    });

    const third = await processPatrolSourceCandidates(input, { dbClient: prisma });
    expect(third.createdCount).toBe(0);
    expect(await prisma.patrolDiscoveredPosting.count({ where: { sourceId: source.id } })).toBe(5);
  });

  it("surfaces genuinely new postings after the baseline without any cap", async () => {
    const source = await createSource();
    await processPatrolSourceCandidates(
      {
        userId,
        sourceId: source.id,
        candidates: [candidate(1, "后端工程师-A"), candidate(2, "后端工程师-B")],
        fetchMeta: fetchMeta(2),
      },
      { dbClient: prisma },
    );

    const second = await processPatrolSourceCandidates(
      {
        userId,
        sourceId: source.id,
        candidates: [
          candidate(1, "后端工程师-A"),
          candidate(2, "后端工程师-B"),
          candidate(3, "后端工程师-C"),
        ],
        fetchMeta: fetchMeta(3),
      },
      { dbClient: prisma },
    );
    expect(second.createdCount).toBe(1);
    expect(second.createdPostings[0].title).toBe("后端工程师-C");
    expect(second.newCandidateCount).toBe(1);
  });

  it("prunes per-source fingerprints above 2000 by oldest lastSeenAt", async () => {
    const source = await createSource({
      baselineInitializedAt: new Date(2026, 0, 1),
    });
    const epoch = new Date(2026, 0, 2).getTime();
    await prisma.patrolSeenFingerprint.createMany({
      data: Array.from({ length: 2001 }, (_, i) => ({
        userId,
        sourceId: source.id,
        fingerprint: `seed-${i}`,
        firstSeenAt: new Date(epoch + i * 1000),
        lastSeenAt: new Date(epoch + i * 1000),
      })),
    });

    const freshCandidate = candidate(9999, "后端工程师-新");
    const freshFingerprint = computePatrolFingerprint(freshCandidate);
    const summary = await processPatrolSourceCandidates(
      { userId, sourceId: source.id, candidates: [freshCandidate], fetchMeta: fetchMeta(1) },
      { dbClient: prisma },
    );

    expect(summary.fingerprintPrunedCount).toBe(2);
    expect(summary.seenFingerprintCount).toBe(2000);
    expect(await prisma.patrolSeenFingerprint.count({ where: { sourceId: source.id } })).toBe(2000);
    // the two oldest seeds are gone; the fresh fingerprint survives
    expect(await prisma.patrolSeenFingerprint.findFirst({ where: { sourceId: source.id, fingerprint: "seed-0" } })).toBeNull();
    expect(await prisma.patrolSeenFingerprint.findFirst({ where: { sourceId: source.id, fingerprint: "seed-1" } })).toBeNull();
    expect(
      await prisma.patrolSeenFingerprint.findFirst({ where: { sourceId: source.id, fingerprint: freshFingerprint } }),
    ).not.toBeNull();
  });

  it("applies the city filter end to end", async () => {
    const source = await createSource({ locationsJson: JSON.stringify(["杭州"]) });
    const summary = await processPatrolSourceCandidates(
      {
        userId,
        sourceId: source.id,
        candidates: [
          candidate(1, "后端工程师-沪", { locationText: "上海" }),
          candidate(2, "后端工程师-杭", { locationText: "杭州市" }),
          candidate(3, "后端工程师-无", {}),
          candidate(4, "后端工程师-全", { locationText: "全国" }),
        ],
        fetchMeta: fetchMeta(4),
      },
      { dbClient: prisma },
    );
    expect(summary.locationRejectedCount).toBe(1);
    expect(summary.createdCount).toBe(3);
    const titles = summary.createdPostings.map((row) => row.title);
    expect(new Set(titles)).toEqual(new Set(["后端工程师-全", "后端工程师-杭", "后端工程师-无"]));
  });

  it("never reads Resume, ResumeVariant, or Career* profile tables", async () => {
    const source = await createSource({ matchMode: "RELATED" });
    const guard = guardNoProfileReads(prisma);
    const { executeStructured } = mockExecutor(() => okResult({ relatedIndexes: [0] }));

    await processPatrolSourceCandidates(
      {
        userId,
        sourceId: source.id,
        candidates: [candidate(1, "后端工程师"), candidate(2, "服务端架构师")],
        fetchMeta: fetchMeta(2),
      },
      { dbClient: guard.client, executeStructured },
    );
    expect(guard.hits).toEqual([]);
  });
});

describe("runPatrolSourceInspection — S4 orchestration seam", () => {
  it("runs fetch → match → persistence with an injected fetcher", async () => {
    const source = await createSource();
    const fetchPostings = (async () => ({
      ok: true,
      status: "OK",
      code: "OK",
      tier: 1,
      adapterKind: "GENERIC_HTML",
      finalUrl: "https://careers.example.com/jobs",
      postings: [candidate(1, "后端工程师")],
      foundTotal: 1,
    })) as never;

    const summary = await runPatrolSourceInspection(
      { userId, sourceId: source.id },
      { dbClient: prisma, fetchPostings },
    );
    expect(summary.status).toBe("OK");
    expect(summary.createdCount).toBe(1);
    expect(await prisma.patrolDiscoveredPosting.count({ where: { sourceId: source.id } })).toBe(1);
  });

  it("persists fetch failures onto the source without creating postings", async () => {
    const source = await createSource();
    const fetchPostings = (async () => manualFailure("CAPTCHA_DETECTED", { adapterKind: "MOKA" })) as never;

    const summary = await runPatrolSourceInspection(
      { userId, sourceId: source.id },
      { dbClient: prisma, fetchPostings },
    );
    expect(summary.status).toBe("MANUAL_CHECK_REQUIRED");
    expect(summary.errorCode).toBe("CAPTCHA_DETECTED");
    expect(summary.createdCount).toBe(0);

    const row = await prisma.patrolSource.findUniqueOrThrow({ where: { id: source.id } });
    expect(row.lastRunStatus).toBe("MANUAL_CHECK_REQUIRED");
    expect(row.lastErrorCode).toBe("CAPTCHA_DETECTED");
    expect(row.lastCheckedAt).not.toBeNull();
    expect(row.baselineInitializedAt).toBeNull();
  });
});
