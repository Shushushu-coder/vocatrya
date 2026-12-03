export function boundedPlainText(value: unknown, max = 96): string | null {
  if (typeof value !== "string") return null;
  const text = value.replace(/\s+/g, " ").trim();
  if (!text) return null;
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function parsedJsonObject(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return null;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function urlHost(value: string): string {
  try {
    return new URL(value).hostname;
  } catch {
    return value;
  }
}

function scalarValues(
  input: Record<string, unknown>,
  keys: string[],
  max: number,
): string[] {
  return keys
    .map((key) => input[key])
    .map((value) => {
      if (typeof value === "number" || typeof value === "boolean") return String(value);
      const text = boundedPlainText(value, 48);
      if (!text) return null;
      return /^https?:\/\//i.test(text) ? urlHost(text) : text;
    })
    .filter((value): value is string => Boolean(value))
    .slice(0, max);
}

/** User-facing action input summary: a few business-meaningful scalar values,
 * never a serialized JSON payload and never internal ids. */
export function safeActionInputSummary(input: unknown): string | null {
  if (typeof input === "string") {
    const object = parsedJsonObject(input);
    if (!object) {
      const trimmed = input.trim();
      return trimmed.startsWith("{") || trimmed.startsWith("[")
        ? null
        : boundedPlainText(input, 96);
    }
    input = object;
  }
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const value = input as Record<string, unknown>;
  const summary = scalarValues(
    value,
    ["company", "jobTitle", "title", "location", "name", "query", "url", "status"],
    3,
  ).join(" · ");
  return summary || null;
}

/** User-facing action result summary. Structured output is reduced to stable
 * business fields or a short honest error; raw JSON is never shown verbatim. */
export function safeActionResultSummary(output: unknown): string | null {
  if (typeof output === "string") {
    const object = parsedJsonObject(output);
    if (!object) {
      const trimmed = output.trim();
      return trimmed.startsWith("{") || trimmed.startsWith("[")
        ? null
        : boundedPlainText(output, 120);
    }
    output = object;
  }
  if (!output || typeof output !== "object" || Array.isArray(output)) {
    return boundedPlainText(output, 120);
  }
  const value = output as Record<string, unknown>;
  const named = scalarValues(value, ["company", "title", "jobTitle", "name"], 2).join(" · ");
  if (named) return named;
  return (
    boundedPlainText(value.displayError, 120) ??
    boundedPlainText(value.validationError, 120) ??
    boundedPlainText(value.reason, 120) ??
    boundedPlainText(value.error, 120)
  );
}
