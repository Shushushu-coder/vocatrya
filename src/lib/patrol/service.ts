import "server-only";

import { randomUUID } from "node:crypto";
import type { Prisma, PrismaClient } from "@prisma/client";
import { z } from "zod";
import prisma from "@/lib/db";
import { normalizeJobUrl } from "@/lib/scraper/utils";
import {
  createAgentOpportunityInTransaction,
  type CreateAgentOpportunityResult,
} from "@/lib/career/createAgentOpportunity";
import { canMutateJobsSurface, type FreshSurfaceRuntimeInput } from "@/lib/career/freshSurfacePolicy";
import { resolveCareerRuntimeMode } from "@/lib/career/runtimeMode";
import {
  expandPatrolKeywords,
  expandAndPersistPatrolKeywords,
  type PatrolKeywordExpansionResult,
} from "./matcher/keywordExpansion";
import {
  runPatrolSourceInspection,
  type PatrolMatchPipelineSummary,
  type RunPatrolSourceInspectionDeps,
  type RunPatrolSourceInspectionInput,
} from "./matcher/pipeline";
import { expandPatrolKeywordsLocally } from "./matcher/localDictionary";
import { PATROL_MATCH, type PatrolMatchMode, type PatrolStructuredExecutor } from "./matcher/types";
import { dedupePatrolTerms, sanitizePatrolText } from "./matcher/text";
import { parsePatrolStringArray, serializePatrolStringArray } from "./matcher/terms";
import { extractStaticHtmlPostings } from "./fetcher/extract";
import { safeFetchPatrolUrl } from "./fetcher/http";
import type { PatrolRunStatus } from "./fetcher/types";

export const PATROL_AUTO_CHECK_INTERVAL_MS = 12 * 60 * 60 * 1000;
export const PATROL_MANUAL_REFRESH_COOLDOWN_MS = 30_000;
export const PATROL_GLOBAL_SOURCE_CONCURRENCY = 2;
export const PATROL_POSTINGS_PAGE_LIMIT = 300;

export class PatrolServiceError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "PatrolServiceError";
  }
}

const termArraySchema = (maxItems: number, maxLength: number) =>
  z.array(z.string().trim().min(1).max(maxLength)).max(maxItems);

const createPatrolSourceSchema = z
  .object({
    companyName: z.string().trim().min(1).max(120),
    listUrl: z.string().trim().min(1).max(1_000),
    seedKeywords: termArraySchema(PATROL_MATCH.STRICT_TERMS_LIMIT, PATROL_MATCH.MAX_TERM_LENGTH).min(1),
    matchMode: z.enum(["STRICT", "RELATED"]).optional(),
    strictTerms: termArraySchema(PATROL_MATCH.STRICT_TERMS_LIMIT, PATROL_MATCH.MAX_TERM_LENGTH).optional(),
    relatedTerms: termArraySchema(PATROL_MATCH.RELATED_TERMS_LIMIT, PATROL_MATCH.MAX_TERM_LENGTH).optional(),
    termsCustomized: z.boolean().optional(),
    locations: termArraySchema(12, 40).optional(),
  })
  .strict();

const updatePatrolSourceSchema = z
  .object({
    companyName: z.string().trim().min(1).max(120).optional(),
    listUrl: z.string().trim().min(1).max(1_000).optional(),
    seedKeywords: termArraySchema(PATROL_MATCH.STRICT_TERMS_LIMIT, PATROL_MATCH.MAX_TERM_LENGTH).min(1).optional(),
    matchMode: z.enum(["STRICT", "RELATED"]).optional(),
    strictTerms: termArraySchema(PATROL_MATCH.STRICT_TERMS_LIMIT, PATROL_MATCH.MAX_TERM_LENGTH).optional(),
    relatedTerms: termArraySchema(PATROL_MATCH.RELATED_TERMS_LIMIT, PATROL_MATCH.MAX_TERM_LENGTH).optional(),
    termsCustomized: z.boolean().optional(),
    locations: termArraySchema(12, 40).optional(),
  })
  .strict();

export type CreatePatrolSourceInput = z.input<typeof createPatrolSourceSchema>;
export type UpdatePatrolSourceInput = z.input<typeof updatePatrolSourceSchema>;

export interface PatrolSourceDTO {
  id: string;
  companyName: string;
  listUrl: string;
  normalizedListUrl: string;
  adapterKind: string;
  seedKeywords: string[];
  matchMode: PatrolMatchMode;
  strictTerms: string[];
  relatedTerms: string[];
  termsCustomized: boolean;
  locations: string[];
  isEnabled: boolean;
  baselineInitializedAt: string | null;
  lastCheckedAt: string | null;
  lastSuccessAt: string | null;
  lastRunStatus: string;
  lastErrorCode: string | null;
  lastFoundTotal: number;
  createdAt: string;
  updatedAt: string;
  newCount: number;
}

export interface PatrolPostingDTO {
  id: string;
  sourceId: string;
  fingerprint: string;
  title: string;
  postingUrl: string;
  locationText: string | null;
  departmentText: string | null;
  publishedText: string | null;
  matchTier: string;
  matchedTerm: string;
  status: "NEW" | "ACCEPTED" | "DISMISSED" | string;
  acceptedJobOpportunityId: string | null;
  discoveredAt: string;
  decidedAt: string | null;
  sourceCompanyName: string;
  sourceListUrl: string;
}

export interface PatrolDashboardData {
  sources: PatrolSourceDTO[];
  postings: PatrolPostingDTO[];
  counts: {
    NEW: number;
    ACCEPTED: number;
    DISMISSED: number;
  };
}

export interface PatrolSourceMutationResult {
  source: PatrolSourceDTO;
  expansion: PatrolKeywordExpansionResult | null;
}

export interface PatrolProbeResult {
  url: string;
  finalUrl: string;
  pageTitle: string | null;
  suggestedCompanyName: string | null;
}

type PatrolSourceRow = {
  id: string;
  companyName: string;
  listUrl: string;
  normalizedListUrl: string;
  adapterKind: string;
  seedKeywordsJson: string;
  matchMode: string;
  strictTermsJson: string;
  relatedTermsJson: string;
  termsCustomized: boolean;
  locationsJson: string;
  isEnabled: boolean;
  baselineInitializedAt: Date | null;
  lastCheckedAt: Date | null;
  lastSuccessAt: Date | null;
  lastRunStatus: string;
  lastErrorCode: string | null;
  lastFoundTotal: number;
  createdAt: Date;
  updatedAt: Date;
};

type PatrolPostingRow = {
  id: string;
  sourceId: string;
  fingerprint: string;
  title: string;
  postingUrl: string;
  locationText: string | null;
  departmentText: string | null;
  publishedText: string | null;
  matchTier: string;
  matchedTerm: string;
  status: string;
  acceptedJobOpportunityId: string | null;
  discoveredAt: Date;
  decidedAt: Date | null;
  source: {
    companyName: string;
    listUrl: string;
  };
};

const patrolSourceSelect = {
  id: true,
  companyName: true,
  listUrl: true,
  normalizedListUrl: true,
  adapterKind: true,
  seedKeywordsJson: true,
  matchMode: true,
  strictTermsJson: true,
  relatedTermsJson: true,
  termsCustomized: true,
  locationsJson: true,
  isEnabled: true,
  baselineInitializedAt: true,
  lastCheckedAt: true,
  lastSuccessAt: true,
  lastRunStatus: true,
  lastErrorCode: true,
  lastFoundTotal: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.PatrolSourceSelect;

const patrolPostingSelect = {
  id: true,
  sourceId: true,
  fingerprint: true,
  title: true,
  postingUrl: true,
  locationText: true,
  departmentText: true,
  publishedText: true,
  matchTier: true,
  matchedTerm: true,
  status: true,
  acceptedJobOpportunityId: true,
  discoveredAt: true,
  decidedAt: true,
  source: {
    select: {
      companyName: true,
      listUrl: true,
    },
  },
} satisfies Prisma.PatrolDiscoveredPostingSelect;

export interface PatrolServiceDeps {
  afterCreate?: (work: () => Promise<void>) => void;
  dbClient?: PrismaClient;
  executeStructured?: PatrolStructuredExecutor;
  runInspection?: (
    input: RunPatrolSourceInspectionInput,
    deps?: RunPatrolSourceInspectionDeps,
  ) => Promise<PatrolMatchPipelineSummary>;
  fetchUrl?: typeof safeFetchPatrolUrl;
  resolveRuntime?: () => Promise<FreshSurfaceRuntimeInput>;
  now?: () => Date;
}

function dbOf(deps: PatrolServiceDeps): PrismaClient {
  return deps.dbClient ?? prisma;
}

function nowOf(deps: PatrolServiceDeps): Date {
  return deps.now?.() ?? new Date();
}

function iso(value: Date | null): string | null {
  return value ? value.toISOString() : null;
}

function mapSource(row: PatrolSourceRow, newCount = 0): PatrolSourceDTO {
  return {
    id: row.id,
    companyName: row.companyName,
    listUrl: row.listUrl,
    normalizedListUrl: row.normalizedListUrl,
    adapterKind: row.adapterKind,
    seedKeywords: parsePatrolStringArray(row.seedKeywordsJson),
    matchMode: row.matchMode === "STRICT" ? "STRICT" : "RELATED",
    strictTerms: parsePatrolStringArray(row.strictTermsJson),
    relatedTerms: parsePatrolStringArray(row.relatedTermsJson),
    termsCustomized: row.termsCustomized,
    locations: parsePatrolStringArray(row.locationsJson),
    isEnabled: row.isEnabled,
    baselineInitializedAt: iso(row.baselineInitializedAt),
    lastCheckedAt: iso(row.lastCheckedAt),
    lastSuccessAt: iso(row.lastSuccessAt),
    lastRunStatus: row.lastRunStatus,
    lastErrorCode: row.lastErrorCode,
    lastFoundTotal: row.lastFoundTotal,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    newCount,
  };
}

function mapPosting(row: PatrolPostingRow): PatrolPostingDTO {
  return {
    id: row.id,
    sourceId: row.sourceId,
    fingerprint: row.fingerprint,
    title: row.title,
    postingUrl: row.postingUrl,
    locationText: row.locationText,
    departmentText: row.departmentText,
    publishedText: row.publishedText,
    matchTier: row.matchTier,
    matchedTerm: row.matchedTerm,
    status: row.status,
    acceptedJobOpportunityId: row.acceptedJobOpportunityId,
    discoveredAt: row.discoveredAt.toISOString(),
    decidedAt: iso(row.decidedAt),
    sourceCompanyName: row.source.companyName,
    sourceListUrl: row.source.listUrl,
  };
}

function parseInput<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw new PatrolServiceError(
      "PATROL_VALIDATION",
      result.error.issues[0]?.message ?? "Invalid patrol input",
    );
  }
  return result.data;
}

function normalizePatrolListUrl(rawUrl: string): string {
  try {
    const url = new URL(rawUrl.trim());
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new Error("unsupported protocol");
    }
    if (url.username || url.password) {
      throw new Error("credentials are not allowed");
    }
    return normalizeJobUrl(url.toString());
  } catch (error) {
    if (error instanceof PatrolServiceError) throw error;
    throw new PatrolServiceError("PATROL_INVALID_URL", "Enter a valid public http(s) careers page URL");
  }
}

function cleanTerms(values: readonly string[] | undefined, maxItems: number): string[] {
  return dedupePatrolTerms(values ?? [], maxItems);
}

function sameTermList(a: readonly string[], b: readonly string[]): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

async function getSourceDTO(
  db: PrismaClient,
  userId: string,
  sourceId: string,
): Promise<PatrolSourceDTO> {
  const source = await db.patrolSource.findFirst({
    where: { id: sourceId, userId },
    select: patrolSourceSelect,
  });
  if (!source) {
    throw new PatrolServiceError("PATROL_SOURCE_NOT_FOUND", "Patrol source not found");
  }
  const newCount = await db.patrolDiscoveredPosting.count({
    where: { sourceId: source.id, userId, status: "NEW" },
  });
  return mapSource(source, newCount);
}

async function getPostingDTO(
  db: PrismaClient,
  userId: string,
  postingId: string,
): Promise<PatrolPostingDTO> {
  const posting = await db.patrolDiscoveredPosting.findFirst({
    where: { id: postingId, userId },
    select: patrolPostingSelect,
  });
  if (!posting) {
    throw new PatrolServiceError("PATROL_POSTING_NOT_FOUND", "Patrol posting not found");
  }
  return mapPosting(posting);
}

export async function listPatrolDashboard(
  userId: string,
  deps: PatrolServiceDeps = {},
): Promise<PatrolDashboardData> {
  const db = dbOf(deps);
  const [sources, postings, statusGroups, newBySource] = await Promise.all([
    db.patrolSource.findMany({
      where: { userId },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: patrolSourceSelect,
    }),
    db.patrolDiscoveredPosting.findMany({
      where: { userId },
      orderBy: [{ discoveredAt: "desc" }, { id: "desc" }],
      take: PATROL_POSTINGS_PAGE_LIMIT,
      select: patrolPostingSelect,
    }),
    db.patrolDiscoveredPosting.groupBy({
      by: ["status"],
      where: { userId },
      _count: { status: true },
    }),
    db.patrolDiscoveredPosting.groupBy({
      by: ["sourceId"],
      where: { userId, status: "NEW" },
      _count: { sourceId: true },
    }),
  ]);

  const counts = { NEW: 0, ACCEPTED: 0, DISMISSED: 0 };
  for (const row of statusGroups) {
    if (row.status === "NEW" || row.status === "ACCEPTED" || row.status === "DISMISSED") {
      counts[row.status] = row._count.status;
    }
  }
  const newCountBySource = new Map(
    newBySource.map((row) => [row.sourceId, row._count.sourceId] as const),
  );

  return {
    sources: sources.map((source) => mapSource(source, newCountBySource.get(source.id) ?? 0)),
    postings: postings.map(mapPosting),
    counts,
  };
}

async function expandCreatedOrUpdatedSource(
  db: PrismaClient,
  userId: string,
  sourceId: string,
  deps: PatrolServiceDeps,
): Promise<PatrolKeywordExpansionResult> {
  return expandAndPersistPatrolKeywords(
    { userId, sourceId, forceRegenerate: true, operationId: `patrol-source-${sourceId}` },
    { dbClient: db, executeStructured: deps.executeStructured },
  );
}

export async function createPatrolSource(
  userId: string,
  input: CreatePatrolSourceInput,
  deps: PatrolServiceDeps = {},
): Promise<PatrolSourceMutationResult> {
  const db = dbOf(deps);
  const parsed = parseInput(createPatrolSourceSchema, input);
  const normalizedListUrl = normalizePatrolListUrl(parsed.listUrl);
  const duplicate = await db.patrolSource.findFirst({
    where: { userId, normalizedListUrl },
    select: { id: true },
  });
  if (duplicate) {
    throw new PatrolServiceError("PATROL_DUPLICATE_SOURCE", "This careers page is already configured");
  }

  const seedKeywords = cleanTerms(parsed.seedKeywords, PATROL_MATCH.STRICT_TERMS_LIMIT);
  if (!seedKeywords.length) {
    throw new PatrolServiceError("PATROL_VALIDATION", "At least one target keyword is required");
  }
  const termsProvided = parsed.strictTerms !== undefined || parsed.relatedTerms !== undefined;
  const persistProvidedTerms = termsProvided || parsed.termsCustomized === true;
  const strictTerms = cleanTerms(parsed.strictTerms ?? seedKeywords, PATROL_MATCH.STRICT_TERMS_LIMIT);
  const relatedTerms = cleanTerms(parsed.relatedTerms ?? [], PATROL_MATCH.RELATED_TERMS_LIMIT);
  if (persistProvidedTerms && !strictTerms.length) {
    throw new PatrolServiceError("PATROL_VALIDATION", "At least one strict term is required");
  }

  const local = expandPatrolKeywordsLocally(seedKeywords);
  const created = await db.patrolSource.create({
    data: {
      userId,
      companyName: sanitizePatrolText(parsed.companyName, 120),
      listUrl: parsed.listUrl.trim(),
      normalizedListUrl,
      seedKeywordsJson: serializePatrolStringArray(seedKeywords),
      matchMode: parsed.matchMode ?? "RELATED",
      strictTermsJson: serializePatrolStringArray(persistProvidedTerms ? strictTerms : local.strictTerms),
      relatedTermsJson: serializePatrolStringArray(persistProvidedTerms ? relatedTerms : local.relatedTerms),
      termsCustomized: persistProvidedTerms ? parsed.termsCustomized === true : false,
      locationsJson: serializePatrolStringArray(cleanTerms(parsed.locations ?? [], 12)),
    },
    select: { id: true },
  });

  if (!persistProvidedTerms && deps.afterCreate) {
    deps.afterCreate(async () => {
      await expandAndPersistPatrolKeywords(
        { userId, sourceId: created.id, expectedSeeds: serializePatrolStringArray(seedKeywords) },
        { dbClient: db, executeStructured: deps.executeStructured },
      );
    });
  }
  const expansion = persistProvidedTerms || deps.afterCreate
    ? null
    : await expandCreatedOrUpdatedSource(db, userId, created.id, deps);
  return {
    source: await getSourceDTO(db, userId, created.id),
    expansion,
  };
}

export async function updatePatrolSource(
  userId: string,
  sourceId: string,
  input: UpdatePatrolSourceInput,
  deps: PatrolServiceDeps = {},
): Promise<PatrolSourceMutationResult> {
  const db = dbOf(deps);
  const parsed = parseInput(updatePatrolSourceSchema, input);
  const existing = await db.patrolSource.findFirst({
    where: { id: sourceId, userId },
    select: patrolSourceSelect,
  });
  if (!existing) {
    throw new PatrolServiceError("PATROL_SOURCE_NOT_FOUND", "Patrol source not found");
  }

  const data: Prisma.PatrolSourceUpdateInput = {};
  if (parsed.companyName !== undefined) {
    data.companyName = sanitizePatrolText(parsed.companyName, 120);
  }
  if (parsed.listUrl !== undefined) {
    const normalizedListUrl = normalizePatrolListUrl(parsed.listUrl);
    const duplicate = await db.patrolSource.findFirst({
      where: { userId, normalizedListUrl, id: { not: sourceId } },
      select: { id: true },
    });
    if (duplicate) {
      throw new PatrolServiceError("PATROL_DUPLICATE_SOURCE", "This careers page is already configured");
    }
    data.listUrl = parsed.listUrl.trim();
    data.normalizedListUrl = normalizedListUrl;
  }
  if (parsed.matchMode !== undefined) data.matchMode = parsed.matchMode;
  if (parsed.locations !== undefined) {
    data.locationsJson = serializePatrolStringArray(cleanTerms(parsed.locations, 12));
  }

  const existingSeeds = parsePatrolStringArray(existing.seedKeywordsJson);
  const nextSeeds = parsed.seedKeywords === undefined
    ? existingSeeds
    : cleanTerms(parsed.seedKeywords, PATROL_MATCH.STRICT_TERMS_LIMIT);
  if (parsed.seedKeywords !== undefined) {
    if (!nextSeeds.length) {
      throw new PatrolServiceError("PATROL_VALIDATION", "At least one target keyword is required");
    }
    data.seedKeywordsJson = serializePatrolStringArray(nextSeeds);
  }

  const termsProvided = parsed.strictTerms !== undefined || parsed.relatedTerms !== undefined;
  if (termsProvided || parsed.termsCustomized !== undefined) {
    const strictTerms = cleanTerms(
      parsed.strictTerms ?? parsePatrolStringArray(existing.strictTermsJson),
      PATROL_MATCH.STRICT_TERMS_LIMIT,
    );
    const relatedTerms = cleanTerms(
      parsed.relatedTerms ?? parsePatrolStringArray(existing.relatedTermsJson),
      PATROL_MATCH.RELATED_TERMS_LIMIT,
    );
    if (!strictTerms.length) {
      throw new PatrolServiceError("PATROL_VALIDATION", "At least one strict term is required");
    }
    data.strictTermsJson = serializePatrolStringArray(strictTerms);
    data.relatedTermsJson = serializePatrolStringArray(relatedTerms);
    data.termsCustomized = parsed.termsCustomized === true;
  }

  const seedChanged = parsed.seedKeywords !== undefined && !sameTermList(nextSeeds, existingSeeds);
  const shouldRegenerate = !termsProvided && seedChanged && !existing.termsCustomized;

  await db.patrolSource.update({
    where: { id: sourceId },
    data,
  });

  const expansion = shouldRegenerate
    ? await expandCreatedOrUpdatedSource(db, userId, sourceId, deps)
    : null;
  return {
    source: await getSourceDTO(db, userId, sourceId),
    expansion,
  };
}

export async function previewPatrolKeywordTerms(
  userId: string,
  input: { seedKeywords: string[] },
  deps: PatrolServiceDeps = {},
): Promise<PatrolKeywordExpansionResult> {
  const seedKeywords = cleanTerms(input.seedKeywords, PATROL_MATCH.STRICT_TERMS_LIMIT);
  if (!seedKeywords.length) {
    throw new PatrolServiceError("PATROL_VALIDATION", "At least one target keyword is required");
  }
  return expandPatrolKeywords(
    {
      userId,
      seedKeywords,
      forceRegenerate: true,
      operationId: `patrol-preview-${randomUUID()}`,
    },
    { executeStructured: deps.executeStructured },
  );
}

export async function setPatrolSourceEnabled(
  userId: string,
  sourceId: string,
  isEnabled: boolean,
  deps: PatrolServiceDeps = {},
): Promise<PatrolSourceDTO> {
  const db = dbOf(deps);
  const existing = await db.patrolSource.findFirst({
    where: { id: sourceId, userId },
    select: { id: true },
  });
  if (!existing) {
    throw new PatrolServiceError("PATROL_SOURCE_NOT_FOUND", "Patrol source not found");
  }
  await db.patrolSource.update({
    where: { id: sourceId },
    data: { isEnabled },
  });
  return getSourceDTO(db, userId, sourceId);
}

export async function deletePatrolSource(
  userId: string,
  sourceId: string,
  deps: PatrolServiceDeps = {},
): Promise<{ id: string }> {
  const db = dbOf(deps);
  const deleted = await db.patrolSource.deleteMany({
    where: { id: sourceId, userId },
  });
  if (!deleted.count) {
    throw new PatrolServiceError("PATROL_SOURCE_NOT_FOUND", "Patrol source not found");
  }
  return { id: sourceId };
}

export function inferPatrolCompanyName(pageTitle: string | null | undefined, finalUrl: string): string | null {
  const cleanedTitle = sanitizePatrolText(pageTitle, 160);
  const noise = /(官方)?招聘(官网|网站|平台)?|人才招聘|校园招聘|社会招聘| Careers?| Jobs| Hiring| Join Us/gi;
  if (cleanedTitle) {
    const segments = cleanedTitle
      .split(/\s*[-—–_|·•]\s*|\s+/)
      .map((segment) => segment.replace(noise, "").trim())
      .filter((segment) => segment.length >= 2);
    if (segments.length) return segments[0].slice(0, 120);
    const compact = cleanedTitle.replace(noise, "").trim();
    if (compact.length >= 2) return compact.slice(0, 120);
  }
  try {
    const host = new URL(finalUrl).hostname.replace(/^www\./, "");
    const first = host.split(".")[0];
    return first ? first.slice(0, 120) : null;
  } catch {
    return null;
  }
}

export async function probePatrolSite(
  input: { url: string },
  deps: PatrolServiceDeps = {},
): Promise<PatrolProbeResult> {
  const normalized = normalizePatrolListUrl(input.url);
  const fetchUrl = deps.fetchUrl ?? safeFetchPatrolUrl;
  const response = await fetchUrl(normalized, {
    timeoutMs: 8_000,
    maxBytes: 512 * 1024,
  });
  if (!response.ok) {
    throw new PatrolServiceError("PATROL_PROBE_FAILED", `Could not probe this page: ${response.code}`);
  }
  if (response.status < 200 || response.status >= 300) {
    throw new PatrolServiceError("PATROL_PROBE_FAILED", `Could not probe this page: HTTP ${response.status}`);
  }
  const extracted = extractStaticHtmlPostings(response.bodyText, response.finalUrl);
  if (extracted.captchaDetected || extracted.loginDetected) {
    throw new PatrolServiceError("PATROL_PROBE_FAILED", "This page requires manual verification or sign-in");
  }
  const pageTitle = extracted.pageTitle ? sanitizePatrolText(extracted.pageTitle, 160) : null;
  return {
    url: normalized,
    finalUrl: response.finalUrl,
    pageTitle,
    suggestedCompanyName: inferPatrolCompanyName(pageTitle, response.finalUrl),
  };
}

export type PatrolBatchKind = "MANUAL" | "AUTO";
export type PatrolBatchScope = "GLOBAL" | "SOURCE" | "AUTO";
export type PatrolBatchStatus = "RUNNING" | "CANCELLING" | "COMPLETED" | "CANCELLED" | "FAILED";
export type PatrolSourceRunState = PatrolRunStatus | "SKIPPED" | "ERROR";

export interface PatrolSourceRunResult {
  status: PatrolSourceRunState;
  createdCount: number;
  errorCode?: string;
}

export interface PatrolRunSnapshot {
  id: string;
  kind: PatrolBatchKind;
  scope: PatrolBatchScope;
  status: PatrolBatchStatus;
  cancelRequested: boolean;
  totalSources: number;
  completedSources: number;
  runningSourceIds: string[];
  sourceIds: string[];
  createdCount: number;
  errorCount: number;
  startedAt: string;
  finishedAt: string | null;
  results: Record<string, PatrolSourceRunResult>;
}

type MutablePatrolBatch = Omit<PatrolRunSnapshot, "startedAt" | "finishedAt" | "results" | "runningSourceIds"> & {
  userId: string;
  startedAt: Date;
  finishedAt: Date | null;
  runningSourceIds: Set<string>;
  results: Map<string, PatrolSourceRunResult>;
  controllers: Map<string, AbortController>;
  completion?: Promise<void>;
};

type PatrolRuntimeState = {
  activeBatches: Map<string, MutablePatrolBatch>;
  lastBatches: Map<string, MutablePatrolBatch>;
  manualCooldowns: Map<string, number>;
  startTails: Map<string, Promise<void>>;
  acceptTail: Promise<void>;
  semaphorePermits: number;
  semaphoreQueue: Array<() => void>;
};

function createRuntimeState(): PatrolRuntimeState {
  return {
    activeBatches: new Map(),
    lastBatches: new Map(),
    manualCooldowns: new Map(),
    startTails: new Map(),
    acceptTail: Promise.resolve(),
    semaphorePermits: PATROL_GLOBAL_SOURCE_CONCURRENCY,
    semaphoreQueue: [],
  };
}

type PatrolGlobalHolder = {
  __vocatryaPatrolServiceStateV1?: PatrolRuntimeState;
};

function runtimeState(): PatrolRuntimeState {
  const holder = globalThis as PatrolGlobalHolder;
  holder.__vocatryaPatrolServiceStateV1 ??= createRuntimeState();
  return holder.__vocatryaPatrolServiceStateV1;
}

export function resetPatrolServiceStateForTests(): void {
  (globalThis as PatrolGlobalHolder).__vocatryaPatrolServiceStateV1 = createRuntimeState();
}

function snapshotBatch(batch: MutablePatrolBatch): PatrolRunSnapshot {
  return {
    id: batch.id,
    kind: batch.kind,
    scope: batch.scope,
    status: batch.status,
    cancelRequested: batch.cancelRequested,
    totalSources: batch.totalSources,
    completedSources: batch.completedSources,
    runningSourceIds: [...batch.runningSourceIds],
    sourceIds: [...batch.sourceIds],
    createdCount: batch.createdCount,
    errorCount: batch.errorCount,
    startedAt: batch.startedAt.toISOString(),
    finishedAt: batch.finishedAt ? batch.finishedAt.toISOString() : null,
    results: Object.fromEntries(batch.results),
  };
}

async function acquireGlobalInspectionSlot(state: PatrolRuntimeState): Promise<void> {
  if (state.semaphorePermits > 0) {
    state.semaphorePermits -= 1;
    return;
  }
  await new Promise<void>((resolve) => {
    state.semaphoreQueue.push(resolve);
  });
}

function releaseGlobalInspectionSlot(state: PatrolRuntimeState): void {
  const next = state.semaphoreQueue.shift();
  if (next) next();
  else state.semaphorePermits += 1;
}

function recordSourceResult(
  batch: MutablePatrolBatch,
  sourceId: string,
  result: PatrolSourceRunResult,
): void {
  batch.results.set(sourceId, result);
  batch.createdCount += result.createdCount;
  if (result.status === "ERROR" || result.status === "FETCH_ERROR") batch.errorCount += 1;
  batch.runningSourceIds.delete(sourceId);
  batch.controllers.delete(sourceId);
  batch.completedSources += 1;
}

async function inspectOneSource(
  batch: MutablePatrolBatch,
  sourceId: string,
  deps: PatrolServiceDeps,
  state: PatrolRuntimeState,
): Promise<void> {
  if (batch.cancelRequested) {
    recordSourceResult(batch, sourceId, { status: "SKIPPED", createdCount: 0 });
    return;
  }

  batch.runningSourceIds.add(sourceId);
  const controller = new AbortController();
  batch.controllers.set(sourceId, controller);
  await acquireGlobalInspectionSlot(state);
  try {
    if (batch.cancelRequested) {
      recordSourceResult(batch, sourceId, { status: "SKIPPED", createdCount: 0 });
      return;
    }
    const runner = deps.runInspection ?? runPatrolSourceInspection;
    const summary = await runner(
      {
        userId: batch.userId,
        sourceId,
        operationId: `${batch.id}:${sourceId}`,
        signal: controller.signal,
      },
      {
        dbClient: dbOf(deps),
        executeStructured: deps.executeStructured,
      },
    );
    recordSourceResult(batch, sourceId, {
      status: summary.status,
      createdCount: summary.createdCount,
      ...(summary.errorCode ? { errorCode: summary.errorCode } : {}),
    });
  } catch (error) {
    recordSourceResult(batch, sourceId, {
      status: "ERROR",
      createdCount: 0,
      errorCode: error instanceof PatrolServiceError ? error.code : "PATROL_RUN_FAILED",
    });
  } finally {
    releaseGlobalInspectionSlot(state);
  }
}

async function executePatrolBatch(
  batch: MutablePatrolBatch,
  deps: PatrolServiceDeps,
  state: PatrolRuntimeState,
): Promise<void> {
  try {
    let nextIndex = 0;
    const worker = async () => {
      while (true) {
        if (batch.cancelRequested && batch.completedSources > 0) break;
        const index = nextIndex;
        nextIndex += 1;
        if (index >= batch.sourceIds.length || batch.cancelRequested) break;
        await inspectOneSource(batch, batch.sourceIds[index], deps, state);
      }
    };
    const workerCount = Math.min(PATROL_GLOBAL_SOURCE_CONCURRENCY, batch.sourceIds.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    batch.status = batch.cancelRequested ? "CANCELLED" : "COMPLETED";
  } catch {
    batch.status = "FAILED";
  } finally {
    batch.finishedAt = nowOf(deps);
    batch.runningSourceIds.clear();
    batch.controllers.clear();
    if (state.activeBatches.get(batch.userId)?.id === batch.id) {
      state.activeBatches.delete(batch.userId);
    }
    state.lastBatches.set(batch.userId, batch);
  }
}

export interface StartPatrolRunResult {
  started: boolean;
  reused: boolean;
  reason?: "NO_DUE_SOURCES" | "NO_ENABLED_SOURCES" | "COOLDOWN";
  dueCount?: number;
  cooldownRemainingMs?: number;
  run?: PatrolRunSnapshot;
  completion?: Promise<void>;
}

function launchBatch(
  state: PatrolRuntimeState,
  input: {
    userId: string;
    kind: PatrolBatchKind;
    scope: PatrolBatchScope;
    sourceIds: string[];
  },
  deps: PatrolServiceDeps,
): StartPatrolRunResult {
  const startedAt = nowOf(deps);
  const batch: MutablePatrolBatch = {
    id: `patrol-run-${randomUUID()}`,
    userId: input.userId,
    kind: input.kind,
    scope: input.scope,
    status: "RUNNING",
    cancelRequested: false,
    totalSources: input.sourceIds.length,
    completedSources: 0,
    runningSourceIds: new Set(),
    sourceIds: [...input.sourceIds],
    createdCount: 0,
    errorCount: 0,
    startedAt,
    finishedAt: null,
    results: new Map(),
    controllers: new Map(),
  };
  state.activeBatches.set(input.userId, batch);
  const completion = executePatrolBatch(batch, deps, state);
  batch.completion = completion;
  void completion.catch(() => undefined);
  return {
    started: true,
    reused: false,
    run: snapshotBatch(batch),
    completion,
  };
}

async function enqueueUserStart<T>(
  state: PatrolRuntimeState,
  userId: string,
  task: () => Promise<T>,
): Promise<T> {
  const previous = state.startTails.get(userId) ?? Promise.resolve();
  const result = previous.then(task);
  state.startTails.set(userId, result.then(() => undefined, () => undefined));
  return result;
}

function activeRunResult(batch: MutablePatrolBatch): StartPatrolRunResult {
  return {
    started: false,
    reused: true,
    run: snapshotBatch(batch),
    completion: batch.completion,
  };
}

export async function startManualPatrolRun(
  userId: string,
  input: { sourceId?: string } = {},
  deps: PatrolServiceDeps = {},
): Promise<StartPatrolRunResult> {
  const state = runtimeState();
  return enqueueUserStart(state, userId, async () => {
    const active = state.activeBatches.get(userId);
    if (active) return activeRunResult(active);

    const db = dbOf(deps);
    let sourceIds: string[] = [];
    let scope: PatrolBatchScope = "GLOBAL";
    if (input.sourceId) {
      const source = await db.patrolSource.findFirst({
        where: { id: input.sourceId, userId, isEnabled: true },
        select: { id: true },
      });
      if (!source) {
        throw new PatrolServiceError("PATROL_SOURCE_NOT_FOUND", "Enabled patrol source not found");
      }
      sourceIds = [source.id];
      scope = "SOURCE";
    } else {
      const sources = await db.patrolSource.findMany({
        where: { userId, isEnabled: true },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        select: { id: true },
      });
      sourceIds = sources.map((source) => source.id);
    }

    if (!sourceIds.length) {
      return { started: false, reused: false, reason: "NO_ENABLED_SOURCES" };
    }

    const nowMs = nowOf(deps).getTime();
    const cooldownKey = `${userId}:${input.sourceId ?? "all"}`;
    const lastManualAt = state.manualCooldowns.get(cooldownKey) ?? 0;
    const elapsed = nowMs - lastManualAt;
    if (lastManualAt > 0 && elapsed < PATROL_MANUAL_REFRESH_COOLDOWN_MS) {
      return {
        started: false,
        reused: false,
        reason: "COOLDOWN",
        cooldownRemainingMs: PATROL_MANUAL_REFRESH_COOLDOWN_MS - elapsed,
      };
    }
    state.manualCooldowns.set(cooldownKey, nowMs);
    return launchBatch(state, { userId, kind: "MANUAL", scope, sourceIds }, deps);
  });
}

export async function runAutoPatrolCheck(
  userId: string,
  deps: PatrolServiceDeps = {},
): Promise<StartPatrolRunResult> {
  const state = runtimeState();
  return enqueueUserStart(state, userId, async () => {
    const active = state.activeBatches.get(userId);
    if (active) return activeRunResult(active);

    const now = nowOf(deps);
    const dueBefore = new Date(now.getTime() - PATROL_AUTO_CHECK_INTERVAL_MS);
    const db = dbOf(deps);
    const dueSources = await db.patrolSource.findMany({
      where: {
        userId,
        isEnabled: true,
        OR: [
          { lastCheckedAt: null },
          { lastCheckedAt: { lte: dueBefore } },
        ],
      },
      orderBy: [{ lastCheckedAt: "asc" }, { createdAt: "asc" }, { id: "asc" }],
      select: { id: true },
    });
    if (!dueSources.length) {
      return {
        started: false,
        reused: false,
        reason: "NO_DUE_SOURCES",
        dueCount: 0,
      };
    }
    return launchBatch(state, {
      userId,
      kind: "AUTO",
      scope: "AUTO",
      sourceIds: dueSources.map((source) => source.id),
    }, deps);
  });
}

export function getPatrolRunSnapshot(userId: string): PatrolRunSnapshot | null {
  const state = runtimeState();
  const batch = state.activeBatches.get(userId) ?? state.lastBatches.get(userId);
  return batch ? snapshotBatch(batch) : null;
}

export function cancelActivePatrolRun(userId: string): { cancelled: boolean; run: PatrolRunSnapshot | null } {
  const state = runtimeState();
  const batch = state.activeBatches.get(userId);
  if (!batch) return { cancelled: false, run: getPatrolRunSnapshot(userId) };
  batch.cancelRequested = true;
  if (batch.status === "RUNNING") batch.status = "CANCELLING";
  for (const controller of batch.controllers.values()) controller.abort();
  return { cancelled: true, run: snapshotBatch(batch) };
}

export interface AcceptPatrolPostingResult {
  postingId: string;
  jobOpportunityId: string;
  status: "ACCEPTED";
  created: boolean;
  replayed: boolean;
  createResult?: CreateAgentOpportunityResult;
}

async function enqueueAccept<T>(state: PatrolRuntimeState, task: () => Promise<T>): Promise<T> {
  const result = state.acceptTail.then(task);
  state.acceptTail = result.then(() => undefined, () => undefined);
  return result;
}

async function assertPatrolJobMutationAllowed(
  db: PrismaClient,
  deps: PatrolServiceDeps,
): Promise<void> {
  const runtime = deps.resolveRuntime
    ? await deps.resolveRuntime()
    : await resolveCareerRuntimeMode(db);
  if (!canMutateJobsSurface(runtime)) {
    throw new PatrolServiceError(
      "PATROL_JOB_MUTATION_DISABLED",
      "Canonical job mutations are not enabled for this runtime",
    );
  }
}

export async function acceptPatrolPosting(
  userId: string,
  postingId: string,
  deps: PatrolServiceDeps = {},
): Promise<AcceptPatrolPostingResult> {
  const state = runtimeState();
  return enqueueAccept(state, async () => {
    const db = dbOf(deps);
    await assertPatrolJobMutationAllowed(db, deps);
    const decidedAt = nowOf(deps);
    return db.$transaction(async (tx) => {
      const posting = await tx.patrolDiscoveredPosting.findFirst({
        where: { id: postingId, userId },
        select: {
          id: true,
          title: true,
          postingUrl: true,
          locationText: true,
          status: true,
          acceptedJobOpportunityId: true,
          source: { select: { companyName: true } },
        },
      });
      if (!posting) {
        throw new PatrolServiceError("PATROL_POSTING_NOT_FOUND", "Patrol posting not found");
      }

      const externalSourceKey = `patrol:${posting.id}`;
      if (posting.status === "ACCEPTED" && posting.acceptedJobOpportunityId) {
        return {
          postingId: posting.id,
          jobOpportunityId: posting.acceptedJobOpportunityId,
          status: "ACCEPTED" as const,
          created: false,
          replayed: true,
        };
      }

      let jobOpportunityId: string | null = null;
      let replayed = false;
      let createResult: CreateAgentOpportunityResult | undefined;
      const existing = await tx.jobOpportunity.findFirst({
        where: { userId, externalSourceKey },
        select: { id: true },
      });
      if (existing) {
        jobOpportunityId = existing.id;
        replayed = true;
      } else {
        createResult = await createAgentOpportunityInTransaction(
          tx,
          {
            company: posting.source.companyName,
            jobTitle: posting.title,
            location: posting.locationText,
            jobUrl: posting.postingUrl,
            source: "careerpage",
          },
          userId,
        );
        jobOpportunityId = createResult.jobOpportunityId;
        await tx.jobOpportunity.update({
          where: { id: jobOpportunityId },
          data: { externalSourceKey },
        });
      }

      await tx.patrolDiscoveredPosting.update({
        where: { id: posting.id },
        data: {
          status: "ACCEPTED",
          acceptedJobOpportunityId: jobOpportunityId,
          decidedAt,
        },
      });

      return {
        postingId: posting.id,
        jobOpportunityId,
        status: "ACCEPTED" as const,
        created: !replayed,
        replayed,
        ...(createResult ? { createResult } : {}),
      };
    });
  });
}

export async function dismissPatrolPosting(
  userId: string,
  postingId: string,
  deps: PatrolServiceDeps = {},
): Promise<PatrolPostingDTO> {
  const db = dbOf(deps);
  const posting = await db.patrolDiscoveredPosting.findFirst({
    where: { id: postingId, userId },
    select: { id: true, status: true },
  });
  if (!posting) {
    throw new PatrolServiceError("PATROL_POSTING_NOT_FOUND", "Patrol posting not found");
  }
  if (posting.status === "ACCEPTED") {
    throw new PatrolServiceError("PATROL_POSTING_ACCEPTED", "Accepted postings cannot be dismissed");
  }
  if (posting.status !== "DISMISSED") {
    const updated = await db.patrolDiscoveredPosting.updateMany({
      where: { id: posting.id, userId, status: "NEW" },
      data: { status: "DISMISSED", decidedAt: nowOf(deps) },
    });
    if (!updated.count) {
      const current = await db.patrolDiscoveredPosting.findFirst({
        where: { id: posting.id, userId },
        select: { status: true },
      });
      if (current?.status !== "DISMISSED") {
        throw new PatrolServiceError("PATROL_POSTING_ACCEPTED", "Accepted postings cannot be dismissed");
      }
    }
  }
  return getPostingDTO(db, userId, postingId);
}

export async function dismissPatrolPostings(
  userId: string,
  input: { sourceId?: string; postingIds?: string[] } = {},
  deps: PatrolServiceDeps = {},
): Promise<{ count: number }> {
  const db = dbOf(deps);
  const result = await db.patrolDiscoveredPosting.updateMany({
    where: {
      userId,
      status: "NEW",
      ...(input.sourceId ? { sourceId: input.sourceId } : {}),
      ...(input.postingIds?.length ? { id: { in: input.postingIds } } : {}),
    },
    data: { status: "DISMISSED", decidedAt: nowOf(deps) },
  });
  return { count: result.count };
}

export async function countUnreadPatrolPostings(
  userId: string,
  deps: PatrolServiceDeps = {},
): Promise<number> {
  return dbOf(deps).patrolDiscoveredPosting.count({
    where: { userId, status: "NEW" },
  });
}
