import type { UIMessage } from "ai";
import { APP_CONSTANTS } from "@/lib/constants";
import { isAgentPastePart } from "@/models/agent.model";

export type JobDescriptionSpanResolution =
  | { ok: true; text: string }
  | { ok: false; error: string };

export type MaterializedAddJobSpan =
  | { ok: true; input: Record<string, unknown>; resolvedFromSpan: boolean }
  | { ok: false; error: string };

const MIN_DESCRIPTION_CHARS = 10;

function nonEmptyTrimmed(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function findOccurrences(haystack: string, needle: string, fromIndex = 0, limit = 2): number[] {
  if (!needle) return [];
  const hits: number[] = [];
  let pos = fromIndex;
  while (hits.length < limit) {
    const idx = haystack.indexOf(needle, pos);
    if (idx < 0) break;
    hits.push(idx);
    pos = idx + 1;
  }
  return hits;
}

function normalizeWithIndexMap(text: string): {
  norm: string;
  origStart: number[];
  origEnd: number[];
} {
  let norm = "";
  const origStart: number[] = [];
  const origEnd: number[] = [];
  let i = 0;
  while (i < text.length) {
    if (/\s/.test(text[i])) {
      const start = i;
      while (i < text.length && /\s/.test(text[i])) i += 1;
      norm += " ";
      origStart.push(start);
      origEnd.push(i);
    } else {
      norm += text[i];
      origStart.push(i);
      origEnd.push(i + 1);
      i += 1;
    }
  }
  return { norm, origStart, origEnd };
}

function matchSpanInCandidate(
  candidate: string,
  startAnchor: string,
  endAnchor: string,
): { kind: "matched"; text: string } | { kind: "ambiguous" } | { kind: "miss" } {
  // Pass 1: exact verbatim substring match.
  const exactStarts = findOccurrences(candidate, startAnchor, 0, 2);
  if (exactStarts.length > 1) return { kind: "ambiguous" };
  if (exactStarts.length === 1) {
    const sIdx = exactStarts[0];
    const exactEnds = findOccurrences(candidate, endAnchor, sIdx, 2);
    if (exactEnds.length > 1) return { kind: "ambiguous" };
    if (exactEnds.length === 1) {
      return {
        kind: "matched",
        text: candidate.slice(sIdx, exactEnds[0] + endAnchor.length).trim(),
      };
    }
  }

  // Pass 2: whitespace-normalized match mapped back to exact original slice.
  const normStart = startAnchor.replace(/\s+/g, " ");
  const normEnd = endAnchor.replace(/\s+/g, " ");
  const { norm, origStart, origEnd } = normalizeWithIndexMap(candidate);
  const normStarts = findOccurrences(norm, normStart, 0, 2);
  if (normStarts.length > 1) return { kind: "ambiguous" };
  if (normStarts.length === 1) {
    const nsIdx = normStarts[0];
    const normEnds = findOccurrences(norm, normEnd, nsIdx, 2);
    if (normEnds.length > 1) return { kind: "ambiguous" };
    if (normEnds.length === 1) {
      const lastNormIdx = normEnds[0] + normEnd.length - 1;
      const sliceStart = origStart[nsIdx];
      const sliceEnd = origEnd[lastNormIdx];
      if (sliceStart !== undefined && sliceEnd !== undefined && sliceEnd >= sliceStart) {
        return {
          kind: "matched",
          text: candidate.slice(sliceStart, sliceEnd).trim(),
        };
      }
    }
  }

  return { kind: "miss" };
}

function collectRecentUserTexts(messages: readonly UIMessage[] | undefined): string[] {
  if (!messages || messages.length === 0) return [];
  const candidates: string[] = [];
  let userMessagesSeen = 0;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message?.role !== "user") continue;
    userMessagesSeen += 1;
    if (userMessagesSeen > APP_CONSTANTS.AGENT_CHAT_PASTE_ACTIVE_USER_MESSAGES) {
      break;
    }
    const textParts: string[] = [];
    for (const part of message.parts ?? []) {
      if (part.type === "text" && part.text) {
        textParts.push(part.text);
      } else if (isAgentPastePart(part) && !part.data.consumed && part.data.text) {
        candidates.push(part.data.text);
      }
    }
    if (textParts.length > 0) {
      candidates.push(textParts.join("\n"));
    }
  }
  return candidates;
}

/**
 * Resolves a verbatim job description span (`jobDescriptionStart` .. `jobDescriptionEnd`)
 * directly from the active user messages so the model does not have to re-emit
 * hundreds of characters inside a non-streaming JSON decision payload.
 */
export function resolveJobDescriptionSpanFromMessages(
  messages: readonly UIMessage[] | undefined,
  startAnchor: string,
  endAnchor: string,
): JobDescriptionSpanResolution {
  const start = nonEmptyTrimmed(startAnchor);
  const end = nonEmptyTrimmed(endAnchor);
  if (!start || !end) {
    return {
      ok: false,
      error:
        "Both jobDescriptionStart and jobDescriptionEnd must be non-empty verbatim quotes, or pass jobDescription directly.",
    };
  }

  const candidates = collectRecentUserTexts(messages);
  let sawAmbiguous = false;
  for (const candidate of candidates) {
    const hit = matchSpanInCandidate(candidate, start, end);
    if (hit.kind === "matched") {
      if (hit.text.length < MIN_DESCRIPTION_CHARS) {
        return {
          ok: false,
          error:
            "The matched span between jobDescriptionStart and jobDescriptionEnd is shorter than 10 characters. Pass wider anchors or pass jobDescription directly.",
        };
      }
      return { ok: true, text: hit.text };
    }
    if (hit.kind === "ambiguous") {
      sawAmbiguous = true;
    }
  }

  if (sawAmbiguous) {
    return {
      ok: false,
      error:
        "jobDescriptionStart/jobDescriptionEnd matched multiple locations in the user's message. Pass longer unique verbatim anchors, or copy the text into jobDescription directly.",
    };
  }
  return {
    ok: false,
    error:
      "Could not find jobDescriptionStart..jobDescriptionEnd verbatim in the user's recent message. Copy exact verbatim anchors from the user's message, or pass jobDescription directly.",
  };
}

/**
 * Materializes `jobDescriptionStart` + `jobDescriptionEnd` into `jobDescription`
 * and strips the anchor fields so approval cards and persistence see the exact
 * resolved description text.
 */
export function materializeAddJobSpanInput(
  raw: unknown,
  messages: readonly UIMessage[] | undefined,
  pastedText?: string,
): MaterializedAddJobSpan {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: true, input: {}, resolvedFromSpan: false };
  }
  const obj = raw as Record<string, unknown>;
  const {
    retryId: _retryId,
    reviewedAbsent: _reviewedAbsent,
    jobDescriptionStart,
    jobDescriptionEnd,
    ...rest
  } = obj;

  const start = nonEmptyTrimmed(jobDescriptionStart);
  const end = nonEmptyTrimmed(jobDescriptionEnd);

  // Explicit pastedText chip or explicit jobDescription keeps full precedence.
  if (pastedText || nonEmptyTrimmed(rest.jobDescription)) {
    return { ok: true, input: rest, resolvedFromSpan: false };
  }
  if (!start && !end) {
    return { ok: true, input: rest, resolvedFromSpan: false };
  }
  if (!start || !end) {
    return {
      ok: false,
      error:
        "Pass both jobDescriptionStart and jobDescriptionEnd together, or pass jobDescription directly.",
    };
  }

  const resolved = resolveJobDescriptionSpanFromMessages(messages, start, end);
  if (!resolved.ok) return resolved;

  return {
    ok: true,
    input: { ...rest, jobDescription: resolved.text },
    resolvedFromSpan: true,
  };
}
