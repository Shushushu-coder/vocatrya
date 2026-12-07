import type { PatrolPostingCandidate } from "../fetcher/types";

export const PATROL_MATCH = {
  STRICT_TERMS_LIMIT: 8,
  RELATED_TERMS_LIMIT: 15,
  BASELINE_NEW_LIMIT: 30,
  RELATED_REVIEW_LIMIT: 15,
  SEEN_FINGERPRINT_LIMIT: 2_000,
  MAX_TERM_LENGTH: 80,
  MAX_TITLE_PROMPT_LENGTH: 120,
} as const;

export type PatrolMatchMode = "STRICT" | "RELATED";
export type PatrolMatchTier = "STRICT" | "RELATED";
export type PatrolMatchVia = "LITERAL" | "AI_REVIEW";

export interface PatrolTermSets {
  strictTerms: string[];
  relatedTerms: string[];
}

export interface PatrolMatchHit {
  tier: PatrolMatchTier;
  matchedTerm: string;
  via: PatrolMatchVia;
}

export interface PatrolEvaluationEntry {
  candidate: PatrolPostingCandidate;
  fingerprint: string;
  /** Already present in PatrolSeenFingerprint before this run. */
  wasSeen: boolean;
  /** Already present in PatrolDiscoveredPosting in any decision state. */
  alreadyRecorded: boolean;
  /** Baseline runs evaluate the current page once; later runs evaluate only unseen fingerprints. */
  eligible: boolean;
  locationAllowed: boolean;
  hit: PatrolMatchHit | null;
}

export interface PatrolTitleReviewSummary {
  attempted: boolean;
  /** Structured review operations issued for this source run — never more than one. */
  operationCount: number;
  /** Actual model attempts inside the structured execution seam (0 when AI is absent). */
  aiInvocationCount: number;
  candidateCount: number;
  selectedCount: number;
  skippedReason?: "STRICT_MODE" | "NO_CANDIDATES" | "NOT_CONFIGURED" | "FAILED" | "DISABLED";
  errorCode?: string;
}

export interface PatrolEvaluationResult {
  entries: PatrolEvaluationEntry[];
  matched: PatrolEvaluationEntry[];
  baseline: boolean;
  duplicateInBatchCount: number;
  newCandidateCount: number;
  eligibleCandidateCount: number;
  locationRejectedCount: number;
  literalStrictCount: number;
  literalRelatedCount: number;
  reviewedRelatedCount: number;
  review: PatrolTitleReviewSummary;
}

export type PatrolStructuredExecutor = typeof import("@/lib/ai/structured-execution").executeStructuredForAssignment;
