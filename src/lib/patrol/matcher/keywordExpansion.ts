import "server-only";
import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import prisma from "@/lib/db";
import { executeStructuredForAssignment } from "@/lib/ai/structured-execution";
import type { StructuredOutputSchema } from "@/lib/ai/structured-output";
import {
  PATROL_MATCH,
  type PatrolStructuredExecutor,
  type PatrolTermSets,
} from "./types";
import { expandPatrolKeywordsLocally } from "./localDictionary";
import { dedupePatrolTerms, termKeys, compactPatrolText } from "./text";
import { parsePatrolStringArray, serializePatrolStringArray } from "./terms";

export const PATROL_KEYWORD_EXPANSION_SCHEMA_NAME = "vocatrya_patrol_keyword_expansion_v1";
export const PATROL_KEYWORD_EXPANSION_SCHEMA: StructuredOutputSchema = {
  type: "object",
  properties: {
    strictTerms: {
      type: "array",
      items: { type: "string", maxLength: PATROL_MATCH.MAX_TERM_LENGTH },
      maxItems: PATROL_MATCH.STRICT_TERMS_LIMIT,
    },
    relatedTerms: {
      type: "array",
      items: { type: "string", maxLength: PATROL_MATCH.MAX_TERM_LENGTH },
      maxItems: PATROL_MATCH.RELATED_TERMS_LIMIT,
    },
  },
  required: ["strictTerms", "relatedTerms"],
  additionalProperties: false,
};

export interface ExpandPatrolKeywordsInput {
  userId: string;
  seedKeywords: readonly string[];
  /** Existing persisted terms, used only when the user locked them manually. */
  existingTerms?: PatrolTermSets;
  termsCustomized?: boolean;
  /** Explicit "regenerate terms" intent — the only path allowed to replace a customized list. */
  forceRegenerate?: boolean;
  operationId?: string;
  signal?: AbortSignal;
}

export interface PatrolKeywordExpansionResult extends PatrolTermSets {
  source: "AI" | "LOCAL_FALLBACK" | "CUSTOMIZED";
  roots: string[];
  aiUsed: boolean;
  aiStatus: "OK" | "NOT_CONFIGURED" | "FAILED" | "SKIPPED";
  aiErrorCode?: string;
  /** Model attempts inside the structured execution seam; local/customized paths are always 0. */
  aiInvocationCount: number;
}

export interface ExpandPatrolKeywordsDeps {
  executeStructured?: PatrolStructuredExecutor;
}

function buildExpansionPrompt(seedKeywords: readonly string[]): string {
  return [
    "你是中文求职岗位检索词扩展器。仅基于用户给出的目标岗位关键词生成两组岗位标题检索词。",
    "strictTerms：与原目标等价的核心岗位称呼、常见中文/英文/缩写/无空格写法，最多 8 个，强匹配必须宁缺毋滥。",
    "relatedTerms：求职者通常可一并关注或投递的强相邻岗位称呼，最多 15 个，不要泛化成无关职能。",
    "不要输出解释、简历、个人资料或任何额外字段。",
    `seedKeywords: ${JSON.stringify(seedKeywords)}`,
  ].join("\n");
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];
}

function mergeGeneratedTerms(
  seedKeywords: readonly string[],
  strictTerms: readonly string[],
  relatedTerms: readonly string[],
): PatrolTermSets {
  const mergedStrict = dedupePatrolTerms(
    [...seedKeywords, ...strictTerms],
    PATROL_MATCH.STRICT_TERMS_LIMIT,
  );
  const strictKeys = termKeys(mergedStrict);
  const mergedRelated = dedupePatrolTerms(
    relatedTerms,
    PATROL_MATCH.RELATED_TERMS_LIMIT * 2,
  )
    .filter((term) => !strictKeys.has(compactPatrolText(term)))
    .slice(0, PATROL_MATCH.RELATED_TERMS_LIMIT);
  return { strictTerms: mergedStrict, relatedTerms: mergedRelated };
}

function localExpansionResult(
  seedKeywords: readonly string[],
  aiStatus: "NOT_CONFIGURED" | "FAILED",
  aiInvocationCount: number,
  aiErrorCode?: string,
): PatrolKeywordExpansionResult {
  const local = expandPatrolKeywordsLocally(seedKeywords);
  return {
    ...local,
    source: "LOCAL_FALLBACK",
    aiUsed: false,
    aiStatus,
    ...(aiErrorCode ? { aiErrorCode } : {}),
    aiInvocationCount,
  };
}

/**
 * One-shot configuration-time keyword expansion. The model input contains
 * seedKeywords only — no resume, profile, location preference, URL, or job
 * text ever enters this prompt. Absence of AI and model/assignment failures
 * both degrade to the deterministic local dictionary without crossing the
 * single-account assignment boundary.
 */
export async function expandPatrolKeywords(
  input: ExpandPatrolKeywordsInput,
  deps: ExpandPatrolKeywordsDeps = {},
): Promise<PatrolKeywordExpansionResult> {
  const seedKeywords = dedupePatrolTerms(input.seedKeywords, PATROL_MATCH.STRICT_TERMS_LIMIT);
  if (input.termsCustomized === true && input.forceRegenerate !== true) {
    const existingStrict = input.existingTerms?.strictTerms ?? [];
    const existingRelated = input.existingTerms?.relatedTerms ?? [];
    const customized = {
      strictTerms: dedupePatrolTerms(existingStrict, PATROL_MATCH.STRICT_TERMS_LIMIT),
      relatedTerms: dedupePatrolTerms(existingRelated, PATROL_MATCH.RELATED_TERMS_LIMIT),
    };
    return {
      ...customized,
      roots: expandPatrolKeywordsLocally(seedKeywords).roots,
      source: "CUSTOMIZED",
      aiUsed: false,
      aiStatus: "SKIPPED",
      aiInvocationCount: 0,
    };
  }

  if (seedKeywords.length === 0) {
    return {
      strictTerms: [],
      relatedTerms: [],
      roots: [],
      source: "LOCAL_FALLBACK",
      aiUsed: false,
      aiStatus: "SKIPPED",
      aiInvocationCount: 0,
    };
  }

  const executeStructured = deps.executeStructured ?? executeStructuredForAssignment;
  let result;
  try {
    result = await executeStructured({
      userId: input.userId,
      purpose: "JOB_PATROL",
      prompt: buildExpansionPrompt(seedKeywords),
      schema: PATROL_KEYWORD_EXPANSION_SCHEMA,
      schemaName: PATROL_KEYWORD_EXPANSION_SCHEMA_NAME,
      operationId: input.operationId ?? `patrol-expand-${randomUUID()}`,
      signal: input.signal,
    });
  } catch {
    return localExpansionResult(seedKeywords, "FAILED", 0, "AI_EXECUTION_FAILED");
  }

  if (result.status === "NOT_CONFIGURED") {
    return localExpansionResult(seedKeywords, "NOT_CONFIGURED", 0);
  }
  if (result.status !== "OK") {
    return localExpansionResult(
      seedKeywords,
      "FAILED",
      result.attempts.length,
      result.code,
    );
  }

  const value = result.value as { strictTerms?: unknown; relatedTerms?: unknown };
  const merged = mergeGeneratedTerms(
    seedKeywords,
    asStringArray(value.strictTerms),
    asStringArray(value.relatedTerms),
  );
  return {
    ...merged,
    roots: expandPatrolKeywordsLocally(seedKeywords).roots,
    source: "AI",
    aiUsed: true,
    aiStatus: "OK",
    aiInvocationCount: result.attemptCount,
  };
}

export class PatrolKeywordExpansionError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "PatrolKeywordExpansionError";
  }
}

export interface PersistedPatrolKeywordExpansion extends PatrolKeywordExpansionResult {
  sourceId: string;
  persisted: boolean;
  skippedCustomized: boolean;
}

/**
 * Persistence seam S4 calls after creating a source or when the user
 * explicitly regenerates terms. A locked list is returned unchanged unless
 * forceRegenerate is true; generation writes only PatrolSource term fields.
 */
export async function expandAndPersistPatrolKeywords(
  input: {
    userId: string;
    sourceId: string;
    expectedSeeds?: string;
    forceRegenerate?: boolean;
    operationId?: string;
    signal?: AbortSignal;
  },
  deps: ExpandPatrolKeywordsDeps & { dbClient?: PrismaClient } = {},
): Promise<PersistedPatrolKeywordExpansion> {
  const db = deps.dbClient ?? prisma;
  const source = await db.patrolSource.findFirst({
    where: { id: input.sourceId, userId: input.userId },
    select: {
      id: true,
      seedKeywordsJson: true,
      strictTermsJson: true,
      relatedTermsJson: true,
      termsCustomized: true,
    },
  });
  if (!source) {
    throw new PatrolKeywordExpansionError("PATROL_SOURCE_NOT_FOUND", "Patrol source not found");
  }

  if (input.expectedSeeds !== undefined && source.seedKeywordsJson !== input.expectedSeeds) {
    return { ...localExpansionResult([], "FAILED", 0, "STALE_SOURCE"), sourceId: source.id, persisted: false, skippedCustomized: false };
  }
  const seedKeywords = parsePatrolStringArray(source.seedKeywordsJson);
  const expansion = await expandPatrolKeywords({
    userId: input.userId,
    seedKeywords,
    existingTerms: {
      strictTerms: parsePatrolStringArray(source.strictTermsJson),
      relatedTerms: parsePatrolStringArray(source.relatedTermsJson),
    },
    termsCustomized: source.termsCustomized,
    forceRegenerate: input.forceRegenerate,
    operationId: input.operationId,
    signal: input.signal,
  }, deps);

  if (expansion.source === "CUSTOMIZED") {
    return {
      ...expansion,
      sourceId: source.id,
      persisted: false,
      skippedCustomized: true,
    };
  }

  const updated = await db.patrolSource.updateMany({
    where: {
      id: source.id,
      userId: input.userId,
      seedKeywordsJson: source.seedKeywordsJson,
      termsCustomized: source.termsCustomized,
      strictTermsJson: source.strictTermsJson,
      relatedTermsJson: source.relatedTermsJson,
    },
    data: {
      strictTermsJson: serializePatrolStringArray(expansion.strictTerms),
      relatedTermsJson: serializePatrolStringArray(expansion.relatedTerms),
      termsCustomized: false,
    },
  });
  return {
    ...expansion,
    sourceId: source.id,
    persisted: updated.count === 1,
    skippedCustomized: false,
  };
}
