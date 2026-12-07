const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g;

export function normalizePatrolText(value: string | null | undefined): string {
  if (typeof value !== "string") return "";
  return value
    .normalize("NFKC")
    .toLowerCase()
    .replace(CONTROL_CHARS, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Comparison form for substring matching: whitespace-insensitive across Chinese/English terms. */
export function compactPatrolText(value: string | null | undefined): string {
  return normalizePatrolText(value).replace(/\s+/g, "");
}

/** Cleans untrusted user/page text for storage without changing its meaning. */
export function sanitizePatrolText(
  value: string | null | undefined,
  maxLength: number,
): string {
  if (typeof value !== "string") return "";
  const cleaned = value
    .normalize("NFKC")
    .replace(CONTROL_CHARS, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.slice(0, maxLength);
}

export function cleanPatrolTerm(
  value: string | null | undefined,
  maxLength = 80,
): string {
  return sanitizePatrolText(value, maxLength);
}

export function dedupePatrolTerms(
  terms: readonly (string | null | undefined)[],
  maxItems = Number.POSITIVE_INFINITY,
): string[] {
  const output: string[] = [];
  const seen = new Set<string>();
  for (const raw of terms) {
    const term = cleanPatrolTerm(raw);
    const key = compactPatrolText(term);
    if (!term || !key || seen.has(key)) continue;
    seen.add(key);
    output.push(term);
    if (output.length >= maxItems) break;
  }
  return output;
}

export function termKeys(terms: readonly string[]): Set<string> {
  return new Set(terms.map((term) => compactPatrolText(term)).filter(Boolean));
}
