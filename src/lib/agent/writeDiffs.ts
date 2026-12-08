export type AgentWriteFieldDiff = {
  field: string;
  before: unknown;
  after: unknown;
  cleared?: boolean;
  /** AWG-S3: the current database value is already user-confirmed in this session. */
  wasUserConfirmed?: boolean;
};

export type AgentWriteCasConflict = {
  entityKey: string;
  fields: string[];
  latestSnapshot: Record<string, { value: unknown; authority?: string; observedAt?: string }>;
  validationError: string;
};

export type AgentWriteDiffPreview = {
  input: Record<string, unknown>;
  changedFields: string[];
  fieldDiffs: AgentWriteFieldDiff[];
  noChanges: boolean;
  target?: Record<string, string | null | undefined>;
  casConflict?: AgentWriteCasConflict;
};

export function applyExactTextPatch(input: {
  currentText: string;
  oldText: string;
  newText: string;
}): { ok: true; text: string } | { ok: false; error: string } {
  if (!input.oldText) return { ok: false, error: "oldText must be non-empty." };
  const first = input.currentText.indexOf(input.oldText);
  if (first < 0) {
    return { ok: false, error: "oldText does not match the current text exactly. Read the current value and retry with a verbatim span; the full text was not overwritten." };
  }
  const second = input.currentText.indexOf(input.oldText, first + input.oldText.length);
  if (second >= 0) {
    return { ok: false, error: "oldText matches multiple places in the current text. Include more surrounding context so the patch is unambiguous; the full text was not overwritten." };
  }
  return {
    ok: true,
    text: `${input.currentText.slice(0, first)}${input.newText}${input.currentText.slice(first + input.oldText.length)}`,
  };
}

export function readAgentWriteFieldDiffs(value: unknown): AgentWriteFieldDiff[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((row) => {
    if (!row || typeof row !== "object" || Array.isArray(row)) return [];
    const item = row as Record<string, unknown>;
    return typeof item.field === "string" && "before" in item && "after" in item
      ? [{
          field: item.field,
          before: item.before,
          after: item.after,
          ...(item.cleared === true ? { cleared: true } : {}),
          ...(item.wasUserConfirmed === true ? { wasUserConfirmed: true } : {}),
        }]
      : [];
  });
}
