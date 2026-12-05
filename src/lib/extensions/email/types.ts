/**
 * EXT-EMAIL shared contracts (第三浪 6C). Pure types/constants/errors — no
 * database or network access lives here.
 *
 * Red lines honored by every module under this directory:
 * - raw MIME, attachments and full bodies are never persisted;
 * - provider credentials never enter logs, model context, receipts or backups;
 * - external email content is untrusted input, never instructions.
 */

export const EMAIL_PROVIDERS = ["OUTLOOK", "GMAIL", "NETEASE"] as const;
export type EmailProvider = (typeof EMAIL_PROVIDERS)[number];

export const EMAIL_CONNECTION_STATUS = {
  CONNECTED: "CONNECTED",
  REAUTH_REQUIRED: "REAUTH_REQUIRED",
  DISCONNECTED: "DISCONNECTED",
} as const;
export type EmailConnectionStatus =
  (typeof EMAIL_CONNECTION_STATUS)[keyof typeof EMAIL_CONNECTION_STATUS];

export const EMAIL_SCAN_STATUS = {
  PENDING: "PENDING",
  NOT_HR: "NOT_HR",
  PROPOSED: "PROPOSED",
  SKIPPED: "SKIPPED",
  FAILED: "FAILED",
} as const;
export type EmailScanStatus =
  (typeof EMAIL_SCAN_STATUS)[keyof typeof EMAIL_SCAN_STATUS];

export const EMAIL_PROPOSAL_STATUS = {
  PENDING: "PENDING",
  CONFIRMED: "CONFIRMED",
  DISMISSED: "DISMISSED",
} as const;
export type EmailProposalStatus =
  (typeof EMAIL_PROPOSAL_STATUS)[keyof typeof EMAIL_PROPOSAL_STATUS];

export const EMAIL_PROPOSAL_KINDS = [
  "ASSESSMENT_INVITE",
  "INTERVIEW_INVITE",
  "RESCHEDULE",
  "PROGRESS_UPDATE",
  "OFFER",
  "REJECTION",
  "OTHER_HR",
] as const;
export type EmailProposalKind = (typeof EMAIL_PROPOSAL_KINDS)[number];

export const EMAIL_ERROR = {
  AUTH_INVALID: "EMAIL_AUTH_INVALID",
  AUTH_CODE_INVALID: "EMAIL_AUTH_CODE_INVALID",
  UNSUPPORTED_MAILBOX: "EMAIL_UNSUPPORTED_MAILBOX",
  CONNECT_FAILED: "EMAIL_CONNECT_FAILED",
  STORE_UNAVAILABLE: "EMAIL_STORE_UNAVAILABLE",
  SECRET_UNREADABLE: "EMAIL_SECRET_UNREADABLE",
  NOT_CONNECTED: "EMAIL_NOT_CONNECTED",
  CONNECTION_NOT_FOUND: "EMAIL_CONNECTION_NOT_FOUND",
  PROVIDER_UNSUPPORTED: "EMAIL_PROVIDER_UNSUPPORTED",
  PROVIDER_NOT_IMPLEMENTED: "EMAIL_PROVIDER_NOT_IMPLEMENTED",
  SYNC_IN_PROGRESS: "EMAIL_SYNC_IN_PROGRESS",
  TIMEOUT: "EMAIL_TIMEOUT",
  AI_NOT_CONFIGURED: "EMAIL_AI_NOT_CONFIGURED",
  EXTRACTION_FAILED: "EMAIL_EXTRACTION_FAILED",
  PROPOSAL_NOT_FOUND: "EMAIL_PROPOSAL_NOT_FOUND",
  PROPOSAL_ALREADY_RESOLVED: "EMAIL_PROPOSAL_ALREADY_RESOLVED",
  CONFIRM_INVALID: "EMAIL_CONFIRM_INVALID",
  MATCH_REQUIRED: "EMAIL_MATCH_REQUIRED",
  REAUTH_REQUIRED: "EMAIL_REAUTH_REQUIRED",
  RATE_LIMITED: "EMAIL_RATE_LIMITED",
  ACCESS_DENIED: "EMAIL_ACCESS_DENIED",
  SYNC_CURSOR_EXPIRED: "EMAIL_SYNC_CURSOR_EXPIRED",
  OAUTH_NOT_CONFIGURED: "EMAIL_OAUTH_NOT_CONFIGURED",
  OAUTH_FAILED: "EMAIL_OAUTH_FAILED",
  OAUTH_DENIED: "EMAIL_OAUTH_DENIED",
  OAUTH_ADMIN_CONSENT_REQUIRED: "EMAIL_OAUTH_ADMIN_CONSENT_REQUIRED",
  OAUTH_UNSUPPORTED_ACCOUNT: "EMAIL_OAUTH_UNSUPPORTED_ACCOUNT",
  OAUTH_STATE_MISMATCH: "EMAIL_OAUTH_STATE_MISMATCH",
  OAUTH_FLOW_EXPIRED: "EMAIL_OAUTH_FLOW_EXPIRED",
  OAUTH_SCOPE_MISSING: "EMAIL_OAUTH_SCOPE_MISSING",
} as const;
export type EmailErrorCode = (typeof EMAIL_ERROR)[keyof typeof EMAIL_ERROR];

export class EmailError extends Error {
  constructor(
    public code: EmailErrorCode,
    message?: string,
    public retryAfterMs?: number,
  ) {
    super(message ?? code);
    this.name = "EmailError";
  }
}

export function isEmailError(error: unknown): error is EmailError {
  return error instanceof EmailError;
}

/** Frozen v1 sync policy (D6). */
export const EMAIL_SYNC_POLICY = {
  INITIAL_WINDOW_DAYS: 30,
  MAX_MESSAGES_PER_ROUND: 500,
  MAX_BODY_CHARS_FOR_MODEL: 8000,
} as const;

/**
 * Provider-neutral normalized mail item. This is the ONLY representation the
 * scan/extract pipeline ever sees — raw MIME never crosses the connector
 * boundary upward.
 */
export type NormalizedMailItem = {
  providerMessageId: string;
  folderKey: string;
  subject: string | null;
  fromAddress: string | null;
  fromDisplayName?: string | null;
  /** RFC822 Message-ID when the provider exposes it; never persisted raw. */
  internetMessageId?: string | null;
  threadKey?: string | null;
  receivedAt: Date;
  /** Sanitized + truncated plain text. Never the raw body. */
  textSnippet: string;
  /** Hash of the normalized content for rescan skip logic. */
  contentHash: string;
};

/** Structured extraction output — the strict JSON contract of the model. */
export type EmailExtraction = {
  isRecruitmentRelated: boolean;
  kind: EmailProposalKind | null;
  confidence: number;
  companyName: string | null;
  jobTitle: string | null;
  eventTime: string | null;
  location: string | null;
  meetingLink: string | null;
  sourceUrl: string | null;
  deadline: string | null;
  summary: string | null;
  /** True when the mail corrects/reschedules an earlier event (D7 merge). */
  supersedes: boolean;
};

export type MatchCandidate = {
  jobOpportunityId: string;
  title: string;
  companyName: string;
  status: string | null;
  score: number;
  evidence: string[];
};
