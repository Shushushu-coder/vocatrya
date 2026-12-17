"use client";

import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import type { UIMessage } from "ai";
import { AGENT_NATIVE_TOOL_PART_TYPE } from "@/models/agent.model";
import type {
  AgentOperationProposalDTO,
  AgentProposalDerived,
} from "@/lib/agent/operationProposalContract";
import {
  isNotionAgentToolName,
  NOTION_WRITE_TOOL_NAMES,
} from "@/lib/extensions/notion/constants";
import { FEISHU_WRITE_TOOL_NAMES } from "@/lib/extensions/feishu/constants";
import { getOperationProposalsAction } from "@/actions/operationProposal.actions";
import { publishAgentEntityChanged } from "@/lib/agent/agentEntityChangedEvent";
import {
  dispatchQuestionsChanged,
  readQuestionsChangedOutcome,
} from "@/lib/questions/questionsChangedEvent";
import {
  dispatchDecksChanged,
  readDecksChangedOutcome,
} from "@/lib/decks/decksChangedEvent";

export type OperationProposalRef = {
  proposalId?: string | null;
  approvalId?: string | null;
};

export type OperationProposalSnapshot = {
  proposal: AgentOperationProposalDTO | null;
  /** No durable row has been hydrated yet. Initial transcript part data is
   * only a fallback while this is true. */
  loading: boolean;
  /** The row was requested repeatedly and does not exist for this user. */
  missing: boolean;
  /** The latest batch read failed; polling continues while the row is active. */
  failed: boolean;
};

/** Canonical `agentProposal.*` label key for one durable derived state. All
 * transcript layers use this same mapping so none can drift from the detail
 * card's authoritative status. */
export function operationProposalDerivedLabelKey(
  toolName: string,
  derived: AgentProposalDerived,
): string {
  if (derived === "running") {
    return isNotionAgentToolName(toolName) ? "running" : "runningGeneric";
  }
  if (derived === "succeeded") {
    return isNotionAgentToolName(toolName) ? "succeeded" : "succeededGeneric";
  }
  return derived;
}

type RefState = OperationProposalRef & {
  key: string;
  pinned: boolean;
  listeners: Set<() => void>;
  proposal: AgentOperationProposalDTO | null;
  missing: boolean;
  failed: boolean;
  misses: number;
  firstSeenAtMs: number;
  snapshot: OperationProposalSnapshot;
};

const ACTIVE_DERIVED: ReadonlySet<AgentProposalDerived> = new Set([
  "pending",
  "queued",
  "running",
  "cancelling",
]);
const ENTITY_NOTIFICATION_DERIVED: ReadonlySet<AgentProposalDerived> = new Set([
  "succeeded",
  "failed",
]);
const POLL_INTERVAL_MS = 2500;
const MISSING_AFTER_MISSES = 2;
const MISSING_GRACE_MS = 15_000;
const MAX_BATCH_IDENTITIES = 50;
const ENTITY_NOTIFICATION_STORAGE_KEY = "vocatrya:agent-entity-notified:v1";
const ENTITY_NOTIFICATION_STORAGE_LIMIT = 500;
const DETACHED_WRITE_TOOL_NAMES: ReadonlySet<string> = new Set([
  ...NOTION_WRITE_TOOL_NAMES,
  ...FEISHU_WRITE_TOOL_NAMES,
]);

/** Static transcript approvals own a durable proposal row only when they are
 * detached Notion/Feishu writes. Local business writes use that row only on
 * the native durable path, whose parts carry explicit proposal identities. */
export function isDetachedProposalWriteTool(toolName: string): boolean {
  return DETACHED_WRITE_TOOL_NAMES.has(toolName);
}

const INVALID_SNAPSHOT: OperationProposalSnapshot = Object.freeze({
  proposal: null,
  loading: false,
  missing: true,
  failed: false,
});
const refs = new Map<string, RefState>();
const proposalsById = new Map<string, AgentOperationProposalDTO>();
const processedEntityNotifications = new Set<string>();
let timer: ReturnType<typeof setTimeout> | null = null;
let inFlight: Promise<void> | null = null;
let flushQueued = false;

function validRef(ref: OperationProposalRef): boolean {
  return Boolean(ref.proposalId?.trim() || ref.approvalId?.trim());
}

function keyOf(ref: OperationProposalRef): string {
  return ref.proposalId?.trim()
    ? `proposal:${ref.proposalId.trim()}`
    : `approval:${ref.approvalId?.trim() ?? ""}`;
}

function snapshotOf(state: RefState): OperationProposalSnapshot {
  return {
    proposal: state.proposal,
    loading: !state.proposal && !state.missing,
    missing: state.missing,
    failed: state.failed,
  };
}

function matchesRef(dto: AgentOperationProposalDTO, ref: OperationProposalRef): boolean {
  return Boolean(
    (ref.proposalId && dto.id === ref.proposalId) ||
      (ref.approvalId && dto.approvalId === ref.approvalId),
  );
}

function sameDTO(a: AgentOperationProposalDTO, b: AgentOperationProposalDTO): boolean {
  if (a === b) return true;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

function emit(state: RefState): void {
  state.snapshot = snapshotOf(state);
  for (const listener of state.listeners) listener();
}

function findCachedProposal(ref: OperationProposalRef): AgentOperationProposalDTO | null {
  if (ref.proposalId) {
    const direct = proposalsById.get(ref.proposalId);
    if (direct) return direct;
  }
  for (const proposal of proposalsById.values()) {
    if (matchesRef(proposal, ref)) return proposal;
  }
  return null;
}

function ensureRef(ref: OperationProposalRef): RefState | null {
  if (!validRef(ref)) return null;
  const normalized: OperationProposalRef = {
    proposalId: ref.proposalId?.trim() || undefined,
    approvalId: ref.approvalId?.trim() || undefined,
  };
  const key = keyOf(normalized);
  const existing = refs.get(key);
  if (existing) {
    // A later caller may know both identities even though the first caller only
    // knew one. Keep the extra alias so one row updates every transcript ref.
    if (!existing.approvalId && normalized.approvalId) existing.approvalId = normalized.approvalId;
    if (!existing.proposalId && normalized.proposalId) existing.proposalId = normalized.proposalId;
    return existing;
  }
  const state: RefState = {
    ...normalized,
    key,
    pinned: false,
    listeners: new Set(),
    proposal: null,
    missing: false,
    failed: false,
    misses: 0,
    firstSeenAtMs: Date.now(),
    snapshot: {
      proposal: null,
      loading: true,
      missing: false,
      failed: false,
    },
  };
  const cached = findCachedProposal(normalized);
  if (cached) state.proposal = cached;
  state.snapshot = snapshotOf(state);
  refs.set(key, state);
  return state;
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function firstText(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function entityHint(dto: AgentOperationProposalDTO): { entity?: string; entityId?: string; entityIds?: string[] } {
  const outcome = recordOf(dto.outcome) ?? {};
  const input = recordOf(dto.input) ?? {};
  const pair = (entity: string, ...values: unknown[]) => {
    const id = firstText(...values);
    return id ? { entity, entityId: id } : { entity };
  };
  if (["add_job", "update_job", "update_application_status", "match_job"].includes(dto.toolName)) {
    return pair("job", outcome.jobId, outcome.jobOpportunityId, input.jobId, input.jobOpportunityId);
  }
  if (dto.toolName === "interview_write") return pair("interview", outcome.stepId, input.stepId);
  if (dto.toolName === "questions_write") {
    const itemIds = Array.isArray(outcome.items)
      ? [...new Set(outcome.items.flatMap((value) => {
          const item = recordOf(value);
          const id = item ? firstText(item.questionId, item.existingQuestionId) : undefined;
          return id ? [id] : [];
        }))].slice(0, 4)
      : [];
    const one = firstText(outcome.questionId, input.questionId, itemIds.length === 1 ? itemIds[0] : undefined);
    if (one) return pair("question", one);
    return itemIds.length > 0 ? { entity: "question", entityIds: itemIds } : pair("question", undefined);
  }
  if (dto.toolName === "deck_write") return pair("deck", outcome.deckId, input.deckId);
  if (dto.toolName === "task_write") return pair("task", outcome.taskId, input.taskId);
  if (dto.toolName === "job_note_write") return pair("job_note", outcome.noteId, input.noteId);
  if (dto.toolName === "reminder_write") return pair("reminder", outcome.reminderId, input.reminderId);
  if (dto.toolName === "save_contact") return pair("contact", outcome.contactId, input.contactId);
  if (dto.toolName === "resume_variant_write") return pair("resume_variant", outcome.variantId, input.variantId);
  if (dto.toolName === "automation_write") return pair("automation", outcome.automationId, input.automationId);
  if (dto.toolName === "today_plan") return { entity: "today_plan" };
  if (dto.toolName === "update_application_profile") return { entity: "profile" };
  return {};
}

function outcomeReportsPersistedChange(toolName: string, outcome: Record<string, unknown> | undefined): boolean {
  if (!outcome) return false;
  if (outcome.saved === false || outcome.noChanges === true) return false;
  if (outcome.error || outcome.validationError || outcome.displayError || outcome.message) return false;
  if (toolName === "today_plan") {
    return outcome.saved === true && Array.isArray(outcome.changed) && outcome.changed.length > 0;
  }
  if (outcome.saved === true || outcome.updated === true || outcome.created === true) return true;
  if (Array.isArray(outcome.changedFields) && outcome.changedFields.length > 0) return true;
  // Canonical match_job has no `saved` flag; its durable MatchAnalysis row is
  // itself the proof that a persisted entity changed.
  return typeof outcome.analysisId === "string" && outcome.analysisId.trim().length > 0;
}

function persistedEntityNotificationKeys(): Set<string> {
  if (typeof window === "undefined") return new Set();
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(ENTITY_NOTIFICATION_STORAGE_KEY) ?? "[]");
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((key): key is string => typeof key === "string" && key.length > 0 && key.length <= 240));
  } catch {
    return new Set();
  }
}

/** Claim one notification identity across remounts and app restarts. The
 * in-memory set is the fast path; localStorage is reread before each claim so
 * a second open transcript/tab cannot reuse a key already claimed after this
 * module was loaded. Storage is best-effort: if it is unavailable, the
 * per-session memory still prevents repeats. */
function claimEntityNotification(key: string): boolean {
  if (processedEntityNotifications.has(key)) return false;
  const persisted = persistedEntityNotificationKeys();
  if (persisted.has(key)) {
    processedEntityNotifications.add(key);
    return false;
  }
  processedEntityNotifications.add(key);
  if (typeof window !== "undefined") {
    try {
      const merged = [...persisted, ...processedEntityNotifications].filter((value, index, all) => all.indexOf(value) === index);
      window.localStorage.setItem(
        ENTITY_NOTIFICATION_STORAGE_KEY,
        JSON.stringify(merged.slice(-ENTITY_NOTIFICATION_STORAGE_LIMIT)),
      );
    } catch {
      // Private-mode or quota failures only weaken cross-restart dedupe.
    }
  }
  return true;
}

function publishEntityChangeIfNeeded(dto: AgentOperationProposalDTO): void {
  if (!ENTITY_NOTIFICATION_DERIVED.has(dto.derived)) return;
  const revision = typeof dto.revision === "number" ? dto.revision : 0;
  const key = `${dto.id}:${revision}`;
  const questionsDetail = dto.toolName === "questions_write"
    ? readQuestionsChangedOutcome(dto.outcome)
    : null;
  const decksDetail = dto.toolName === "deck_write"
    ? readDecksChangedOutcome(dto.outcome)
    : null;
  const changed = Boolean(questionsDetail || decksDetail) || (
    dto.toolName !== "questions_write" &&
    dto.toolName !== "deck_write" &&
    !isDetachedProposalWriteTool(dto.toolName) &&
    outcomeReportsPersistedChange(dto.toolName, recordOf(dto.outcome))
  );
  if (!changed || !claimEntityNotification(key)) return;
  if (questionsDetail) dispatchQuestionsChanged(questionsDetail);
  if (decksDetail) dispatchDecksChanged(decksDetail);
  publishAgentEntityChanged({
    proposalId: dto.id,
    revision,
    toolName: dto.toolName,
    ...entityHint(dto),
    at: new Date().toISOString(),
  });
}

function upsertOperationProposalDTO(dto: AgentOperationProposalDTO): void {
  if (!dto || typeof dto.id !== "string" || !dto.id) return;
  const cached = proposalsById.get(dto.id);
  if (
    cached &&
    typeof cached.revision === "number" &&
    typeof dto.revision === "number" &&
    dto.revision < cached.revision
  ) {
    return;
  }
  const nextCached = cached && sameDTO(cached, dto) ? cached : dto;
  proposalsById.set(dto.id, nextCached);
  for (const state of refs.values()) {
    if (!matchesRef(nextCached, state)) continue;
    const next = state.proposal && sameDTO(state.proposal, nextCached) ? state.proposal : nextCached;
    const changed =
      state.proposal !== next || state.missing || state.failed || state.misses !== 0;
    state.proposal = next;
    state.missing = false;
    state.failed = false;
    state.misses = 0;
    if (changed) emit(state);
  }
  publishEntityChangeIfNeeded(nextCached);
}

function isWatched(state: RefState): boolean {
  return state.pinned || state.listeners.size > 0;
}

function needsFetch(state: RefState): boolean {
  if (!isWatched(state) || state.missing) return false;
  if (!state.proposal) return true;
  if ((state.proposal.derived === "uncertain" || state.proposal.derived === "unverified") && state.proposal.manualResolution) return false;
  return ACTIVE_DERIVED.has(state.proposal.derived);
}

function batchRefs(): RefState[] {
  const batch: RefState[] = [];
  const identities = new Set<string>();
  for (const state of refs.values()) {
    if (!needsFetch(state)) continue;
    const stateIdentities = [state.proposalId, state.approvalId]
      .filter((id): id is string => Boolean(id));
    const additional = stateIdentities.filter((id) => !identities.has(id));
    if (batch.length > 0 && identities.size + additional.length > MAX_BATCH_IDENTITIES) break;
    for (const id of stateIdentities) identities.add(id);
    batch.push(state);
    if (identities.size >= MAX_BATCH_IDENTITIES) break;
  }
  return batch;
}

function hasActiveWork(): boolean {
  return [...refs.values()].some(needsFetch);
}

function schedulePoll(): void {
  if (timer || inFlight || !hasActiveWork()) return;
  timer = setTimeout(() => {
    timer = null;
    void flushOperationProposalState();
  }, POLL_INTERVAL_MS);
}

function requestFlush(): void {
  if (!hasActiveWork()) return;
  if (inFlight) {
    flushQueued = true;
    return;
  }
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = null;
    void flushOperationProposalState();
  }, 0);
}

function asProposalDTOArray(value: unknown): AgentOperationProposalDTO[] {
  if (!Array.isArray(value)) return [];
  return value.filter((row): row is AgentOperationProposalDTO =>
    Boolean(
      row &&
        typeof row === "object" &&
        typeof (row as { id?: unknown }).id === "string" &&
        typeof (row as { approvalId?: unknown }).approvalId === "string" &&
        typeof (row as { derived?: unknown }).derived === "string",
    ),
  );
}

async function flushOperationProposalState(): Promise<void> {
  if (inFlight) {
    flushQueued = true;
    return inFlight;
  }
  const batch = batchRefs();
  if (batch.length === 0) return;
  const proposalIds = [...new Set(batch.flatMap((state) => (state.proposalId ? [state.proposalId] : [])))];
  const approvalIds = [...new Set(batch.flatMap((state) => (state.approvalId ? [state.approvalId] : [])))];
  inFlight = (async () => {
    try {
      const result = await getOperationProposalsAction({ proposalIds, approvalIds });
      if (!result.success) {
        for (const state of batch) {
          state.failed = true;
          emit(state);
        }
        return;
      }
      const rows = asProposalDTOArray(result.data);
      for (const row of rows) upsertOperationProposalDTO(row);
      for (const state of batch) {
        if (state.proposal && rows.some((row) => matchesRef(row, state))) continue;
        if (state.proposal) {
          // The proposal identity may have been hydrated through the other
          // alias in this same batch. It is present even if this ref's direct
          // alias was not the lookup key that returned it.
          if (rows.some((row) => row.id === state.proposal?.id)) continue;
        }
        state.misses += 1;
        state.failed = false;
        if (
          state.misses >= MISSING_AFTER_MISSES &&
          !state.proposal &&
          Date.now() - state.firstSeenAtMs >= MISSING_GRACE_MS
        ) {
          state.missing = true;
        }
        emit(state);
      }
    } catch {
      for (const state of batch) {
        state.failed = true;
        emit(state);
      }
    } finally {
      inFlight = null;
      if (flushQueued) {
        flushQueued = false;
        requestFlush();
      } else {
        schedulePoll();
      }
    }
  })();
  return inFlight;
}

/** Subscribe one component to a durable proposal identity. Multiple callers
 * share the same batch poll; the initial tool-part status is only a fallback. */
export function useOperationProposal(
  ref: OperationProposalRef,
): OperationProposalSnapshot {
  const proposalId = ref.proposalId ?? null;
  const approvalId = ref.approvalId ?? null;
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      const state = ensureRef({ proposalId, approvalId });
      if (!state) return () => undefined;
      state.listeners.add(onStoreChange);
      if (state.listeners.size === 1 || !state.proposal) requestFlush();
      return () => {
        state.listeners.delete(onStoreChange);
        if (state.listeners.size === 0 && !state.pinned) refs.delete(state.key);
      };
    },
    [proposalId, approvalId],
  );
  const getSnapshot = useCallback(() => {
    const state = ensureRef({ proposalId, approvalId });
    return state?.snapshot ?? INVALID_SNAPSHOT;
  }, [proposalId, approvalId]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** Immediate upsert after decide/withdraw/repropose so the same user action
 * does not wait for the next poll tick. */
export function upsertOperationProposal(proposal: unknown): void {
  const rows = asProposalDTOArray([proposal]);
  if (rows[0]) upsertOperationProposalDTO(rows[0]);
  requestFlush();
}

/** Durable proposal identities visible in a transcript. Static tool approvals
 * are included only for detached Notion/Feishu writes, the tools whose API-path
 * approval lifecycle actually owns an AgentOperationProposal row; unrelated
 * approvals never enter the poll set. Native business parts carry their durable
 * proposal identity explicitly regardless of tool family. */
export function scanOperationProposalRefs(messages: readonly UIMessage[]): OperationProposalRef[] {
  const found = new Map<string, OperationProposalRef>();
  const add = (ref: OperationProposalRef) => {
    if (!validRef(ref)) return;
    const normalized = {
      proposalId: ref.proposalId?.trim() || undefined,
      approvalId: ref.approvalId?.trim() || undefined,
    };
    const key = keyOf(normalized);
    const existing = found.get(key);
    if (existing) {
      if (!existing.approvalId && normalized.approvalId) existing.approvalId = normalized.approvalId;
      if (!existing.proposalId && normalized.proposalId) existing.proposalId = normalized.proposalId;
    } else {
      found.set(key, normalized);
    }
  };
  for (const message of messages) {
    for (const rawPart of message.parts ?? []) {
      const part = rawPart as {
        type?: string;
        data?: unknown;
        approval?: unknown;
      };
      if (part.type === AGENT_NATIVE_TOOL_PART_TYPE && part.data && typeof part.data === "object") {
        const data = part.data as Record<string, unknown>;
        add({
          proposalId: typeof data.proposalId === "string" ? data.proposalId : undefined,
          approvalId: typeof data.approvalId === "string" ? data.approvalId : undefined,
        });
        continue;
      }
      if (typeof part.type === "string" && part.type.startsWith("tool-")) {
        const toolName = part.type.slice("tool-".length);
        if (!isDetachedProposalWriteTool(toolName)) continue;
        const approval = part.approval as { id?: unknown } | undefined;
        if (approval && typeof approval.id === "string") {
          add({ approvalId: approval.id });
        }
      }
    }
  }
  return [...found.values()];
}

export type OperationProposalLookup = (ref: OperationProposalRef) => OperationProposalSnapshot;

function sameProposalRefs(left: readonly OperationProposalRef[], right: readonly OperationProposalRef[]): boolean {
  return left.length === right.length && left.every((ref, index) => {
    const other = right[index];
    return other &&
      keyOf(ref) === keyOf(other) &&
      (ref.proposalId ?? "") === (other.proposalId ?? "") &&
      (ref.approvalId ?? "") === (other.approvalId ?? "");
  });
}

function emptyLookupSnapshot(): OperationProposalSnapshot {
  return { proposal: null, loading: true, missing: false, failed: false };
}

/** Pin every durable proposal visible in this transcript. Pinning survives
 * card collapse, conversation switches and remounts for the lifetime of this
 * app session, which is what lets first sync after settlement publish exactly
 * one entity-change notification. */
export function usePinnedOperationProposalLookup(
  messages: readonly UIMessage[],
): OperationProposalLookup {
  const scannedNow = useMemo(() => scanOperationProposalRefs(messages), [messages]);
  const stableScannedRef = useRef(scannedNow);
  if (!sameProposalRefs(stableScannedRef.current, scannedNow)) {
    stableScannedRef.current = scannedNow;
  }
  // Streaming appends new message objects constantly. Keep the ref list
  // identity stable while its durable identities are unchanged so pinning does
  // not reset the shared poll timer back to zero on every token.
  const scanned = stableScannedRef.current;
  useEffect(() => {
    const cleanups = scanned.map((ref) => {
      const state = ensureRef(ref);
      if (!state) return () => undefined;
      // Deliberately never unpin: terminal rows need no polling, while active
      // rows keep syncing even after their card is collapsed or the user
      // temporarily opens another conversation.
      state.pinned = true;
      const listener = () => undefined;
      state.listeners.add(listener);
      requestFlush();
      return () => {
        state.listeners.delete(listener);
      };
    });
    return () => {
      for (const cleanup of cleanups) cleanup();
    };
  }, [scanned]);

  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      const cleanups = scanned.map((ref) => {
        const state = ensureRef(ref);
        if (!state) return () => undefined;
        state.listeners.add(onStoreChange);
        return () => state.listeners.delete(onStoreChange);
      });
      return () => {
        for (const cleanup of cleanups) cleanup();
      };
    },
    [scanned],
  );
  // The lookup is keyed by the union of pinned snapshots. Its exact value is
  // only a version token; callers read the current row from the store below.
  const version = useSyncExternalStore(
    subscribe,
    () => scanned.map((ref) => ensureRef(ref)?.snapshot).filter(Boolean).map((snapshot) => JSON.stringify(snapshot)).join("|"),
    () => "",
  );
  void version;
  return useCallback((ref: OperationProposalRef) => {
    const state = validRef(ref) ? refs.get(keyOf(ref)) ?? ensureRef(ref) : null;
    return state?.snapshot ?? emptyLookupSnapshot();
  }, []);
}

/** Test-only reset for jsdom component specs; production code never clears
 * the dedupe memory because doing so would re-notify entity refreshes. */
export function resetOperationProposalStateForTests(): void {
  if (timer) clearTimeout(timer);
  timer = null;
  inFlight = null;
  flushQueued = false;
  refs.clear();
  proposalsById.clear();
  processedEntityNotifications.clear();
  if (typeof window !== "undefined") {
    try {
      window.localStorage.removeItem(ENTITY_NOTIFICATION_STORAGE_KEY);
    } catch {
      // Test cleanup is best-effort in restricted storage modes.
    }
  }
}
