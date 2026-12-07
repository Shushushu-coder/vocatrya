export type AgentUserEditedField = {
  proposed?: unknown;
  committed: unknown;
};

export type AgentUserEditedFields = Record<string, AgentUserEditedField>;

function present(value: unknown): boolean {
  return value !== undefined;
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => canonical(item));
  if (value && typeof value === "object") {
    const source = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
      if (source[key] !== undefined) out[key] = canonical(source[key]);
    }
    return out;
  }
  return value;
}

function sameValue(left: unknown, right: unknown): boolean {
  return JSON.stringify(canonical(left)) === JSON.stringify(canonical(right));
}

function inputObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/**
 * Field-level correction receipt for an approval input. Deleting an optional
 * key is represented as committed:null; a key absent from the proposal omits
 * `proposed` rather than inventing a null old value.
 */
export function diffEditedInput(
  proposedInput: unknown,
  editedInput: unknown,
): AgentUserEditedFields | undefined {
  const proposed = inputObject(proposedInput);
  const edited = inputObject(editedInput);
  const fields: AgentUserEditedFields = {};
  for (const key of Array.from(new Set([...Object.keys(proposed), ...Object.keys(edited)])).sort()) {
    const hadProposed = present(proposed[key]);
    const hasCommitted = present(edited[key]);
    if (!hadProposed && !hasCommitted) continue;
    if (!hadProposed) {
      fields[key] = { committed: edited[key] };
      continue;
    }
    if (!hasCommitted) {
      fields[key] = { proposed: proposed[key], committed: null };
      continue;
    }
    if (!sameValue(proposed[key], edited[key])) {
      fields[key] = { proposed: proposed[key], committed: edited[key] };
    }
  }
  return Object.keys(fields).length > 0 ? fields : undefined;
}

export function readUserEditedFields(value: unknown): AgentUserEditedFields | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const source = value as Record<string, unknown>;
  const out: AgentUserEditedFields = {};
  for (const [key, entry] of Object.entries(source)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const row = entry as Record<string, unknown>;
    if (!("committed" in row)) continue;
    out[key] = {
      ...("proposed" in row ? { proposed: row.proposed } : {}),
      committed: row.committed,
    };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function userEditedFieldsFromPart(part: unknown): AgentUserEditedFields | undefined {
  if (!part || typeof part !== "object") return undefined;
  return readUserEditedFields((part as { userEditedFields?: unknown }).userEditedFields);
}

export function mergeUserEditedFields<T>(output: T, fields: AgentUserEditedFields | undefined): T {
  if (!fields || !output || typeof output !== "object" || Array.isArray(output)) return output;
  return {
    ...(output as Record<string, unknown>),
    userEditedFields: fields,
  } as T;
}
