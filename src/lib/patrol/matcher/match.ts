import { randomUUID } from "node:crypto";
import { executeStructuredForAssignment } from "@/lib/ai/structured-execution";
import type { StructuredOutputSchema } from "@/lib/ai/structured-output";
import type { PatrolPostingCandidate } from "../fetcher/types";
import {
  PATROL_MATCH,
  type PatrolEvaluationEntry,
  type PatrolEvaluationResult,
  type PatrolMatchHit,
  type PatrolMatchMode,
  type PatrolStructuredExecutor,
} from "./types";
import { computePatrolFingerprint } from "./fingerprint";
import { passesPatrolLocationFilter } from "./location";
import { extractPatrolCoreRoots } from "./localDictionary";
import {
  cleanPatrolTerm,
  compactPatrolText,
  dedupePatrolTerms,
  sanitizePatrolText,
} from "./text";

export const PATROL_TITLE_REVIEW_SCHEMA_NAME = "vocatrya_patrol_title_review_v1";
export const PATROL_TITLE_REVIEW_SCHEMA: StructuredOutputSchema = {
  type: "object",
  properties: {
    relatedIndexes: {
      type: "array",
      items: { type: "integer", minimum: 0, maximum: PATROL_MATCH.RELATED_REVIEW_LIMIT - 1 },
      maxItems: PATROL_MATCH.RELATED_REVIEW_LIMIT,
    },
  },
  required: ["relatedIndexes"],
  additionalProperties: false,
};

function bySpecificity(terms: readonly string[]): string[] {
  return dedupePatrolTerms(terms).sort(
    (a, b) => compactPatrolText(b).length - compactPatrolText(a).length,
  );
}

/** Literal title matcher. STRICT mode intentionally never consults relatedTerms. */
export function matchPatrolTitleLiteral(
  title: string,
  input: {
    strictTerms: readonly string[];
    relatedTerms?: readonly string[];
    matchMode: PatrolMatchMode;
  },
): PatrolMatchHit | null {
  const titleKey = compactPatrolText(title);
  if (!titleKey) return null;
  for (const term of bySpecificity(input.strictTerms)) {
    const termKey = compactPatrolText(term);
    if (termKey && titleKey.includes(termKey)) {
      return { tier: "STRICT", matchedTerm: cleanPatrolTerm(term, PATROL_MATCH.MAX_TERM_LENGTH), via: "LITERAL" };
    }
  }
  if (input.matchMode === "STRICT") return null;
  for (const term of bySpecificity(input.relatedTerms ?? [])) {
    const termKey = compactPatrolText(term);
    if (termKey && titleKey.includes(termKey)) {
      return { tier: "RELATED", matchedTerm: cleanPatrolTerm(term, PATROL_MATCH.MAX_TERM_LENGTH), via: "LITERAL" };
    }
  }
  return null;
}

export interface EvaluatePatrolCandidatesInput {
  userId?: string;
  candidates: readonly PatrolPostingCandidate[];
  seedKeywords: readonly string[];
  strictTerms: readonly string[];
  relatedTerms: readonly string[];
  matchMode: PatrolMatchMode;
  locations?: readonly string[];
  baseline: boolean;
  existingSeenFingerprints?: Iterable<string>;
  existingPostingFingerprints?: Iterable<string>;
  coreRoots?: readonly string[];
  enableAiReview?: boolean;
  operationId?: string;
  signal?: AbortSignal;
}

export interface EvaluatePatrolCandidatesDeps {
  executeStructured?: PatrolStructuredExecutor;
}

function containsCoreRoot(title: string, roots: readonly string[]): boolean {
  const titleKey = compactPatrolText(title);
  if (!titleKey) return false;
  return roots.some((root) => {
    const rootKey = compactPatrolText(root);
    return rootKey.length >= 2 && titleKey.includes(rootKey);
  });
}

function firstContainedRoot(title: string, roots: readonly string[]): string | null {
  const titleKey = compactPatrolText(title);
  for (const root of roots) {
    const rootKey = compactPatrolText(root);
    if (rootKey.length >= 2 && titleKey.includes(rootKey)) return root;
  }
  return null;
}

function buildTitleReviewPrompt(
  seedKeywords: readonly string[],
  titles: readonly { index: number; title: string }[],
): string {
  return [
    "你是中文招聘岗位标题复核器。判断下列标题是否与用户目标岗位方向强相邻、值得求职者一并关注。",
    "只根据标题判断；宁可漏掉边缘标题，也不要把无关职能标为相关。",
    "输入不包含也不允许推断任何简历、个人资料、链接、公司正文或职位描述。",
    `targetSeedKeywords: ${JSON.stringify(seedKeywords)}`,
    `titles: ${JSON.stringify(titles)}`,
  ].join("\n");
}

function asIndexArray(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is number => Number.isInteger(entry));
}

/**
 * Incremental candidate evaluation. Literal matching is always local; the
 * optional RELATED review is one merged structured operation per source run,
 * capped at 15 title/index pairs and skipped cleanly when AI is absent.
 */
export async function evaluatePatrolCandidates(
  input: EvaluatePatrolCandidatesInput,
  deps: EvaluatePatrolCandidatesDeps = {},
): Promise<PatrolEvaluationResult> {
  const seenBefore = new Set(input.existingSeenFingerprints ?? []);
  const postingsBefore = new Set(input.existingPostingFingerprints ?? []);
  const batchFingerprints = new Set<string>();
  const entries: PatrolEvaluationEntry[] = [];
  let duplicateInBatchCount = 0;

  const strictTerms = dedupePatrolTerms(input.strictTerms, PATROL_MATCH.STRICT_TERMS_LIMIT);
  const relatedTerms = dedupePatrolTerms(input.relatedTerms, PATROL_MATCH.RELATED_TERMS_LIMIT);
  const seeds = dedupePatrolTerms(input.seedKeywords, PATROL_MATCH.STRICT_TERMS_LIMIT);
  const effectiveStrict = strictTerms.length > 0 ? strictTerms : seeds;

  for (const candidate of input.candidates) {
    const fingerprint = computePatrolFingerprint(candidate);
    if (batchFingerprints.has(fingerprint)) {
      duplicateInBatchCount += 1;
      continue;
    }
    batchFingerprints.add(fingerprint);

    const wasSeen = seenBefore.has(fingerprint);
    const alreadyRecorded = postingsBefore.has(fingerprint);
    const eligible = input.baseline
      ? !alreadyRecorded
      : !wasSeen && !alreadyRecorded;
    const locationAllowed = eligible
      ? passesPatrolLocationFilter(candidate.locationText, input.locations ?? [])
      : false;
    const hit = eligible && locationAllowed
      ? matchPatrolTitleLiteral(candidate.title, {
          strictTerms: effectiveStrict,
          relatedTerms,
          matchMode: input.matchMode,
        })
      : null;

    entries.push({
      candidate,
      fingerprint,
      wasSeen,
      alreadyRecorded,
      eligible,
      locationAllowed,
      hit,
    });
  }

  const review: PatrolEvaluationResult["review"] = {
    attempted: false,
    operationCount: 0,
    aiInvocationCount: 0,
    candidateCount: 0,
    selectedCount: 0,
  };

  if (input.matchMode === "STRICT") {
    review.skippedReason = "STRICT_MODE";
  } else if (input.enableAiReview === false) {
    review.skippedReason = "DISABLED";
  } else {
    const roots = dedupePatrolTerms(input.coreRoots ?? extractPatrolCoreRoots(seeds), 8);
    const reviewEntries = entries
      .filter((entry) =>
        entry.eligible &&
        entry.locationAllowed &&
        !entry.hit &&
        containsCoreRoot(entry.candidate.title, roots),
      )
      .slice(0, PATROL_MATCH.RELATED_REVIEW_LIMIT);

    if (reviewEntries.length === 0 || !input.userId) {
      review.skippedReason = "NO_CANDIDATES";
    } else {
      const payload = reviewEntries.map((entry, index) => ({
        index,
        title: sanitizePatrolText(entry.candidate.title, PATROL_MATCH.MAX_TITLE_PROMPT_LENGTH),
      }));
      review.attempted = true;
      review.operationCount = 1;
      review.candidateCount = payload.length;
      const executeStructured = deps.executeStructured ?? executeStructuredForAssignment;
      try {
        const result = await executeStructured({
          userId: input.userId,
          purpose: "JOB_PATROL",
          prompt: buildTitleReviewPrompt(seeds, payload),
          schema: PATROL_TITLE_REVIEW_SCHEMA,
          schemaName: PATROL_TITLE_REVIEW_SCHEMA_NAME,
          operationId: input.operationId ?? `patrol-title-review-${randomUUID()}`,
          signal: input.signal,
        });
        if (result.status === "OK") {
          review.aiInvocationCount = result.attemptCount;
          const value = result.value as { relatedIndexes?: unknown };
          const selected = new Set(asIndexArray(value.relatedIndexes));
          for (const index of selected) {
            if (index < 0 || index >= reviewEntries.length) continue;
            const entry = reviewEntries[index];
            const root = firstContainedRoot(entry.candidate.title, roots);
            entry.hit = {
              tier: "RELATED",
              matchedTerm: cleanPatrolTerm(
                root ? `AI 复核：${root}` : "AI 标题复核",
                PATROL_MATCH.MAX_TERM_LENGTH,
              ),
              via: "AI_REVIEW",
            };
          }
          review.selectedCount = reviewEntries.filter((entry) => entry.hit?.via === "AI_REVIEW").length;
        } else if (result.status === "NOT_CONFIGURED") {
          review.skippedReason = "NOT_CONFIGURED";
        } else {
          review.aiInvocationCount = result.attempts.length;
          review.skippedReason = "FAILED";
          review.errorCode = result.code;
        }
      } catch {
        review.skippedReason = "FAILED";
        review.errorCode = "AI_EXECUTION_FAILED";
      }
    }
  }

  const matched = entries.filter((entry) => entry.hit !== null);
  return {
    entries,
    matched,
    baseline: input.baseline,
    duplicateInBatchCount,
    newCandidateCount: entries.filter((entry) => !entry.wasSeen && !entry.alreadyRecorded).length,
    eligibleCandidateCount: entries.filter((entry) => entry.eligible).length,
    locationRejectedCount: entries.filter((entry) => entry.eligible && !entry.locationAllowed).length,
    literalStrictCount: entries.filter((entry) => entry.hit?.via === "LITERAL" && entry.hit.tier === "STRICT").length,
    literalRelatedCount: entries.filter((entry) => entry.hit?.via === "LITERAL" && entry.hit.tier === "RELATED").length,
    reviewedRelatedCount: entries.filter((entry) => entry.hit?.via === "AI_REVIEW").length,
    review,
  };
}
