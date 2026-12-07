import { dedupePatrolTerms } from "./text";

export function parsePatrolStringArray(value: string | null | undefined): string[] {
  if (!value) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];
    return dedupePatrolTerms(parsed.filter((entry): entry is string => typeof entry === "string"));
  } catch {
    return [];
  }
}

export function serializePatrolStringArray(values: readonly string[]): string {
  return JSON.stringify(dedupePatrolTerms(values));
}
