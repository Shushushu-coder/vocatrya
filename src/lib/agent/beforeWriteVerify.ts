import "server-only";

import type { Prisma, PrismaClient } from "@prisma/client";
import type { UIMessage } from "ai";
import prisma from "@/lib/db";
import { AddJobRetries } from "./addJobRetry";
import { isAgentFilePart, isAgentPastePart } from "@/models/agent.model";
import { extractUrls, normalizeUrlKey } from "./webpage/urlScope";
import {
  normalizeObservedEntityState,
  observedValuesEqual,
  type AgentConversationContextV1,
} from "./conversationContext";
import type { AgentWriteCasConflict, AgentWriteDiffPreview } from "./writeDiffs";

export const GROUNDED_WRITE_TOOLS = [
  "add_job",
  "update_job",
  "interview_write",
  "task_write",
  "reminder_write",
] as const;

export type GroundedWriteToolName = (typeof GROUNDED_WRITE_TOOLS)[number];
export type BeforeWriteVerifyResult =
  | {
      ok: true;
      input: Record<string, unknown>;
      /** All accepted evidence quotes, including literal-only fields. Display
       * metadata uses derivedEvidence; this copy only lets a post-edit execute
       * re-check the same admitted tool call after fieldEvidence is stripped
       * from the user-editable business payload. */
      evidence: Record<string, string>;
      derivedEvidence: Record<string, string>;
      groundedFields: string[];
      /** Turn-local correlation only. Never include this in approval or write data. */
      addJobRetryId?: string;
    }
  | { ok: false; validationError: string };

type Db = PrismaClient | Prisma.TransactionClient;
type Raw = Record<string, unknown>;

export type WriteGroundingRuntimeState = {
  addJobRetries?: AddJobRetries;
  lastWebpageText?: string;
  jobReadbacks: Record<string, string>;
};

export function createWriteGroundingState(): WriteGroundingRuntimeState {
  return { jobReadbacks: {} };
}

const GROUNDED_WRITE_SET = new Set<string>(GROUNDED_WRITE_TOOLS);
const RECENT_USER_MESSAGES = 3;
const VERIFY_CACHE_TTL_MS = 10 * 60 * 1000;
const VERIFY_CACHE_MAX = 500;

function isRecord(value: unknown): value is Raw {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => canonical(item));
  if (isRecord(value)) {
    const out: Raw = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) out[key] = canonical(value[key]);
    }
    return out;
  }
  return value;
}

function stableInputKey(value: unknown): string {
  return JSON.stringify(canonical(value));
}

const verificationCache = new Map<
  string,
  { inputKey: string; result: BeforeWriteVerifyResult; at: number; consumed?: boolean }
>();

function pruneVerificationCache() {
  const now = Date.now();
  for (const [key, row] of verificationCache) {
    if (now - row.at > VERIFY_CACHE_TTL_MS) verificationCache.delete(key);
  }
  while (verificationCache.size > VERIFY_CACHE_MAX) {
    const oldest = verificationCache.keys().next().value;
    if (!oldest) break;
    verificationCache.delete(oldest);
  }
}

export function rememberBeforeWriteVerification(
  toolCallId: string,
  input: unknown,
  result: BeforeWriteVerifyResult,
): void {
  verificationCache.set(toolCallId, {
    inputKey: stableInputKey(input),
    result,
    at: Date.now(),
  });
  pruneVerificationCache();
}

function readBeforeWriteVerification(
  toolCallId: string,
  input: unknown,
  includeConsumed: boolean,
): BeforeWriteVerifyResult | undefined {
  pruneVerificationCache();
  const row = verificationCache.get(toolCallId);
  if (!row || (!includeConsumed && row.consumed)) return undefined;
  if (input !== undefined && row.inputKey !== stableInputKey(input)) return undefined;
  return row.result;
}

export function peekBeforeWriteVerificationIncludingConsumed(
  toolCallId: string,
  input?: unknown,
): BeforeWriteVerifyResult | undefined {
  return readBeforeWriteVerification(toolCallId, input, true);
}

export function peekBeforeWriteVerificationForDisplay(
  toolCallId: string,
  input?: unknown,
): BeforeWriteVerifyResult | undefined {
  return peekBeforeWriteVerificationIncludingConsumed(toolCallId, input);
}

export function consumeBeforeWriteVerification(
  toolCallId: string,
  input?: unknown,
): BeforeWriteVerifyResult | undefined {
  pruneVerificationCache();
  const row = verificationCache.get(toolCallId);
  if (!row || row.consumed) return undefined;
  if (input !== undefined && row.inputKey !== stableInputKey(input)) return undefined;
  row.consumed = true;
  return row.result;
}

/** Reattach the evidence accepted for the same toolCallId when the committed
 * (displayed/edited) business input no longer carries fieldEvidence. */
export function withPriorFieldEvidence(
  input: unknown,
  prior: BeforeWriteVerifyResult | undefined,
): unknown {
  if (!prior?.ok || !isRecord(input) || "fieldEvidence" in input) return input;
  if (Object.keys(prior.evidence).length === 0) return input;
  return { ...input, fieldEvidence: prior.evidence };
}

/** True when needsApproval is being re-evaluated by the AI SDK for a tool call
 * whose approval request the user has already approved (approval resume). */
export function isApprovedApprovalResume(options: unknown, toolCallId: string): boolean {
  if (!isRecord(options) || !Array.isArray(options.messages)) return false;
  const approvalIds = new Set<string>();
  const approvedIds = new Set<string>();
  for (const message of options.messages) {
    if (!isRecord(message) || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (!isRecord(part) || typeof part.approvalId !== "string") continue;
      if (part.type === "tool-approval-request" && part.toolCallId === toolCallId) approvalIds.add(part.approvalId);
      if (part.type === "tool-approval-response" && part.approved === true) approvedIds.add(part.approvalId);
    }
  }
  for (const id of approvalIds) if (approvedIds.has(id)) return true;
  return false;
}

export function stripFieldEvidence<T>(input: T): T {
  if (!isRecord(input)) return input;
  const { fieldEvidence: _fieldEvidence, ...rest } = input;
  return rest as T;
}

/** Current-turn read evidence collected while tools execute. Persisted history
 * is still scanned separately; this state is what makes a same-turn
 * read_webpage/get_job visible to a later write in the same model loop. */
export function captureGroundingToolOutput(
  state: WriteGroundingRuntimeState | undefined,
  toolName: string,
  output: unknown,
): void {
  if (!state || !isRecord(output)) return;
  if (toolName === "read_webpage" && output.ok === true && typeof output.content === "string") {
    state.lastWebpageText = output.content;
    return;
  }
  if (toolName !== "get_job" || output.status !== "ok") return;
  const captureJob = (job: unknown) => {
    if (!isRecord(job) || typeof job.id !== "string" || !job.id.trim()) return;
    const parts: string[] = [];
    if (typeof job.jobDescription === "string") parts.push(job.jobDescription);
    for (const key of ["deadlineOn", "dueDate", "salaryRange", "location", "jobUrl", "title", "company", "source"]) {
      if (typeof job[key] === "string") parts.push(job[key] as string);
    }
    state.jobReadbacks[job.id] = parts.filter(Boolean).join("\n");
  };
  if (isRecord(output.job)) captureJob(output.job);
  if (Array.isArray(output.jobs)) for (const job of output.jobs) captureJob(job);
}

function messageToolOutput(part: unknown): unknown {
  if (!isRecord(part)) return undefined;
  return part.output ?? part.result;
}

function collectPersistedGrounding(
  messages: readonly UIMessage[] | undefined,
  targetJobId: string | undefined,
): { jobReadback?: string; webpageText?: string } {
  const out: { jobReadback?: string; webpageText?: string } = {};
  if (!messages?.length) return out;
  for (let mi = messages.length - 1; mi >= 0 && (!out.jobReadback || !out.webpageText); mi -= 1) {
    const parts = messages[mi]?.parts ?? [];
    for (let pi = parts.length - 1; pi >= 0; pi -= 1) {
      const part = parts[pi] as unknown as { type?: unknown };
      if (!isRecord(part) || typeof part.type !== "string") continue;
      const output = messageToolOutput(part);
      if (!isRecord(output)) continue;
      if (!out.webpageText && part.type === "tool-read_webpage" && output.ok === true && typeof output.content === "string") {
        out.webpageText = output.content;
        continue;
      }
      if (!targetJobId || out.jobReadback || part.type !== "tool-get_job" || output.status !== "ok") continue;
      const state = createWriteGroundingState();
      captureGroundingToolOutput(state, "get_job", output);
      const hit = state.jobReadbacks[targetJobId];
      if (hit) out.jobReadback = hit;
    }
  }
  return out;
}

function collectRecentUserCorpus(
  messages: readonly UIMessage[] | undefined,
  pastedText?: string,
  fileTexts?: readonly { name: string; text: string }[],
): string[] {
  const corpus: string[] = [];
  if (text(pastedText)) corpus.push(pastedText!);
  if (fileTexts) {
    for (const file of fileTexts) if (text(file.text)) corpus.push(file.text);
  }
  if (!messages?.length) return corpus;
  let seenUsers = 0;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message?.role !== "user") continue;
    seenUsers += 1;
    if (seenUsers > RECENT_USER_MESSAGES) break;
    const textParts: string[] = [];
    for (const part of message.parts ?? []) {
      if (part.type === "text" && typeof part.text === "string") textParts.push(part.text);
      else if (isAgentPastePart(part) && part.data.consumed !== true) corpus.push(part.data.text);
      else if (isAgentFilePart(part)) corpus.push(part.data.text);
    }
    if (textParts.length) corpus.push(textParts.join("\n"));
  }
  return corpus;
}

async function currentJobSourceText(
  db: Db,
  userId: string,
  jobId: string | undefined,
): Promise<string | undefined> {
  if (!jobId) return undefined;
  try {
    const loose = db as unknown as {
      jobOpportunity?: {
        findFirst: (args: unknown) => Promise<{ currentJdVersion?: { rawContent?: string | null } | null } | null>;
      };
      job?: {
        findFirst: (args: unknown) => Promise<{ description?: string | null } | null>;
      };
    };
    if (loose.jobOpportunity?.findFirst) {
      const row = await loose.jobOpportunity.findFirst({
        where: { id: jobId, userId, archivedAt: null },
        select: { currentJdVersion: { select: { rawContent: true } } },
      });
      const raw = text(row?.currentJdVersion?.rawContent ?? undefined);
      if (raw) return raw;
    }
    if (loose.job?.findFirst) {
      const row = await loose.job.findFirst({
        where: { id: jobId, userId },
        select: { description: true },
      });
      return text(row?.description ?? undefined);
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export async function buildWriteScopedCorpus(input: {
  userId: string;
  messages?: readonly UIMessage[];
  pastedText?: string;
  fileTexts?: readonly { name: string; text: string }[];
  pageJobId?: string | null;
  targetJobId?: string | null;
  runtimeState?: WriteGroundingRuntimeState;
  db?: Db;
}): Promise<string[]> {
  const targetJobId = text(input.targetJobId) ?? text(input.pageJobId);
  const corpus = collectRecentUserCorpus(input.messages, input.pastedText, input.fileTexts);
  const persisted = collectPersistedGrounding(input.messages, targetJobId);
  const runtimeReadback = targetJobId ? input.runtimeState?.jobReadbacks[targetJobId] : undefined;
  if (text(runtimeReadback)) corpus.push(runtimeReadback!);
  else if (text(persisted.jobReadback)) corpus.push(persisted.jobReadback!);
  const dbText = await currentJobSourceText(input.db ?? prisma, input.userId, targetJobId);
  if (dbText) corpus.push(dbText);
  const webpage = input.runtimeState?.lastWebpageText ?? persisted.webpageText;
  if (text(webpage)) corpus.push(webpage!);
  return corpus.filter((entry) => entry.trim().length > 0);
}

/** NFKC folds full-width ASCII/digits into their half-width forms; whitespace
 * is collapsed so a quote remains verbatim in meaning while insensitive to
 * line wrapping inside pasted postings. */
export function normalizeGroundingText(value: string): string {
  return value.normalize("NFKC").replace(/\s+/g, " ").trim();
}

type GroundedField = {
  key: string;
  evidenceKeys: string[];
  value: string;
  kind: "date" | "datetime" | "salary" | "location";
};

function governedFields(toolName: string, input: Raw): GroundedField[] {
  const out: GroundedField[] = [];
  const push = (key: string, value: unknown, kind: GroundedField["kind"], evidenceKeys = [key]) => {
    const textValue = text(value);
    if (!textValue) return;
    out.push({ key, evidenceKeys, value: textValue, kind });
  };
  if (toolName === "add_job" || toolName === "update_job") {
    push("deadlineOn", input.deadlineOn, "date");
    push("dueDate", input.dueDate, "datetime");
    push("salaryRange", input.salaryRange, "salary");
    push("location", input.location, "location");
    return out;
  }
  if (toolName === "interview_write") {
    if (
      input.action === "upsert_round" &&
      (input.scheduledDate !== undefined || input.scheduledHour !== undefined || input.scheduledMinute !== undefined)
    ) {
      const date = text(input.scheduledDate);
      if (date) {
        const hour = typeof input.scheduledHour === "number" ? input.scheduledHour : undefined;
        const minute = typeof input.scheduledMinute === "number" ? input.scheduledMinute : 0;
        const value = hour === undefined
          ? date
          : `${date} ${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
        out.push({ key: "scheduledAt", evidenceKeys: ["scheduledAt"], value, kind: hour === undefined ? "date" : "datetime" });
      } else {
        out.push({ key: "scheduledAt", evidenceKeys: ["scheduledAt"], value: "scheduled", kind: "datetime" });
      }
    }
    return out;
  }
  if (toolName === "task_write") {
    if ((input.action === "create" || input.action === "update") && typeof input.dueOn === "string") {
      // The persisted input carrier is dueOn; dueAt/dueDate are the frozen
      // conceptual aliases used by the grounding contract.
      push("dueOn", input.dueOn, "date", ["dueOn", "dueAt", "dueDate"]);
    }
    return out;
  }
  if (toolName === "reminder_write") {
    if ((input.action === "create" || input.action === "update" || input.action === undefined) && typeof input.remindAt === "string") {
      push("remindAt", input.remindAt, "datetime");
    }
  }
  return out;
}

function orderedNumbers(haystack: string, needles: readonly string[]): boolean {
  let pos = 0;
  for (const needle of needles) {
    const idx = haystack.indexOf(needle, pos);
    if (idx < 0) return false;
    pos = idx + needle.length;
  }
  return true;
}

function numberSequence(value: string): string[] {
  return value.match(/\d+(?:\.\d+)?/g) ?? [];
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function dateLiteralMatches(value: string, quote: string, withTime: boolean): boolean {
  const normalizedQuote = normalizeGroundingText(quote);
  const normalizedValue = normalizeGroundingText(value);
  if (normalizedValue && normalizedQuote.includes(normalizedValue)) return true;
  const dateMatch = value.match(/(\d{4})-(\d{2})-(\d{2})/);
  if (!dateMatch) return false;
  const monthNumber = Number(dateMatch[2]);
  const dayNumber = Number(dateMatch[3]);
  const month = `0?${monthNumber}`;
  const day = `0?${dayNumber}`;
  const datePatterns = [
    new RegExp(`(?:^|\\D)${escapeRegExp(dateMatch[1])}[-/.]${month}[-/.]${day}(?:\\D|$)`),
    new RegExp(`(?:^|\\D)${month}[-/.]${day}(?:\\D|$)`),
    new RegExp(`${Number(dateMatch[1])}年${month}月${day}(?:日|号)?`),
    new RegExp(`${monthNumber}月${dayNumber}(?:日|号)?`),
  ];
  if (!datePatterns.some((pattern) => pattern.test(normalizedQuote))) return false;
  if (!withTime) return true;

  const timeMatch = value.match(/(?:T|\s)(\d{2}):(\d{2})/);
  if (!timeMatch) return false;
  const hour = String(Number(timeMatch[1]));
  const minute = String(Number(timeMatch[2]));
  const hhmm = `${timeMatch[1]}:${timeMatch[2]}`;
  if (normalizedQuote.includes(hhmm)) return true;
  const digitalTime = new RegExp(`(?:^|\\D)0?${hour}:${timeMatch[2]}(?:\\D|$)`);
  if (digitalTime.test(normalizedQuote)) return true;
  const cnTime = minute === "0"
    ? new RegExp(`${hour}点(?:整)?`)
    : new RegExp(`${hour}点${minute}分?`);
  return cnTime.test(normalizedQuote);
}

function classifyGroundedField(field: GroundedField, quote: string): "GROUNDED_LITERAL" | "GROUNDED_DERIVED" {
  const normalizedQuote = normalizeGroundingText(quote);
  const normalizedValue = normalizeGroundingText(field.value);
  if (field.kind === "location") {
    return normalizedValue && normalizedQuote.includes(normalizedValue) ? "GROUNDED_LITERAL" : "GROUNDED_DERIVED";
  }
  if (field.kind === "salary") {
    const targetNumbers = numberSequence(field.value);
    if (targetNumbers.length === 0) {
      return normalizedValue && normalizedQuote.includes(normalizedValue) ? "GROUNDED_LITERAL" : "GROUNDED_DERIVED";
    }
    return orderedNumbers(normalizedQuote, targetNumbers) ? "GROUNDED_LITERAL" : "GROUNDED_DERIVED";
  }
  return dateLiteralMatches(field.value, quote, field.kind === "datetime") ? "GROUNDED_LITERAL" : "GROUNDED_DERIVED";
}

function validationErrorFor(field: GroundedField, mismatch = false): string {
  const evidenceKey = field.evidenceKeys[0];
  const reason = mismatch ? "does not match the allowed text" : "is missing";
  return `fieldEvidence.${evidenceKey} ${reason}. Supply an exact verbatim quote for ${field.key} from the user message or target posting. Preserve supplied fields. Only leave out facts confirmed absent or explicitly excluded; ask if unverifiable.`;
}

function evidenceFor(field: GroundedField, evidence: Raw | undefined): string | undefined {
  for (const key of field.evidenceKeys) {
    const quote = text(evidence?.[key]);
    if (quote) return quote;
  }
  return undefined;
}

function targetJobIdOf(toolName: string, input: Raw, pageJobId?: string | null): string | undefined {
  if (toolName === "task_write" || toolName === "add_job") return undefined;
  return text(input.jobId) ?? text(pageJobId);
}

function verifyJobUrl(input: Raw, corpus: readonly string[]): string | null {
  const rawUrl = text(input.jobUrl);
  if (!rawUrl) return null;
  const key = normalizeUrlKey(rawUrl);
  if (!key) return null; // schema owns the malformed-URL error path
  for (const entry of corpus) {
    for (const candidate of extractUrls(entry)) {
      if (normalizeUrlKey(candidate) === key) return null;
    }
  }
  return "Field 'jobUrl' must be a URL explicitly present in the current user supplied or target posting text. Check the source and copy the supplied URL exactly. Only leave it out if confirmed absent or explicitly excluded; ask if unverifiable.";
}

/** Shared deterministic pre-write verifier for the five local business write
 * tools. It performs no model calls and no intent guessing: evidence must be
 * an exact normalized substring of the current entity-scoped corpus. */
type WriteVerificationInput = {
  toolName: string;
  input: unknown;
  userId: string;
  messages?: readonly UIMessage[];
  pastedText?: string;
  fileTexts?: readonly { name: string; text: string }[];
  pageJobId?: string | null;
  runtimeState?: WriteGroundingRuntimeState;
  db?: Db;
};

export async function beforeWriteVerify(input: WriteVerificationInput): Promise<BeforeWriteVerifyResult> {
  const verified = await verifyEvidence(input);
  if (input.toolName !== "add_job" || !input.runtimeState || !isRecord(input.input)) return verified;
  const retries = input.runtimeState.addJobRetries ??= new AddJobRetries();
  return retries.check(input.input, verified, input.messages, input.pastedText);
}

async function verifyEvidence(input: WriteVerificationInput): Promise<BeforeWriteVerifyResult> {
  const raw = isRecord(input.input) ? input.input : {};
  const stripped = stripFieldEvidence({ ...raw });
  if (!GROUNDED_WRITE_SET.has(input.toolName)) {
    return { ok: true, input: stripped, evidence: {}, derivedEvidence: {}, groundedFields: [] };
  }
  const fields = governedFields(input.toolName, raw);
  if (fields.length === 0 && input.toolName !== "add_job" && input.toolName !== "update_job") {
    return { ok: true, input: stripped, evidence: {}, derivedEvidence: {}, groundedFields: [] };
  }

  const targetJobId = targetJobIdOf(input.toolName, raw, input.pageJobId);
  const corpus = await buildWriteScopedCorpus({
    userId: input.userId,
    messages: input.messages,
    pastedText: input.pastedText,
    fileTexts: input.fileTexts,
    pageJobId: input.toolName === "add_job" || input.toolName === "task_write" ? null : input.pageJobId,
    targetJobId,
    runtimeState: input.runtimeState,
    db: input.db,
  });
  const normalizedCorpus = corpus.map(normalizeGroundingText).filter(Boolean);

  if (input.toolName === "add_job" || input.toolName === "update_job") {
    const urlError = verifyJobUrl(raw, corpus);
    if (urlError) return { ok: false, validationError: urlError };
  }

  const evidence = isRecord(raw.fieldEvidence) ? raw.fieldEvidence : undefined;
  const acceptedEvidence: Record<string, string> = {};
  const derivedEvidence: Record<string, string> = {};
  const groundedFields: string[] = [];
  for (const field of fields) {
    const quote = evidenceFor(field, evidence);
    if (!quote) return { ok: false, validationError: validationErrorFor(field) };
    const normalizedQuote = normalizeGroundingText(quote);
    if (!normalizedQuote || !normalizedCorpus.some((entry) => entry.includes(normalizedQuote))) {
      return { ok: false, validationError: validationErrorFor(field, true) };
    }
    groundedFields.push(field.key);
    acceptedEvidence[field.key] = quote;
    if (classifyGroundedField(field, quote) === "GROUNDED_DERIVED") {
      derivedEvidence[field.key] = quote;
    }
  }
  return { ok: true, input: stripped, evidence: acceptedEvidence, derivedEvidence, groundedFields };
}

const CAS_EXEMPT_LONG_TEXT_FIELDS = new Set([
  "jobDescription",
  "notes",
  "reflectionText",
  "prepPoints",
  "reflectionItems",
]);

function emptyDatabaseValue(value: unknown): boolean {
  return value === null || value === undefined || value === "";
}

function snapshotText(value: unknown): string {
  const raw = typeof value === "string" ? value : JSON.stringify(value);
  const textValue = raw === undefined ? "null" : raw;
  return textValue.length > 240 ? `${textValue.slice(0, 237)}…` : textValue;
}

/** AWG-S3 deterministic read-set CAS. `preview.fieldDiffs[].before` is the
 * authoritative database value sampled by the diff preview; compare it with the
 * session watermark before any approval card or executor is allowed to proceed. */
export function applyObservedEntityCas(input: {
  entityKey: string | null | undefined;
  preview: AgentWriteDiffPreview;
  observedEntityState?: AgentConversationContextV1["observedEntityState"];
}): AgentWriteDiffPreview {
  const preview = input.preview;
  if (!input.entityKey || preview.noChanges || preview.fieldDiffs.length === 0) return preview;
  const state = normalizeObservedEntityState(input.observedEntityState);
  const observedEntity = state?.observedFields[input.entityKey];
  const conflicts: string[] = [];
  const latestSnapshot: AgentWriteCasConflict["latestSnapshot"] = {};
  const fieldDiffs = preview.fieldDiffs.map((diffRow) => {
    if (diffRow.field.includes(".") || CAS_EXEMPT_LONG_TEXT_FIELDS.has(diffRow.field)) return diffRow;
    const observed = observedEntity?.[diffRow.field];
    if (!observed) {
      if (!emptyDatabaseValue(diffRow.before)) {
        conflicts.push(diffRow.field);
        latestSnapshot[diffRow.field] = { value: diffRow.before };
      }
      return diffRow;
    }
    if (!observedValuesEqual(observed.value, diffRow.before)) {
      conflicts.push(diffRow.field);
      latestSnapshot[diffRow.field] = {
        value: diffRow.before,
        authority: observed.authority,
        observedAt: observed.observedAt,
      };
      return diffRow;
    }
    return observed.authority === "USER_CONFIRMED"
      ? { ...diffRow, wasUserConfirmed: true }
      : diffRow;
  });

  if (conflicts.length === 0) {
    return { ...preview, fieldDiffs };
  }
  const uniqueFields = [...new Set(conflicts)];
  const details = uniqueFields.map((field) => {
    const current = latestSnapshot[field]?.value;
    const prior = observedEntity?.[field]?.value;
    return `'${field}' database=${snapshotText(current)} lastObserved=${snapshotText(prior)}`;
  }).join("; ");
  const validationError = `Stale write blocked for ${input.entityKey}: ${details}. The database no longer matches this session's last observed value. Read the current entity or use the returned authoritative snapshot, then retry only if the user still wants the change.`;
  return {
    ...preview,
    fieldDiffs,
    casConflict: {
      entityKey: input.entityKey,
      fields: uniqueFields,
      latestSnapshot,
      validationError,
    },
  };
}

export function writeCasConflictPayload(
  toolName: string,
  input: unknown,
  conflict: AgentWriteCasConflict,
): Record<string, unknown> {
  return {
    ...writeGroundingValidationPayload(toolName, input, conflict.validationError),
    staleWrite: true,
    entityKey: conflict.entityKey,
    conflictFields: conflict.fields,
    latestSnapshot: conflict.latestSnapshot,
  };
}

export function hasDerivedGroundedEvidence(result: BeforeWriteVerifyResult | undefined): boolean {
  return Boolean(result?.ok && Object.keys(result.derivedEvidence).length > 0);
}

export function writeGroundingValidationPayload(
  toolName: string,
  input: unknown,
  validationError: string,
): Record<string, unknown> {
  if (toolName === "add_job") {
    return { created: false, resolutions: [], validationError };
  }
  if (toolName === "update_job") {
    return { updated: false, validationError };
  }
  if (toolName === "interview_write") {
    const action = isRecord(input) && typeof input.action === "string" ? input.action : "unknown";
    return { status: "failed", action, saved: false, message: validationError, validationError };
  }
  const action = isRecord(input) && typeof input.action === "string" ? input.action : undefined;
  return { status: "failed", ...(action ? { action } : {}), saved: false, message: validationError, validationError };
}
