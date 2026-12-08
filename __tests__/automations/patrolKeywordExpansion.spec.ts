// @vitest-environment node
/**
 * PATROL-MATCH-ENGINE — configuration-time one-shot keyword expansion.
 *
 * Covers:
 * - AI success path: strict/related caps, dedupe, seed precedence, prompt hygiene
 * - deterministic local fallback on NOT_CONFIGURED / FAILED / thrown errors
 * - termsCustomized lock: never overwritten unless forceRegenerate is explicit
 * - persistence seam expandAndPersistPatrolKeywords on isolated SQLite
 * - zero reads of Resume / ResumeVariant / Career* profile tables
 */
import { PrismaClient } from "@prisma/client";
import {
  expandPatrolKeywords,
  expandAndPersistPatrolKeywords,
  PatrolKeywordExpansionError,
  PATROL_KEYWORD_EXPANSION_SCHEMA,
  PATROL_KEYWORD_EXPANSION_SCHEMA_NAME,
} from "@/lib/patrol/matcher/keywordExpansion";
import { expandPatrolKeywordsLocally } from "@/lib/patrol/matcher/localDictionary";
import { compactPatrolText } from "@/lib/patrol/matcher/text";
import { parsePatrolStringArray } from "@/lib/patrol/matcher/terms";
import type { PatrolStructuredExecutor } from "@/lib/patrol/matcher/types";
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
  userId = await seedAccount(prisma, "patrol-expand@example.com");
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

type ExecutorInput = {
  userId: string;
  purpose: string;
  prompt: string;
  schemaName: string;
  schema: unknown;
};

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

function failedResult(attempts = 2) {
  return {
    status: "FAILED",
    code: "AI_EXECUTION_FAILED",
    issueSummary: null,
    resolution: null,
    attempts: Array.from({ length: attempts }, () => ({ code: "AI_EXECUTION_FAILED" })),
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

describe("expandPatrolKeywords", () => {
  it("uses AI expansion with caps, dedupe, and seeds first when the model succeeds", async () => {
    const { executeStructured, calls } = mockExecutor(() =>
      okResult({
        strictTerms: ["后端工程师", "后端 工程师", "服务端工程师", "Backend Engineer", "t5", "t6", "t7", "t8", "t9", "t10"],
        relatedTerms: ["后端工程师", "全栈工程师", "全栈工程师", "平台工程师"],
      }),
    );
    const result = await expandPatrolKeywords(
      { userId, seedKeywords: ["后端工程师"] },
      { executeStructured },
    );

    expect(result.source).toBe("AI");
    expect(result.aiUsed).toBe(true);
    expect(result.aiStatus).toBe("OK");
    expect(result.aiInvocationCount).toBe(1);
    expect(result.strictTerms.length).toBeLessThanOrEqual(8);
    expect(result.relatedTerms.length).toBeLessThanOrEqual(15);
    expect(result.strictTerms[0]).toBe("后端工程师");
    // whitespace/case-insensitive dedupe: "后端 工程师" collapses into the seed
    const strictKeys = result.strictTerms.map((term) => compactPatrolText(term));
    expect(new Set(strictKeys).size).toBe(strictKeys.length);
    // related terms never duplicate strict terms
    const strictKeySet = new Set(strictKeys);
    for (const term of result.relatedTerms) {
      expect(strictKeySet.has(compactPatrolText(term))).toBe(false);
    }
    expect(result.relatedTerms).toContain("全栈工程师");

    expect(calls).toHaveLength(1);
    expect(calls[0].purpose).toBe("JOB_PATROL");
    expect(calls[0].schemaName).toBe(PATROL_KEYWORD_EXPANSION_SCHEMA_NAME);
    // the prompt carries seed keywords only — no location or profile content
    expect(calls[0].prompt).toContain("后端工程师");
    expect(calls[0].prompt).not.toContain("杭州");
    expect(calls[0].prompt).not.toContain("CareerProfile");
  });

  it("declares conservative schema caps of 8 strict / 15 related terms", () => {
    const schema = PATROL_KEYWORD_EXPANSION_SCHEMA as {
      properties: Record<string, { maxItems?: number }>;
      additionalProperties?: boolean;
    };
    expect(schema.properties.strictTerms.maxItems).toBe(8);
    expect(schema.properties.relatedTerms.maxItems).toBe(15);
    expect(schema.additionalProperties).toBe(false);
  });

  it("falls back to the deterministic local dictionary when AI is not configured", async () => {
    const { executeStructured } = mockExecutor(() => ({ status: "NOT_CONFIGURED" }));
    const result = await expandPatrolKeywords(
      { userId, seedKeywords: ["后端工程师"] },
      { executeStructured },
    );

    const local = expandPatrolKeywordsLocally(["后端工程师"]);
    expect(result.source).toBe("LOCAL_FALLBACK");
    expect(result.aiUsed).toBe(false);
    expect(result.aiStatus).toBe("NOT_CONFIGURED");
    expect(result.aiInvocationCount).toBe(0);
    expect(result.strictTerms).toEqual(local.strictTerms);
    expect(result.relatedTerms).toEqual(local.relatedTerms);
    expect(result.strictTerms.length).toBeGreaterThan(1);
    expect(result.strictTerms.some((term) => compactPatrolText(term).includes("backend"))).toBe(true);
  });

  it("falls back when the model fails and preserves the failure taxonomy", async () => {
    const { executeStructured } = mockExecutor(() => failedResult(2));
    const result = await expandPatrolKeywords(
      { userId, seedKeywords: ["产品经理"] },
      { executeStructured },
    );

    expect(result.source).toBe("LOCAL_FALLBACK");
    expect(result.aiStatus).toBe("FAILED");
    expect(result.aiErrorCode).toBe("AI_EXECUTION_FAILED");
    expect(result.aiInvocationCount).toBe(2);
    expect(result.strictTerms.length).toBeGreaterThan(0);
  });

  it("falls back when the executor throws", async () => {
    const { executeStructured } = mockExecutor(() => {
      throw new Error("network exploded");
    });
    const result = await expandPatrolKeywords(
      { userId, seedKeywords: ["数据分析"] },
      { executeStructured },
    );

    expect(result.source).toBe("LOCAL_FALLBACK");
    expect(result.aiStatus).toBe("FAILED");
    expect(result.aiErrorCode).toBe("AI_EXECUTION_FAILED");
    expect(result.aiInvocationCount).toBe(0);
  });

  it("keeps a customized term list locked and never calls AI unless regeneration is explicit", async () => {
    const { executeStructured, calls } = mockExecutor(() =>
      okResult({ strictTerms: [" regenerated"], relatedTerms: [] }),
    );
    const locked = {
      strictTerms: ["我的锁定词"],
      relatedTerms: ["相邻锁定词"],
    };

    const result = await expandPatrolKeywords(
      { userId, seedKeywords: ["后端工程师"], existingTerms: locked, termsCustomized: true },
      { executeStructured },
    );
    expect(result.source).toBe("CUSTOMIZED");
    expect(result.aiStatus).toBe("SKIPPED");
    expect(result.strictTerms).toEqual(["我的锁定词"]);
    expect(result.relatedTerms).toEqual(["相邻锁定词"]);
    expect(calls).toHaveLength(0);

    const regenerated = await expandPatrolKeywords(
      {
        userId,
        seedKeywords: ["后端工程师"],
        existingTerms: locked,
        termsCustomized: true,
        forceRegenerate: true,
      },
      { executeStructured },
    );
    expect(regenerated.source).toBe("AI");
    expect(regenerated.strictTerms).not.toEqual(["我的锁定词"]);
    expect(calls).toHaveLength(1);
  });

  it("skips empty seed input without touching AI", async () => {
    const { executeStructured, calls } = mockExecutor(() => okResult({ strictTerms: [], relatedTerms: [] }));
    const result = await expandPatrolKeywords(
      { userId, seedKeywords: ["  ", ""] },
      { executeStructured },
    );
    expect(result.source).toBe("LOCAL_FALLBACK");
    expect(result.aiStatus).toBe("SKIPPED");
    expect(result.strictTerms).toEqual([]);
    expect(calls).toHaveLength(0);
  });
});

describe("expandAndPersistPatrolKeywords", () => {
  async function createSource(overrides: Record<string, unknown> = {}) {
    return prisma.patrolSource.create({
      data: {
        userId,
        companyName: "Acme",
        listUrl: "https://careers.example.com/jobs",
        normalizedListUrl: "https://careers.example.com/jobs",
        seedKeywordsJson: JSON.stringify(["AI产品经理"]),
        ...overrides,
      },
    });
  }

  it("persists expanded terms onto the source row", async () => {
    const source = await createSource();
    const { executeStructured } = mockExecutor(() =>
      okResult({ strictTerms: ["AI 产品经理", "大模型产品经理"], relatedTerms: ["策略产品经理"] }),
    );

    const result = await expandAndPersistPatrolKeywords(
      { userId, sourceId: source.id },
      { executeStructured, dbClient: prisma },
    );
    expect(result.persisted).toBe(true);
    expect(result.skippedCustomized).toBe(false);
    expect(result.source).toBe("AI");

    const row = await prisma.patrolSource.findUniqueOrThrow({ where: { id: source.id } });
    const persistedStrict = parsePatrolStringArray(row.strictTermsJson);
    // the seed "AI产品经理" and the model variant "AI 产品经理" compact-dedupe into one entry
    expect(persistedStrict.some((term) => compactPatrolText(term) === compactPatrolText("AI 产品经理"))).toBe(true);
    expect(persistedStrict).toContain("大模型产品经理");
    expect(persistedStrict).toHaveLength(2);
    expect(parsePatrolStringArray(row.relatedTermsJson)).toEqual(["策略产品经理"]);
    expect(row.termsCustomized).toBe(false);
  });

  it("never overwrites a manually locked list without explicit regeneration", async () => {
    const source = await createSource({
      termsCustomized: true,
      strictTermsJson: JSON.stringify(["人工锁定"]),
      relatedTermsJson: JSON.stringify(["锁定相邻"]),
    });
    const { executeStructured, calls } = mockExecutor(() =>
      okResult({ strictTerms: ["不该出现"], relatedTerms: [] }),
    );

    const locked = await expandAndPersistPatrolKeywords(
      { userId, sourceId: source.id },
      { executeStructured, dbClient: prisma },
    );
    expect(locked.persisted).toBe(false);
    expect(locked.skippedCustomized).toBe(true);
    expect(calls).toHaveLength(0);
    const rowLocked = await prisma.patrolSource.findUniqueOrThrow({ where: { id: source.id } });
    expect(parsePatrolStringArray(rowLocked.strictTermsJson)).toEqual(["人工锁定"]);

    const regenerated = await expandAndPersistPatrolKeywords(
      { userId, sourceId: source.id, forceRegenerate: true },
      { executeStructured, dbClient: prisma },
    );
    expect(regenerated.persisted).toBe(true);
    const rowRegen = await prisma.patrolSource.findUniqueOrThrow({ where: { id: source.id } });
    expect(parsePatrolStringArray(rowRegen.strictTermsJson)).not.toEqual(["人工锁定"]);
    expect(rowRegen.termsCustomized).toBe(false);
  });

  it("throws PATROL_SOURCE_NOT_FOUND for a missing or foreign source", async () => {
    const { executeStructured } = mockExecutor(() => okResult({ strictTerms: [], relatedTerms: [] }));
    await expect(
      expandAndPersistPatrolKeywords(
        { userId, sourceId: "does-not-exist" },
        { executeStructured, dbClient: prisma },
      ),
    ).rejects.toBeInstanceOf(PatrolKeywordExpansionError);
  });

  it("never reads Resume, ResumeVariant, or Career* profile tables", async () => {
    const source = await createSource();
    const { executeStructured } = mockExecutor(() =>
      okResult({ strictTerms: ["AI 产品经理"], relatedTerms: [] }),
    );
    const guard = guardNoProfileReads(prisma);

    await expandAndPersistPatrolKeywords(
      { userId, sourceId: source.id },
      { executeStructured, dbClient: guard.client },
    );
    expect(guard.hits).toEqual([]);
  });
});
