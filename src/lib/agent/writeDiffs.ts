export type AgentWriteFieldDiff = {
  field: string;
  before: unknown;
  after: unknown;
  cleared?: boolean;
};

export type AgentWriteDiffPreview = {
  input: Record<string, unknown>;
  changedFields: string[];
  fieldDiffs: AgentWriteFieldDiff[];
  noChanges: boolean;
  target?: Record<string, string | null | undefined>;
};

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
        }]
      : [];
  });
}
