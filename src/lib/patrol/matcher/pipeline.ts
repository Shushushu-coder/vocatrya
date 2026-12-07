import "server-only";
import type { PrismaClient } from "@prisma/client";
import prisma from "@/lib/db";
import {
  fetchPatrolPostings,
  PATROL_FETCHER,
  fetchFailure,
  type PatrolAdapterKind,
  type PatrolFetchOptions,
  type PatrolFetchResult,
  type PatrolPostingCandidate,
} from "../fetcher";
import {
  PATROL_ADAPTER_KINDS,
  type PatrolRunStatus,
} from "../fetcher/types";
import {
  PATROL_MATCH,
  type PatrolEvaluationResult,
  type PatrolStructuredExecutor,
} from "./types";
import { evaluatePatrolCandidates } from "./match";
import { parsePatrolStringArray } from "./terms";
import { sanitizePatrolText } from "./text";

export class PatrolPipelineError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "PatrolPipelineError";
  }
}

export interface PatrolCreatedPostingSummary {
  id: string;
  fingerprint: string;
  title: string;
  postingUrl: string;
  matchTier: string;
  matchedTerm: string;
}

export interface PatrolMatchPipelineSummary {
  status: PatrolRunStatus;
  sourceId: string;
  baseline: boolean;
  fetchedTotal: number;
  candidateCount: number;
  newCandidateCount: number;
  eligibleCandidateCount: number;
  duplicateInBatchCount: number;
  locationRejectedCount: number;
  literalStrictCount: number;
  literalRelatedCount: number;
  reviewedRelatedCount: number;
  createdCount: number;
  createdPostings: PatrolCreatedPostingSummary[];
  seenFingerprintCount: number;
  fingerprintPrunedCount: number;
  review: PatrolEvaluationResult["review"];
  adapterKind?: string;
  tier?: 1 | 2 | 3;
  errorCode?: string;
}

export interface ProcessPatrolSourceCandidatesInput {
  userId: string;
  sourceId: string;
  candidates: readonly PatrolPostingCandidate[];
  fetchMeta: {
    adapterKind: Exclude<PatrolAdapterKind, "AUTO">;
    tier: 1 | 2 | 3;
    finalUrl: string;
    foundTotal: number;
  };
  now?: Date;
  operationId?: string;
  signal?: AbortSignal;
}

export interface PatrolPipelineDeps {
  dbClient?: PrismaClient;
  executeStructured?: PatrolStructuredExecutor;
}

function adapterKindOrAuto(value: string): PatrolAdapterKind {
  return (PATROL_ADAPTER_KINDS as readonly string[]).includes(value)
    ? (value as PatrolAdapterKind)
    : "AUTO";
}

function nullableText(value: string | undefined, maxLength: number): string | null {
  const cleaned = sanitizePatrolText(value, maxLength);
  return cleaned.length > 0 ? cleaned : null;
}

async function requirePatrolSource(db: PrismaClient, userId: string, sourceId: string) {
  const source = await db.patrolSource.findFirst({
    where: { id: sourceId, userId },
  });
  if (!source) {
    throw new PatrolPipelineError("PATROL_SOURCE_NOT_FOUND", "Patrol source not found");
  }
  return source;
}

/**
 * Persistence/write seam for an already successful fetch. Evaluation happens
 * before the write transaction so a RELATED review never holds the SQLite
 * transaction open; the transaction itself owns seen-cursor upserts, capped
 * NEW posting creation, source state, and the 2000-fingerprint prune.
 */
export async function processPatrolSourceCandidates(
  input: ProcessPatrolSourceCandidatesInput,
  deps: PatrolPipelineDeps = {},
): Promise<PatrolMatchPipelineSummary> {
  const db = deps.dbClient ?? prisma;
  const now = input.now ?? new Date();
  const source = await requirePatrolSource(db, input.userId, input.sourceId);
  const baseline = source.baselineInitializedAt === null;
  const seedKeywords = parsePatrolStringArray(source.seedKeywordsJson);
  const strictTerms = parsePatrolStringArray(source.strictTermsJson);
  const relatedTerms = parsePatrolStringArray(source.relatedTermsJson);
  const locations = parsePatrolStringArray(source.locationsJson);
  const matchMode = source.matchMode === "STRICT" ? "STRICT" : "RELATED";
  const candidates = input.candidates.slice(0, PATROL_FETCHER.MAX_POSTINGS);

  const seenRows = await db.patrolSeenFingerprint.findMany({
    where: { sourceId: source.id },
    select: { fingerprint: true },
  });
  const postingRows = await db.patrolDiscoveredPosting.findMany({
    where: { sourceId: source.id },
    select: { fingerprint: true },
  });

  const evaluation = await evaluatePatrolCandidates({
    userId: input.userId,
    candidates,
    seedKeywords,
    strictTerms,
    relatedTerms,
    matchMode,
    locations,
    baseline,
    existingSeenFingerprints: seenRows.map((row) => row.fingerprint),
    existingPostingFingerprints: postingRows.map((row) => row.fingerprint),
    operationId: input.operationId,
    signal: input.signal,
  }, { executeStructured: deps.executeStructured });

  const persisted = await db.$transaction(async (tx) => {
    const txSeenRows = await tx.patrolSeenFingerprint.findMany({
      where: { sourceId: source.id },
      select: { fingerprint: true },
    });
    const txPostingRows = await tx.patrolDiscoveredPosting.findMany({
      where: { sourceId: source.id },
      select: { fingerprint: true },
    });
    const postingsNow = new Set(txPostingRows.map((row) => row.fingerprint));
    const seenBeforeWrite = new Set(txSeenRows.map((row) => row.fingerprint));

    const matchedEntries = evaluation.entries.filter((entry) => entry.hit !== null && entry.eligible);
    const createCap = baseline ? PATROL_MATCH.BASELINE_NEW_LIMIT : Number.POSITIVE_INFINITY;
    const entriesToCreate = matchedEntries
      .filter((entry) =>
        !postingsNow.has(entry.fingerprint) &&
        (baseline || !seenBeforeWrite.has(entry.fingerprint)),
      )
      .slice(0, createCap);

    for (const entry of evaluation.entries) {
      await tx.patrolSeenFingerprint.upsert({
        where: { sourceId_fingerprint: { sourceId: source.id, fingerprint: entry.fingerprint } },
        create: {
          userId: input.userId,
          sourceId: source.id,
          fingerprint: entry.fingerprint,
          firstSeenAt: now,
          lastSeenAt: now,
        },
        update: { lastSeenAt: now },
      });
    }

    const created: PatrolCreatedPostingSummary[] = [];
    const createdFingerprints = new Set<string>();
    for (const entry of entriesToCreate) {
      if (!entry.hit || createdFingerprints.has(entry.fingerprint)) continue;
      createdFingerprints.add(entry.fingerprint);
      const row = await tx.patrolDiscoveredPosting.create({
        data: {
          userId: input.userId,
          sourceId: source.id,
          fingerprint: entry.fingerprint,
          title: sanitizePatrolText(entry.candidate.title, 240) || "Untitled posting",
          postingUrl: sanitizePatrolText(entry.candidate.url, 1_000),
          locationText: nullableText(entry.candidate.locationText, 160),
          departmentText: nullableText(entry.candidate.departmentText, 160),
          publishedText: nullableText(entry.candidate.publishedText, 120),
          matchTier: entry.hit.tier,
          matchedTerm: sanitizePatrolText(entry.hit.matchedTerm, PATROL_MATCH.MAX_TERM_LENGTH) || entry.hit.tier,
          status: "NEW",
          discoveredAt: now,
        },
        select: {
          id: true,
          fingerprint: true,
          title: true,
          postingUrl: true,
          matchTier: true,
          matchedTerm: true,
        },
      });
      created.push(row);
    }

    const seenBeforePrune = await tx.patrolSeenFingerprint.count({
      where: { sourceId: source.id },
    });
    let fingerprintPrunedCount = 0;
    if (seenBeforePrune > PATROL_MATCH.SEEN_FINGERPRINT_LIMIT) {
      const excess = await tx.patrolSeenFingerprint.findMany({
        where: { sourceId: source.id },
        orderBy: [{ lastSeenAt: "asc" }, { id: "asc" }],
        take: seenBeforePrune - PATROL_MATCH.SEEN_FINGERPRINT_LIMIT,
        select: { id: true },
      });
      const deleted = await tx.patrolSeenFingerprint.deleteMany({
        where: { id: { in: excess.map((row) => row.id) } },
      });
      fingerprintPrunedCount = deleted.count;
    }

    await tx.patrolSource.update({
      where: { id: source.id },
      data: {
        adapterKind: input.fetchMeta.adapterKind,
        baselineInitializedAt: source.baselineInitializedAt ?? now,
        lastCheckedAt: now,
        lastSuccessAt: now,
        lastRunStatus: "OK",
        lastErrorCode: null,
        lastFoundTotal: input.fetchMeta.foundTotal,
      },
    });

    return {
      created,
      fingerprintPrunedCount,
      seenFingerprintCount: seenBeforePrune - fingerprintPrunedCount,
    };
  });

  return {
    status: "OK",
    sourceId: source.id,
    baseline,
    fetchedTotal: input.fetchMeta.foundTotal,
    candidateCount: evaluation.entries.length,
    newCandidateCount: evaluation.newCandidateCount,
    eligibleCandidateCount: evaluation.eligibleCandidateCount,
    duplicateInBatchCount: evaluation.duplicateInBatchCount,
    locationRejectedCount: evaluation.locationRejectedCount,
    literalStrictCount: evaluation.literalStrictCount,
    literalRelatedCount: evaluation.literalRelatedCount,
    reviewedRelatedCount: evaluation.reviewedRelatedCount,
    createdCount: persisted.created.length,
    createdPostings: persisted.created,
    seenFingerprintCount: persisted.seenFingerprintCount,
    fingerprintPrunedCount: persisted.fingerprintPrunedCount,
    review: evaluation.review,
    adapterKind: input.fetchMeta.adapterKind,
    tier: input.fetchMeta.tier,
  };
}

function failureErrorCode(result: Exclude<PatrolFetchResult, { ok: true }>): string {
  if (result.status === "MANUAL_CHECK_REQUIRED") {
    return String(result.reason ?? result.code);
  }
  return result.code;
}

async function persistFetchFailure(
  db: PrismaClient,
  input: { userId: string; sourceId: string; now: Date },
  result: Exclude<PatrolFetchResult, { ok: true }>,
): Promise<PatrolMatchPipelineSummary> {
  const errorCode = failureErrorCode(result);
  await db.patrolSource.update({
    where: { id: input.sourceId },
    data: {
      ...(result.adapterKind ? { adapterKind: result.adapterKind } : {}),
      lastCheckedAt: input.now,
      lastRunStatus: result.status,
      lastErrorCode: errorCode,
    },
  });
  return {
    status: result.status,
    sourceId: input.sourceId,
    baseline: false,
    fetchedTotal: 0,
    candidateCount: 0,
    newCandidateCount: 0,
    eligibleCandidateCount: 0,
    duplicateInBatchCount: 0,
    locationRejectedCount: 0,
    literalStrictCount: 0,
    literalRelatedCount: 0,
    reviewedRelatedCount: 0,
    createdCount: 0,
    createdPostings: [],
    seenFingerprintCount: 0,
    fingerprintPrunedCount: 0,
    review: {
      attempted: false,
      operationCount: 0,
      aiInvocationCount: 0,
      candidateCount: 0,
      selectedCount: 0,
      skippedReason: "NO_CANDIDATES",
    },
    ...(result.adapterKind ? { adapterKind: result.adapterKind } : {}),
    errorCode,
  };
}

export interface RunPatrolSourceInspectionInput {
  userId: string;
  sourceId: string;
  now?: Date;
  fetchOptions?: PatrolFetchOptions;
  operationId?: string;
  signal?: AbortSignal;
}

export interface RunPatrolSourceInspectionDeps extends PatrolPipelineDeps {
  fetchPostings?: typeof fetchPatrolPostings;
}

/** S4-facing orchestration seam: load source → safe fetch → incremental match → isolated SQLite persistence. */
export async function runPatrolSourceInspection(
  input: RunPatrolSourceInspectionInput,
  deps: RunPatrolSourceInspectionDeps = {},
): Promise<PatrolMatchPipelineSummary> {
  const db = deps.dbClient ?? prisma;
  const now = input.now ?? new Date();
  const source = await requirePatrolSource(db, input.userId, input.sourceId);
  const fetchPostings = deps.fetchPostings ?? fetchPatrolPostings;
  let result: PatrolFetchResult;
  try {
    result = await fetchPostings({
      listUrl: source.listUrl,
      adapterKind: adapterKindOrAuto(source.adapterKind),
    }, {
      ...input.fetchOptions,
      signal: input.signal ?? input.fetchOptions?.signal,
    });
  } catch {
    result = fetchFailure("FETCH_FAILED", { finalUrl: source.listUrl });
  }

  if (!result.ok) {
    return persistFetchFailure(db, { userId: input.userId, sourceId: source.id, now }, result);
  }

  return processPatrolSourceCandidates({
    userId: input.userId,
    sourceId: source.id,
    candidates: result.postings,
    fetchMeta: {
      adapterKind: result.adapterKind,
      tier: result.tier,
      finalUrl: result.finalUrl,
      foundTotal: result.foundTotal,
    },
    now,
    operationId: input.operationId,
    signal: input.signal,
  }, deps);
}
