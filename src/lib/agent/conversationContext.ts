import type { UIMessage } from "ai";
import type { PageContext } from "@/models/agent.model";
import { isPermissionMode, type PermissionMode } from "./preferences";
import { mergeToolGroupIds, normalizeToolGroupIds, type ToolGroupId } from "./toolGroups";

export const AGENT_CONVERSATION_CONTEXT_VERSION = 1 as const;
export const AGENT_CONTEXT_KINDS = ["job", "resume"] as const;
export type AgentContextKind = (typeof AGENT_CONTEXT_KINDS)[number];
export type AgentContextSource = "AUTO" | "MANUAL";

export type AgentConversationContextItem = {
  kind: AgentContextKind;
  entityId: string;
  labelSnapshot: string;
  source: AgentContextSource;
};

export type ObservedEntityAuthority = "OBSERVED" | "USER_CONFIRMED";
export type WorkspaceTruthPath = "api" | "codex";

export type ObservedEntityFieldState = {
  value: unknown;
  authority: ObservedEntityAuthority;
  observedAt: string;
};

export type WorkspaceTruthDeltaEntry = {
  entity: string;
  entityId?: string;
  source: "user_edit" | "approval_edit" | "cross_path_write";
  updatedFields: Record<string, { before: unknown; after: unknown }>;
  detectedAt: string;
  notifiedPaths?: WorkspaceTruthPath[];
};

export type ObservedEntityStateV1 = {
  version: 1;
  observedFields: Record<string, Record<string, ObservedEntityFieldState>>;
  truthDelta?: Record<string, WorkspaceTruthDeltaEntry>;
};

/** AWR-S3 bounded per-conversation delivery ledger for durable proposal
 * receipts. Keys are proposal ids; each entry applies only to one revision,
 * so a later decision/execution revision is delivered again on both paths. */
export type OperationProposalReceiptCursor = {
  /** Authoritative terminal watermark ordering key (normally `updatedAt`;
   * approved-but-undispatched expiry uses its `expiresAt`). */
  updatedAt: string;
  /** Tie-breaker for rows terminalized in the same database write. */
  proposalId: string;
};

export type OperationProposalReceiptStateV1 = {
  version: 1;
  delivered: Record<string, {
    revision: number;
    paths: WorkspaceTruthPath[];
  }>;
  /** Per-path monotone watermarks. They prevent bounded-key eviction from
   * resurfacing ancient receipts; keyed entries still enforce exact
   * `(proposalId, revision, path)` dedupe inside the retained window. */
  cursors?: Partial<Record<WorkspaceTruthPath, OperationProposalReceiptCursor>>;
};

export type AgentConversationContextV1 = {
  version: 1;
  items: AgentConversationContextItem[];
  /** Creation-time choice; never updated by a model or context picker. */
  permissionMode?: PermissionMode;
  /**
   * 1A diagnostic/fallback opt-out: when explicitly true at creation time,
   * Codex ACCOUNT_LOGIN roles run on APP_ORCHESTRATED instead of defaulting to
   * NATIVE_CODEX_V1. Never flipped silently on runtime failures.
   */
  forceAppOrchestrated?: boolean;
  /** VOCA-S1 monotonically unlocked on-demand tool groups. */
  unlockedToolGroups?: ToolGroupId[];
  /** VOCA-S2 active inline skill; explicit null records a user close. */
  activeSkillId?: string | null;
  /** AWG-S3 bounded per-session read/write watermark ledger. */
  observedEntityState?: ObservedEntityStateV1;
  /** AWR-S3 per-path durable-proposal receipt delivery ledger. */
  operationProposalReceipts?: OperationProposalReceiptStateV1;
};

export type ObservedEntityStateSource =
  | ObservedEntityStateV1
  | undefined
  | (() => ObservedEntityStateV1 | undefined);

export function resolveObservedEntityState(
  source: ObservedEntityStateSource,
): ObservedEntityStateV1 | undefined {
  return typeof source === "function" ? source() : source;
}

export const EMPTY_CONVERSATION_CONTEXT: AgentConversationContextV1 = {
  version: 1,
  items: [],
};

export const CONVERSATION_TITLE_MAX = 80;

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function normalizeTitleText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

export function truncateTitle(
  value: string,
  max = CONVERSATION_TITLE_MAX,
): string {
  const normalized = normalizeTitleText(value);
  if (normalized.length <= max) return normalized;
  return `${normalized.slice(0, Math.max(1, max - 1)).trimEnd()}…`;
}

export function isClearlyUsefulLabel(
  label: string,
  entityId?: string,
): boolean {
  const normalized = normalizeTitleText(label);
  if (!normalized) return false;
  if (entityId && normalized === entityId) return false;
  if (UUID_RE.test(normalized)) return false;
  return true;
}

export function contextItemKey(item: {
  kind: string;
  entityId: string;
}): string {
  return `${item.kind}:${item.entityId}`;
}

export function deriveConversationTitle(input: {
  context?: AgentConversationContextV1 | null;
  firstUserText?: string | null;
}): string | null {
  const primary = input.context?.items.find((item) =>
    isClearlyUsefulLabel(item.labelSnapshot, item.entityId),
  );
  if (primary) return truncateTitle(primary.labelSnapshot);
  if (!input.firstUserText) return null;
  const text = truncateTitle(input.firstUserText);
  return text || null;
}

export function firstUserMessageText(
  messages: Array<{
    role?: string;
    parts?: Array<{ type?: string; text?: string }>;
  }>,
): string | null {
  for (const message of messages) {
    if (message.role !== "user") continue;
    const text = (message.parts ?? [])
      .filter((part) => part.type === "text" && typeof part.text === "string")
      .map((part) => part.text ?? "")
      .join(" ");
    const normalized = normalizeTitleText(text);
    if (normalized) return normalized;
  }
  return null;
}

export function titleFallbackFromMessages(messagesJson: string): string | null {
  try {
    const messages = JSON.parse(messagesJson) as unknown;
    if (!Array.isArray(messages)) return null;
    const text = firstUserMessageText(messages);
    return text ? truncateTitle(text) : null;
  } catch {
    return null;
  }
}

export function titleFallbackFromUiMessages(
  messages: UIMessage[],
): string | null {
  const text = firstUserMessageText(messages);
  return text ? truncateTitle(text) : null;
}

function normalizeActiveSkillId(value: unknown): string | null | undefined {
  if (value === null) return null;
  if (typeof value !== "string") return undefined;
  const normalized = value.trim();
  if (normalized === "action-pilot") return null;
  return /^[a-z0-9][a-z0-9_-]{0,79}$/i.test(normalized) ? normalized : undefined;
}

export const OBSERVED_ENTITY_STATE_MAX_ENTITIES = 24;
export const OBSERVED_ENTITY_STATE_MAX_FIELDS_PER_ENTITY = 32;
export const OBSERVED_ENTITY_STATE_MAX_VALUE_CHARS = 1000;
const OBSERVED_ENTITY_KEY_RE = /^[a-z][a-z0-9_-]*:[^\s:]{1,150}$/i;
const OBSERVED_FIELD_KEY_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,79}$/;

function normalizeObservedValue(value: unknown): unknown {
  if (value === undefined) return null;
  if (value === null || typeof value === "number" || typeof value === "boolean") {
    return typeof value === "number" && !Number.isFinite(value) ? null : value;
  }
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") {
    return value.length > OBSERVED_ENTITY_STATE_MAX_VALUE_CHARS
      ? value.slice(0, OBSERVED_ENTITY_STATE_MAX_VALUE_CHARS)
      : value;
  }
  try {
    const json = JSON.stringify(value);
    if (!json) return null;
    return json.length <= OBSERVED_ENTITY_STATE_MAX_VALUE_CHARS
      ? JSON.parse(json) as unknown
      : null;
  } catch {
    return null;
  }
}

function normalizeObservedAt(value: unknown): string {
  if (typeof value !== "string") return new Date(0).toISOString();
  const ms = new Date(value).getTime();
  return Number.isNaN(ms) ? new Date(0).toISOString() : new Date(ms).toISOString();
}

export function normalizeObservedEntityState(value: unknown): ObservedEntityStateV1 | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as { version?: unknown; observedFields?: unknown; truthDelta?: unknown };
  if (raw.version !== 1 || !raw.observedFields || typeof raw.observedFields !== "object" || Array.isArray(raw.observedFields)) return undefined;
  const observedFields: ObservedEntityStateV1["observedFields"] = {};
  for (const [entityKey, fieldsRaw] of Object.entries(raw.observedFields as Record<string, unknown>)) {
    if (!OBSERVED_ENTITY_KEY_RE.test(entityKey) || !fieldsRaw || typeof fieldsRaw !== "object" || Array.isArray(fieldsRaw)) continue;
    const fields: Record<string, ObservedEntityFieldState> = {};
    for (const [field, stateRaw] of Object.entries(fieldsRaw as Record<string, unknown>)) {
      if (!OBSERVED_FIELD_KEY_RE.test(field) || !stateRaw || typeof stateRaw !== "object" || Array.isArray(stateRaw)) continue;
      const state = stateRaw as Record<string, unknown>;
      if (state.authority !== "OBSERVED" && state.authority !== "USER_CONFIRMED") continue;
      fields[field] = {
        value: normalizeObservedValue(state.value),
        authority: state.authority,
        observedAt: normalizeObservedAt(state.observedAt),
      };
      if (Object.keys(fields).length >= OBSERVED_ENTITY_STATE_MAX_FIELDS_PER_ENTITY) break;
    }
    if (Object.keys(fields).length > 0) observedFields[entityKey] = fields;
    if (Object.keys(observedFields).length >= OBSERVED_ENTITY_STATE_MAX_ENTITIES) break;
  }
  if (Object.keys(observedFields).length === 0) return undefined;
  const truthDelta: Record<string, WorkspaceTruthDeltaEntry> = {};
  if (raw.truthDelta && typeof raw.truthDelta === "object" && !Array.isArray(raw.truthDelta)) {
    for (const [entityKey, entryRaw] of Object.entries(raw.truthDelta as Record<string, unknown>)) {
      if (!OBSERVED_ENTITY_KEY_RE.test(entityKey) || !entryRaw || typeof entryRaw !== "object" || Array.isArray(entryRaw)) continue;
      const entry = entryRaw as Record<string, unknown>;
      if (entry.source !== "user_edit" && entry.source !== "approval_edit" && entry.source !== "cross_path_write") continue;
      const updatedFields: WorkspaceTruthDeltaEntry["updatedFields"] = {};
      if (entry.updatedFields && typeof entry.updatedFields === "object" && !Array.isArray(entry.updatedFields)) {
        for (const [field, changeRaw] of Object.entries(entry.updatedFields as Record<string, unknown>)) {
          if (!OBSERVED_FIELD_KEY_RE.test(field) || !changeRaw || typeof changeRaw !== "object" || Array.isArray(changeRaw)) continue;
          const change = changeRaw as Record<string, unknown>;
          updatedFields[field] = { before: normalizeObservedValue(change.before), after: normalizeObservedValue(change.after) };
        }
      }
      if (Object.keys(updatedFields).length === 0) continue;
      const notifiedPaths = Array.isArray(entry.notifiedPaths)
        ? entry.notifiedPaths.filter((path): path is WorkspaceTruthPath => path === "api" || path === "codex")
        : [];
      truthDelta[entityKey] = {
        entity: typeof entry.entity === "string" && entry.entity.trim() ? entry.entity.trim().slice(0, 40) : entityKey.split(":", 1)[0]!,
        ...(typeof entry.entityId === "string" && entry.entityId.trim() ? { entityId: entry.entityId.trim().slice(0, 160) } : {}),
        source: entry.source,
        updatedFields,
        detectedAt: normalizeObservedAt(entry.detectedAt),
        ...(notifiedPaths.length > 0 ? { notifiedPaths: [...new Set(notifiedPaths)] } : {}),
      };
    }
  }
  return {
    version: 1,
    observedFields,
    ...(Object.keys(truthDelta).length > 0 ? { truthDelta } : {}),
  };
}

export const OPERATION_PROPOSAL_RECEIPT_STATE_MAX_ENTRIES = 32;
const OPERATION_PROPOSAL_RECEIPT_ID_RE = /^[^\s:]{1,120}$/;

export function normalizeOperationProposalReceiptState(
  value: unknown,
): OperationProposalReceiptStateV1 | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as { version?: unknown; delivered?: unknown };
  if (raw.version !== 1 || !raw.delivered || typeof raw.delivered !== "object" || Array.isArray(raw.delivered)) return undefined;
  const entries: Array<[string, { revision: number; paths: WorkspaceTruthPath[] }]> = [];
  for (const [proposalId, entryRaw] of Object.entries(raw.delivered as Record<string, unknown>)) {
    if (!OPERATION_PROPOSAL_RECEIPT_ID_RE.test(proposalId) || !entryRaw || typeof entryRaw !== "object" || Array.isArray(entryRaw)) continue;
    const entry = entryRaw as Record<string, unknown>;
    if (typeof entry.revision !== "number" || !Number.isInteger(entry.revision) || entry.revision < 0) continue;
    const paths = Array.isArray(entry.paths)
      ? [...new Set(entry.paths.filter((path): path is WorkspaceTruthPath => path === "api" || path === "codex"))]
      : [];
    if (paths.length === 0) continue;
    entries.push([proposalId, { revision: entry.revision, paths }]);
  }
  const cursors: NonNullable<OperationProposalReceiptStateV1["cursors"]> = {};
  const rawCursors = (raw as { cursors?: unknown }).cursors;
  if (rawCursors && typeof rawCursors === "object" && !Array.isArray(rawCursors)) {
    for (const path of ["api", "codex"] as const) {
      const cursorRaw = (rawCursors as Record<string, unknown>)[path];
      if (!cursorRaw || typeof cursorRaw !== "object" || Array.isArray(cursorRaw)) continue;
      const cursor = cursorRaw as Record<string, unknown>;
      if (typeof cursor.updatedAt !== "string" || Number.isNaN(new Date(cursor.updatedAt).getTime())) continue;
      if (typeof cursor.proposalId !== "string" || !OPERATION_PROPOSAL_RECEIPT_ID_RE.test(cursor.proposalId)) continue;
      cursors[path] = {
        updatedAt: new Date(cursor.updatedAt).toISOString(),
        proposalId: cursor.proposalId,
      };
    }
  }
  if (entries.length === 0 && Object.keys(cursors).length === 0) return undefined;
  return {
    version: 1,
    delivered: Object.fromEntries(entries.slice(-OPERATION_PROPOSAL_RECEIPT_STATE_MAX_ENTRIES)) as OperationProposalReceiptStateV1["delivered"],
    ...(Object.keys(cursors).length > 0 ? { cursors } : {}),
  };
}

/** Merge delivered receipt markers without disturbing any other context
 * field. A newer revision deliberately starts with an empty path set; carrying
 * old paths forward would suppress the new decision/execution receipt. */
function receiptCursorMs(updatedAt: string): number {
  const ms = new Date(updatedAt).getTime();
  return Number.isNaN(ms) ? 0 : ms;
}

export function compareOperationProposalReceiptCursors(
  left: OperationProposalReceiptCursor,
  right: OperationProposalReceiptCursor,
): number {
  const byTime = receiptCursorMs(left.updatedAt) - receiptCursorMs(right.updatedAt);
  if (byTime !== 0) return byTime;
  return left.proposalId.localeCompare(right.proposalId);
}

export function contextWithOperationProposalReceiptDeliveries(
  context: AgentConversationContextV1,
  deliveries: readonly {
    proposalId: string;
    revision: number;
    path: WorkspaceTruthPath;
    terminalAt: string;
  }[],
): AgentConversationContextV1 {
  if (deliveries.length === 0) return context;
  const prior = normalizeOperationProposalReceiptState(context.operationProposalReceipts) ?? {
    version: 1 as const,
    delivered: {},
  };
  const delivered: OperationProposalReceiptStateV1["delivered"] = { ...prior.delivered };
  const cursors: NonNullable<OperationProposalReceiptStateV1["cursors"]> = { ...(prior.cursors ?? {}) };
  for (const delivery of deliveries) {
    if (!OPERATION_PROPOSAL_RECEIPT_ID_RE.test(delivery.proposalId)) continue;
    if (!Number.isInteger(delivery.revision) || delivery.revision < 0) continue;
    const existing = delivered[delivery.proposalId];
    const paths = existing && existing.revision === delivery.revision
      ? [...new Set([...existing.paths, delivery.path])]
      : [delivery.path];
    delete delivered[delivery.proposalId];
    delivered[delivery.proposalId] = { revision: delivery.revision, paths };
    const terminalAt = new Date(delivery.terminalAt);
    if (!Number.isNaN(terminalAt.getTime())) {
      const candidate = {
        updatedAt: terminalAt.toISOString(),
        proposalId: delivery.proposalId,
      };
      const priorCursor = cursors[delivery.path];
      if (!priorCursor || compareOperationProposalReceiptCursors(candidate, priorCursor) > 0) {
        cursors[delivery.path] = candidate;
      }
    }
  }
  const bounded = Object.fromEntries(
    Object.entries(delivered).slice(-OPERATION_PROPOSAL_RECEIPT_STATE_MAX_ENTRIES),
  ) as OperationProposalReceiptStateV1["delivered"];
  return {
    ...context,
    operationProposalReceipts: { version: 1, delivered: bounded, cursors },
  };
}

function cloneContextWithObservedState(
  context: AgentConversationContextV1,
  observedEntityState: ObservedEntityStateV1 | undefined,
): AgentConversationContextV1 {
  return {
    ...context,
    ...(observedEntityState ? { observedEntityState } : {}),
  };
}

export function contextWithObservedEntityFields(input: {
  context: AgentConversationContextV1;
  entityKey: string;
  fields: Record<string, unknown>;
  authority: ObservedEntityAuthority;
  observedAt?: string;
}): AgentConversationContextV1 {
  if (!OBSERVED_ENTITY_KEY_RE.test(input.entityKey) || Object.keys(input.fields).length === 0) return input.context;
  const now = normalizeObservedAt(input.observedAt ?? new Date().toISOString());
  const priorState = normalizeObservedEntityState(input.context.observedEntityState) ?? { version: 1 as const, observedFields: {} };
  const nextFields: Record<string, ObservedEntityFieldState> = { ...(priorState.observedFields[input.entityKey] ?? {}) };
  let changed = false;
  for (const [field, value] of Object.entries(input.fields)) {
    if (!OBSERVED_FIELD_KEY_RE.test(field)) continue;
    const normalized = normalizeObservedValue(value);
    const prior = nextFields[field];
    const unchanged = prior !== undefined && JSON.stringify(prior.value) === JSON.stringify(normalized);
    nextFields[field] = {
      value: normalized,
      authority: unchanged && prior.authority === "USER_CONFIRMED" && input.authority === "OBSERVED" ? "USER_CONFIRMED" : input.authority,
      observedAt: now,
    };
    changed = true;
  }
  if (!changed) return input.context;
  const entries = Object.entries(priorState.observedFields).filter(([key]) => key !== input.entityKey);
  entries.push([input.entityKey, nextFields]);
  entries.sort((a, b) => {
    const maxAt = (fields: Record<string, ObservedEntityFieldState>) => Object.values(fields).reduce((max, field) => Math.max(max, new Date(field.observedAt).getTime()), 0);
    return maxAt(a[1]) - maxAt(b[1]);
  });
  const observedFields = Object.fromEntries(entries.slice(-OBSERVED_ENTITY_STATE_MAX_ENTITIES)) as ObservedEntityStateV1["observedFields"];
  for (const key of Object.keys(observedFields)) {
    const fieldEntries = Object.entries(observedFields[key]!);
    if (fieldEntries.length > OBSERVED_ENTITY_STATE_MAX_FIELDS_PER_ENTITY) {
      fieldEntries.sort((a, b) => new Date(a[1].observedAt).getTime() - new Date(b[1].observedAt).getTime());
      observedFields[key] = Object.fromEntries(fieldEntries.slice(-OBSERVED_ENTITY_STATE_MAX_FIELDS_PER_ENTITY)) as Record<string, ObservedEntityFieldState>;
    }
  }
  return cloneContextWithObservedState(input.context, {
    version: 1,
    observedFields,
    ...(priorState.truthDelta ? { truthDelta: priorState.truthDelta } : {}),
  });
}

export function contextWithWorkspaceTruthDelta(input: {
  context: AgentConversationContextV1;
  entityKey: string;
  source: WorkspaceTruthDeltaEntry["source"];
  updatedFields: Record<string, { before: unknown; after: unknown }>;
  detectedAt?: string;
}): AgentConversationContextV1 {
  if (!OBSERVED_ENTITY_KEY_RE.test(input.entityKey) || Object.keys(input.updatedFields).length === 0) return input.context;
  const priorState = normalizeObservedEntityState(input.context.observedEntityState) ?? { version: 1 as const, observedFields: {} };
  const separator = input.entityKey.indexOf(":");
  const entity = separator >= 0 ? input.entityKey.slice(0, separator) : input.entityKey;
  const entityId = separator >= 0 ? input.entityKey.slice(separator + 1) : "";
  const entry: WorkspaceTruthDeltaEntry = {
    entity,
    ...(entityId ? { entityId } : {}),
    source: input.source,
    updatedFields: Object.fromEntries(Object.entries(input.updatedFields).slice(0, OBSERVED_ENTITY_STATE_MAX_FIELDS_PER_ENTITY).map(([field, change]) => [
      field,
      { before: normalizeObservedValue(change.before), after: normalizeObservedValue(change.after) },
    ])),
    detectedAt: normalizeObservedAt(input.detectedAt ?? new Date().toISOString()),
  };
  const truthDeltaEntries = Object.entries(priorState.truthDelta ?? {}).filter(([key]) => key !== input.entityKey);
  truthDeltaEntries.push([input.entityKey, entry]);
  const truthDelta = Object.fromEntries(truthDeltaEntries.slice(-OBSERVED_ENTITY_STATE_MAX_ENTITIES)) as Record<string, WorkspaceTruthDeltaEntry>;
  return cloneContextWithObservedState(input.context, {
    version: 1,
    observedFields: priorState.observedFields,
    truthDelta,
  });
}

export function workspaceTruthDeltaForPath(
  context: AgentConversationContextV1 | undefined,
  path: WorkspaceTruthPath,
): { entries: Array<[string, WorkspaceTruthDeltaEntry]>; context: AgentConversationContextV1 } {
  if (!context) return { entries: [], context: context ?? { version: 1, items: [] } };
  const state = normalizeObservedEntityState(context.observedEntityState);
  const entries = Object.entries(state?.truthDelta ?? {}).filter(([, entry]) => !(entry.notifiedPaths ?? []).includes(path));
  if (!state || entries.length === 0) return { entries: [], context };
  const truthDelta = Object.fromEntries(Object.entries(state.truthDelta ?? {}).map(([key, entry]) => {
    if (!entries.some(([hit]) => hit === key)) return [key, entry] as const;
    return [key, { ...entry, notifiedPaths: [...new Set([...(entry.notifiedPaths ?? []), path])] }] as const;
  }));
  return {
    entries,
    context: cloneContextWithObservedState(context, {
      version: 1,
      observedFields: state.observedFields,
      truthDelta,
    }),
  };
}

export function observedValuesEqual(left: unknown, right: unknown): boolean {
  return JSON.stringify(normalizeObservedValue(left)) === JSON.stringify(normalizeObservedValue(right));
}

export type ObservedEntityCapture = {
  entityKey: string;
  fields: Record<string, unknown>;
  userConfirmedFields?: string[];
};

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function compactFields(fields: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
}

function jobObservedFields(job: Record<string, unknown>): Record<string, unknown> {
  return compactFields({
    company: job.company,
    jobTitle: job.title ?? job.jobTitle,
    location: job.location,
    source: job.source,
    jobType: job.jobType,
    workplaceType: job.workplaceType,
    jobUrl: job.jobUrl,
    salaryRange: job.salaryRange,
    dueDate: job.dueDate,
    deadlineOn: job.deadlineOn,
    status: job.status,
    appliedDate: job.appliedDate,
  });
}

function scalarObjectFields(value: unknown, allowed?: readonly string[]): Record<string, unknown> {
  if (!isObject(value)) return {};
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (allowed && !allowed.includes(key)) continue;
    if (item === null || typeof item === "string" || typeof item === "number" || typeof item === "boolean") out[key] = item;
  }
  return out;
}

/** Extracts the bounded field watermark exposed by successful read/write tool
 * receipts. Long free text is deliberately not CAS-tracked here; exact-patch
 * validation owns those fields. */
export function observedEntityCapturesFromToolOutput(
  toolName: string,
  input: unknown,
  output: unknown,
): ObservedEntityCapture[] {
  if (!isObject(output) || output.status === "failed" || output.status === "unavailable" || output.updated === false || output.saved === false) return [];
  const captures: ObservedEntityCapture[] = [];
  if (toolName === "get_job" || toolName === "list_jobs") {
    const jobs = [
      ...(isObject(output.job) ? [output.job] : []),
      ...(Array.isArray(output.jobs) ? output.jobs.filter(isObject) : []),
    ];
    for (const job of jobs) {
      if (typeof job.id !== "string" || !job.id.trim()) continue;
      const fields = jobObservedFields(job);
      if (Object.keys(fields).length > 0) captures.push({ entityKey: `job:${job.id.trim()}`, fields });
    }
    return captures;
  }
  if (toolName === "list_interviews" && Array.isArray(output.interviews)) {
    for (const round of output.interviews.filter(isObject)) {
      if (typeof round.stepId !== "string" || !round.stepId.trim()) continue;
      const fields = compactFields({
        label: round.label,
        status: round.status,
        scheduledAt: round.scheduledAt,
        format: round.format,
        result: round.result,
      });
      if (Object.keys(fields).length > 0) captures.push({ entityKey: `interview:${round.stepId.trim()}`, fields });
    }
    return captures;
  }
  if (toolName === "list_tasks" && Array.isArray(output.tasks)) {
    for (const task of output.tasks.filter(isObject)) {
      if (typeof task.id !== "string" || !task.id.trim()) continue;
      captures.push({
        entityKey: `task:${task.id.trim()}`,
        fields: compactFields({
          title: task.title,
          description: task.description,
          status: task.status,
          priority: task.priority,
          percentComplete: task.percentComplete,
          dueOn: task.dueOn,
        }),
      });
    }
    return captures;
  }
  if (toolName === "get_application_profile") {
    const candidate = scalarObjectFields(output.profile);
    if (Object.keys(candidate).length > 0) captures.push({ entityKey: "profile:candidate_profile", fields: candidate });
    const preference = scalarObjectFields(output.preference);
    if (Object.keys(preference).length > 0) captures.push({ entityKey: "profile:job_search_preference", fields: preference });
    return captures;
  }
  // DECK-STUDIO-S3: reads and write receipts alike expose the same five
  // top-level watermark fields, so both pin `deck:${deckId}` against exactly
  // the truth the model saw/produced. updatedAt rides along for freshness
  // reasoning even though it never participates in a written-field CAS diff.
  if (toolName === "list_decks" && Array.isArray(output.decks)) {
    for (const deck of output.decks.filter(isObject)) {
      if (typeof deck.id !== "string" || !deck.id.trim()) continue;
      const fields = compactFields({
        title: deck.title,
        category: deck.category,
        themeId: deck.themeId,
        updatedAt: deck.updatedAt,
        slidesHash: deck.slidesHash,
      });
      if (Object.keys(fields).length > 0) captures.push({ entityKey: `deck:${deck.id.trim()}`, fields });
    }
    return captures;
  }
  if (toolName === "get_deck" && isObject(output.deck)) {
    const deck = output.deck;
    if (typeof deck.id === "string" && deck.id.trim()) {
      const fields = compactFields({
        title: deck.title,
        category: deck.category,
        themeId: deck.themeId,
        updatedAt: deck.updatedAt,
        slidesHash: deck.slidesHash,
      });
      if (Object.keys(fields).length > 0) captures.push({ entityKey: `deck:${deck.id.trim()}`, fields });
    }
    return captures;
  }
  if (toolName === "deck_write" && typeof output.deckId === "string" && output.deckId.trim()) {
    const fields = compactFields({
      title: output.title,
      category: output.category,
      themeId: output.themeId,
      updatedAt: output.updatedAt,
      slidesHash: output.slidesHash,
    });
    const edited = isObject(output.userEditedFields) ? output.userEditedFields : {};
    const userConfirmedFields = Object.keys(fields).filter((field) =>
      field === "slidesHash"
        ? edited.slides !== undefined || edited.slide !== undefined
        : edited[field] !== undefined,
    );
    if (Object.keys(fields).length > 0) {
      captures.push({ entityKey: `deck:${output.deckId.trim()}`, fields, userConfirmedFields });
    }
    return captures;
  }

  const diffs = Array.isArray(output.fieldDiffs) ? output.fieldDiffs.filter(isObject) : [];
  if (diffs.length === 0) return captures;
  const inputObject = isObject(input) ? input : {};
  const edited = isObject(output.userEditedFields) ? output.userEditedFields : {};
  let entityKey: string | null = null;
  if ((toolName === "update_job" || toolName === "update_application_status") && typeof (output.jobId ?? inputObject.jobId) === "string") {
    entityKey = `job:${String(output.jobId ?? inputObject.jobId).trim()}`;
  } else if (toolName === "interview_write" && typeof (output.stepId ?? inputObject.stepId) === "string") {
    entityKey = `interview:${String(output.stepId ?? inputObject.stepId).trim()}`;
  } else if (toolName === "task_write" && typeof (output.taskId ?? inputObject.taskId) === "string") {
    entityKey = `task:${String(output.taskId ?? inputObject.taskId).trim()}`;
  } else if (toolName === "questions_write" && typeof (output.questionId ?? inputObject.questionId) === "string") {
    entityKey = `question:${String(output.questionId ?? inputObject.questionId).trim()}`;
  } else if (toolName === "update_application_profile" && typeof inputObject.section === "string" && inputObject.section !== "material") {
    entityKey = `profile:${inputObject.section}`;
  } else if (toolName === "update_application_profile" && typeof (output.materialId ?? inputObject.materialId) === "string") {
    entityKey = `material:${String(output.materialId ?? inputObject.materialId).trim()}`;
  }
  if (!entityKey) return captures;
  const fields: Record<string, unknown> = {};
  const userConfirmedFields: string[] = [];
  for (const diffRow of diffs) {
    if (typeof diffRow.field !== "string" || !("after" in diffRow)) continue;
    const field = diffRow.field;
    if (field.includes(".")) continue;
    fields[field] = diffRow.after;
    if (edited[field] !== undefined) userConfirmedFields.push(field);
  }
  if (Object.keys(fields).length > 0) captures.push({ entityKey, fields, userConfirmedFields });
  return captures;
}

export function contextWithObservedCaptures(
  context: AgentConversationContextV1,
  captures: readonly ObservedEntityCapture[],
  defaultAuthority: ObservedEntityAuthority,
  observedAt?: string,
): AgentConversationContextV1 {
  let next = context;
  for (const capture of captures) {
    const confirmed = new Set(capture.userConfirmedFields ?? []);
    const observedFields = Object.fromEntries(Object.entries(capture.fields).filter(([field]) => !confirmed.has(field)));
    const confirmedFields = Object.fromEntries(Object.entries(capture.fields).filter(([field]) => confirmed.has(field)));
    next = contextWithObservedEntityFields({
      context: next,
      entityKey: capture.entityKey,
      fields: observedFields,
      authority: defaultAuthority,
      observedAt,
    });
    next = contextWithObservedEntityFields({
      context: next,
      entityKey: capture.entityKey,
      fields: confirmedFields,
      authority: "USER_CONFIRMED",
      observedAt,
    });
  }
  return next;
}

function isContextItem(value: unknown): value is AgentConversationContextItem {
  if (!value || typeof value !== "object") return false;
  const item = value as AgentConversationContextItem;
  return (
    (item.kind === "job" || item.kind === "resume") &&
    typeof item.entityId === "string" &&
    item.entityId.length > 0 &&
    typeof item.labelSnapshot === "string" &&
    (item.source === "AUTO" || item.source === "MANUAL")
  );
}

export function parseConversationContext(
  raw: string | null | undefined,
): AgentConversationContextV1 {
  if (!raw) return { version: 1, items: [] };
  try {
    const parsed = JSON.parse(raw) as {
      version?: unknown;
      items?: unknown;
      permissionMode?: unknown;
      forceAppOrchestrated?: unknown;
      unlockedToolGroups?: unknown;
      activeSkillId?: unknown;
      observedEntityState?: unknown;
      operationProposalReceipts?: unknown;
    };
    if (parsed.version !== 1 || !Array.isArray(parsed.items)) {
      return { version: 1, items: [] };
    }
    const activeSkillId = normalizeActiveSkillId(parsed.activeSkillId);
    const observedEntityState = normalizeObservedEntityState(parsed.observedEntityState);
    const operationProposalReceipts = normalizeOperationProposalReceiptState(parsed.operationProposalReceipts);
    return {
      version: 1,
      ...(isPermissionMode(parsed.permissionMode) ? { permissionMode: parsed.permissionMode } : {}),
      ...(parsed.forceAppOrchestrated === true ? { forceAppOrchestrated: true } : {}),
      ...(normalizeToolGroupIds(parsed.unlockedToolGroups).length > 0
        ? { unlockedToolGroups: normalizeToolGroupIds(parsed.unlockedToolGroups) }
        : {}),
      ...(activeSkillId !== undefined ? { activeSkillId } : {}),
      ...(observedEntityState ? { observedEntityState } : {}),
      ...(operationProposalReceipts ? { operationProposalReceipts } : {}),
      items: parsed.items.filter(isContextItem).map((item) => ({
        kind: item.kind,
        entityId: item.entityId,
        labelSnapshot: item.labelSnapshot,
        source: item.source,
      })),
    };
  } catch {
    return { version: 1, items: [] };
  }
}


export function contextWithUnlockedToolGroups(
  context: AgentConversationContextV1,
  requestedGroups: readonly ToolGroupId[],
): {
  context: AgentConversationContextV1;
  unlockedToolGroups: ToolGroupId[];
  addedGroups: ToolGroupId[];
} {
  const merged = mergeToolGroupIds(context.unlockedToolGroups, requestedGroups);
  return {
    context: {
      ...context,
      ...(merged.unlockedToolGroups.length > 0
        ? { unlockedToolGroups: merged.unlockedToolGroups }
        : {}),
    },
    unlockedToolGroups: merged.unlockedToolGroups,
    addedGroups: merged.addedGroups,
  };
}

export function contextWithActiveSkill(
  context: AgentConversationContextV1,
  activeSkillId: string | null,
): AgentConversationContextV1 {
  const normalized = normalizeActiveSkillId(activeSkillId);
  if (normalized === undefined) return context;
  return { ...context, activeSkillId: normalized };
}

export function serializeConversationContext(
  context: AgentConversationContextV1,
): string {
  const activeSkillId = normalizeActiveSkillId(context.activeSkillId);
  const observedEntityState = normalizeObservedEntityState(context.observedEntityState);
  const operationProposalReceipts = normalizeOperationProposalReceiptState(context.operationProposalReceipts);
  return JSON.stringify({
    version: AGENT_CONVERSATION_CONTEXT_VERSION,
    items: context.items,
    ...(isPermissionMode(context.permissionMode) ? { permissionMode: context.permissionMode } : {}),
    ...(context.forceAppOrchestrated === true ? { forceAppOrchestrated: true } : {}),
    ...(normalizeToolGroupIds(context.unlockedToolGroups).length > 0
      ? { unlockedToolGroups: normalizeToolGroupIds(context.unlockedToolGroups) }
      : {}),
    ...(activeSkillId !== undefined ? { activeSkillId } : {}),
    ...(observedEntityState ? { observedEntityState } : {}),
    ...(operationProposalReceipts ? { operationProposalReceipts } : {}),
  });
}

/** Tool/page closures read the persisted conversation, never the live route. */
export function pageContextFromConversation(
  context: AgentConversationContextV1 | null | undefined,
): PageContext {
  const job = context?.items.find((item) => item.kind === "job");
  const resume = context?.items.find((item) => item.kind === "resume");
  return {
    ...(job ? { jobId: job.entityId } : {}),
    ...(resume ? { resumeId: resume.entityId } : {}),
  };
}

export type ContextItemRequest = {
  kind: string;
  entityId: string;
  source: string;
};

export function dedupeContextItems(
  items: AgentConversationContextItem[],
): AgentConversationContextItem[] {
  const seen = new Set<string>();
  const next: AgentConversationContextItem[] = [];
  for (const item of items) {
    const key = contextItemKey(item);
    if (seen.has(key)) continue;
    seen.add(key);
    next.push(item);
  }
  return next;
}
