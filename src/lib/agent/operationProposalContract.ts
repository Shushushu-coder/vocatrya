/**
 * Client-safe contract for durable operation proposals. The proposal row
 * is the business authority; the transcript approval part is only its
 * display, and the harness task is only the runtime executor.
 */

export const AGENT_PROPOSAL_STATUS = {
  PROPOSED: "PROPOSED",
  APPROVED: "APPROVED",
  REJECTED: "REJECTED",
  WITHDRAWN: "WITHDRAWN",
  SUPERSEDED: "SUPERSEDED",
  EXPIRED: "EXPIRED",
} as const;
export type AgentProposalStatus =
  (typeof AGENT_PROPOSAL_STATUS)[keyof typeof AGENT_PROPOSAL_STATUS];

export const AGENT_PROPOSAL_OUTCOME = {
  SUCCEEDED: "SUCCEEDED",
  FAILED: "FAILED",
  UNCERTAIN: "UNCERTAIN",
  CANCELLED: "CANCELLED",
} as const;
export type AgentProposalOutcome =
  (typeof AGENT_PROPOSAL_OUTCOME)[keyof typeof AGENT_PROPOSAL_OUTCOME];

/**
 * Derived display state — never stored. `unverified` is APPROVED with no
 * task and no outcome (backup-restore ambiguity: "no dispatch marker" is
 * not proof the write never went out).
 */
export type AgentProposalDerived =
  | "pending"
  | "expired"
  | "queued"
  | "running"
  | "cancelling"
  | "succeeded"
  | "failed"
  | "uncertain"
  | "cancelled"
  | "rejected"
  | "withdrawn"
  | "superseded"
  | "unverified";

/**
 * Local business write tools that can cross the durable AgentOperationProposal
 * boundary. Kept in this client-safe contract so transcript state code can
 * distinguish true durable approvals from legacy in-turn approval parts.
 */
export const LOCAL_PROPOSAL_WRITE_TOOLS = [
  "add_job",
  "questions_write",
  "update_job",
  "update_application_status",
  "today_plan",
  "match_job",
  "interview_write",
  "task_write",
  "job_note_write",
  "reminder_write",
  "save_contact",
  "update_application_profile",
  "resume_variant_write",
  "automation_write",
  "deck_write",
] as const;

export type LocalProposalWriteToolName =
  (typeof LOCAL_PROPOSAL_WRITE_TOOLS)[number];

const LOCAL_PROPOSAL_WRITE_SET = new Set<string>(LOCAL_PROPOSAL_WRITE_TOOLS);

export function isLocalProposalWriteTool(
  name: string,
): name is LocalProposalWriteToolName {
  return LOCAL_PROPOSAL_WRITE_SET.has(name);
}

export const AGENT_PROPOSAL_REASON = {
  /** Orphan transcript part: decided before proposals existed. */
  LEGACY_NOT_CONTINUABLE: "LEGACY_APPROVAL_NOT_CONTINUABLE",
  EXPIRED: "PROPOSAL_EXPIRED",
  WITHDRAWN: "PROPOSAL_WITHDRAWN",
  SOURCE_DELETED: "SOURCE_DELETED",
  AUTHORIZATION_EXPIRED: "AUTHORIZATION_EXPIRED",
} as const;

export const AGENT_PROPOSAL_DECISION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export type AgentOperationProposalDTO = {
  id: string;
  toolName: string;
  status: AgentProposalStatus;
  derived: AgentProposalDerived;
  /** Durable optimistic-concurrency revision at the time the DTO was read. */
  revision: number;
  /** Validated committed input — the decision binds exactly this. */
  input: Record<string, unknown>;
  /** Original model-proposed input when the user edited it before approval. */
  proposedInput?: Record<string, unknown>;
  /** Field-level user correction receipt (`proposed` vs committed). */
  userEditedFields?: Record<string, { proposed?: unknown; committed: unknown }>;
  /** Pre-approval authoritative old→new field diff for update-type writes. */
  fieldDiffs?: { field: string; before: unknown; after: unknown; cleared?: boolean; wasUserConfirmed?: boolean }[];
  /** Display-only original evidence for fields whose values required semantic conversion. */
  derivedEvidence?: Record<string, string>;
  /** Entity-positioning evidence captured at freeze time (AWR-S1): for
   * question writes the stem and folder, so cards never lean on the bare
   * UUID for user-facing positioning. */
  writeTarget?: Record<string, string | null>;
  /** Freeze-time duplicate pre-screening for `questions_write` batch creates
   * (AWR-S1): the approval card marks items that already exist so the user
   * approves the real net-new count. */
  createItems?: { index: number; question: string; duplicate: boolean }[];
  target?: string;
  contentSummary?: string;
  conversationId: string | null;
  sourceArchived: boolean;
  approvalId: string;
  toolCallId: string;
  createdAt: string;
  expiresAt: string;
  decidedAt: string | null;
  decisionReason: string | null;
  dispatched: boolean;
  taskId: string | null;
  taskStatus: string | null;
  outcomeStatus: AgentProposalOutcome | null;
  outcome: unknown | null;
  manualResolution: string | null;
  supersedesId: string | null;
};
