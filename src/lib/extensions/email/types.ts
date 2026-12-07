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
  FOLDER_LIST_FAILED: "EMAIL_FOLDER_LIST_FAILED",
  FOLDER_SELECTION_INVALID: "EMAIL_FOLDER_SELECTION_INVALID",
  AUTO_REFRESH_INVALID: "EMAIL_AUTO_REFRESH_INVALID",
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

/** S4 controlled folder/label selection guardrails. */
export const EMAIL_FOLDER_POLICY = {
  DEFAULT_FOLDER: "INBOX",
  MAX_SELECTED_FOLDERS: 10,
  MAX_FOLDER_KEY_CHARS: 512,
} as const;

/** User-visible, provider-validated folder/label option. */
export type EmailFolderDescriptor = {
  /** Opaque provider-scoped sync key; never a credential or URL. */
  key: string;
  displayName: string;
  selectable: boolean;
  isSystem: boolean;
  isSpam: boolean;
  isTrash: boolean;
};

/** S4 automatic refresh policy: opt-in only, in-process while the app runs. */
export const EMAIL_AUTO_REFRESH_POLICY = {
  MIN_DELAY_MS: 30 * 60_000,
  MAX_DELAY_MS: 60 * 60_000,
  TICK_MS: 60_000,
} as const;

export function parseEmailFolderSelection(raw: string | null | undefined): string[] {
  if (!raw) return [EMAIL_FOLDER_POLICY.DEFAULT_FOLDER];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [EMAIL_FOLDER_POLICY.DEFAULT_FOLDER];
    const values = parsed.filter(
      (value): value is string =>
        typeof value === "string" &&
        value.trim() !== "" &&
        value.length <= EMAIL_FOLDER_POLICY.MAX_FOLDER_KEY_CHARS,
    );
    const unique = [...new Set(values)];
    return unique.length > 0 ? unique : [EMAIL_FOLDER_POLICY.DEFAULT_FOLDER];
  } catch {
    return [EMAIL_FOLDER_POLICY.DEFAULT_FOLDER];
  }
}

export function canonicalizeEmailFolderSelection(input: {
  folderKeys: string[];
  available: EmailFolderDescriptor[];
}): string[] {
  if (!Array.isArray(input.folderKeys)) {
    throw new EmailError(EMAIL_ERROR.FOLDER_SELECTION_INVALID);
  }
  const available = new Map(
    input.available
      .filter((folder) => folder.selectable)
      .map((folder) => [folder.key, folder] as const),
  );
  const unique: string[] = [];
  for (const raw of input.folderKeys) {
    if (typeof raw !== "string") {
      throw new EmailError(EMAIL_ERROR.FOLDER_SELECTION_INVALID);
    }
    const key = raw.trim();
    if (
      key === "" ||
      key.length > EMAIL_FOLDER_POLICY.MAX_FOLDER_KEY_CHARS ||
      !available.has(key)
    ) {
      // Fail closed rather than silently dropping a client-supplied path:
      // folder selection is controlled and provider-validated, never arbitrary.
      throw new EmailError(EMAIL_ERROR.FOLDER_SELECTION_INVALID);
    }
    if (!unique.includes(key)) unique.push(key);
  }
  if (
    unique.length === 0 ||
    unique.length > EMAIL_FOLDER_POLICY.MAX_SELECTED_FOLDERS
  ) {
    throw new EmailError(EMAIL_ERROR.FOLDER_SELECTION_INVALID);
  }
  return unique;
}

/** Random full-jitter delay inside the frozen 30–60 minute window. */
export function emailAutoRefreshDelayMs(random = Math.random): number {
  const span =
    EMAIL_AUTO_REFRESH_POLICY.MAX_DELAY_MS - EMAIL_AUTO_REFRESH_POLICY.MIN_DELAY_MS;
  return (
    EMAIL_AUTO_REFRESH_POLICY.MIN_DELAY_MS + Math.floor(random() * (span + 1))
  );
}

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
