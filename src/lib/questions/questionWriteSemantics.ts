import { canonicalizeEntityValue } from "@/lib/jobs/canonicalize";
import { sha256Utf8 } from "@/lib/career/hash";
import { APP_CONSTANTS } from "@/lib/constants";
import { renderQuestionAnswerMarkdown } from "./createQuestionFromNames";
import type { AgentWriteFieldDiff } from "@/lib/agent/writeDiffs";

/**
 * AWR-S1: storage-semantics comparison for question-bank writes, shared by
 * the approval preview (both entry points) and the post-approval executor so
 * the diff the user approves is exactly the diff the write applies:
 * - question text compares by the existing normalized key,
 * - answers compare as rendered storage HTML (not the markdown source),
 * - tags compare as canonical resolved sets, order-insensitive.
 */

export type QuestionWriteField = "question" | "answer" | "tags";

export type QuestionWriteRowSnapshot = {
  id: string;
  question: string;
  answer: string | null;
  tags: { id: string; value: string; label: string }[];
};

export type QuestionWriteOriginalVersion = { hash: string; length: number };
export type QuestionWriteOriginalVersions = Record<
  QuestionWriteField,
  QuestionWriteOriginalVersion | null
>;

export function normalizeQuestionKey(question: string): string {
  return question.trim().replace(/\s+/g, " ").toLocaleLowerCase();
}

function hashVersion(text: string): QuestionWriteOriginalVersion {
  return { hash: sha256Utf8(text), length: text.length };
}

/**
 * Version stamp of one stored field. Long answers are never inlined into
 * proposals or transcripts — the hash is the whole evidence — while the
 * length keeps the stamp human-auditable. NULL/empty fields stamp as null so
 * "was empty" is distinguishable from "was never captured".
 */
export function questionWriteFieldVersion(
  row: Pick<QuestionWriteRowSnapshot, "question" | "answer" | "tags">,
  field: QuestionWriteField,
): QuestionWriteOriginalVersion | null {
  if (field === "question") return hashVersion(row.question);
  if (field === "answer") return row.answer === null ? null : hashVersion(row.answer);
  if (row.tags.length === 0) return null;
  const canonical = row.tags.map((tag) => tag.value).sort().join("\n");
  return hashVersion(canonical);
}

export function questionWriteOriginalVersions(
  row: Pick<QuestionWriteRowSnapshot, "question" | "answer" | "tags">,
): QuestionWriteOriginalVersions {
  return {
    question: questionWriteFieldVersion(row, "question"),
    answer: questionWriteFieldVersion(row, "answer"),
    tags: questionWriteFieldVersion(row, "tags"),
  };
}

/** Non-empty markdown that renders to no visible text must abort rather than
 * silently store NULL — the proposal corrective path. */
export function questionAnswerRendersEmpty(answer: string): boolean {
  return answer.trim().length > 0 && renderQuestionAnswerMarkdown(answer) === null;
}

export const QUESTION_ANSWER_EMPTY_RENDER_ERROR =
  "The answer markdown renders to empty visible content, so saving it would silently clear the stored answer. Revise the answer text, or pass an empty string to clear the answer explicitly.";

export const QUESTION_WRITE_TARGET_UNAVAILABLE_ERROR =
  "Question not found or no longer active. Call list_questions again and use an id from its current results.";

export type CanonicalTagKeys = {
  /** Canonical comparison keys, deduped, capped at the tag limit. */
  keys: string[];
  /** Display labels in the user's own wording, aligned with keys. */
  labels: string[];
  dropped: string[];
};

/** Read-only mirror of resolveTags canonicalization: same dedupe/cap, no creation. */
export function canonicalQuestionTagKeys(labels: string[]): CanonicalTagKeys {
  const seen = new Set<string>();
  const keys: string[] = [];
  const displayLabels: string[] = [];
  for (const raw of labels) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = canonicalizeEntityValue(trimmed);
    if (seen.has(key)) continue;
    seen.add(key);
    keys.push(key);
    displayLabels.push(trimmed);
  }
  return {
    keys: keys.slice(0, APP_CONSTANTS.MAX_JOB_TAGS),
    labels: displayLabels.slice(0, APP_CONSTANTS.MAX_JOB_TAGS),
    dropped: displayLabels.slice(APP_CONSTANTS.MAX_JOB_TAGS),
  };
}

function sortedCopy(values: string[]): string[] {
  return [...values].sort((a, b) => a.localeCompare(b));
}

// Answer HTML can approach the 5000-char input cap plus markup; the approval
// card must show complete expandable old/new values, so question diffs clip
// far above anything a valid write can produce.
const QUESTION_DIFF_CLIP = 16_000;

function clipQuestionValue(value: unknown): unknown {
  if (typeof value === "string" && value.length > QUESTION_DIFF_CLIP) {
    return `${value.slice(0, QUESTION_DIFF_CLIP - 3)}...`;
  }
  return value;
}

function questionDiff(field: string, before: unknown, after: unknown): AgentWriteFieldDiff {
  return {
    field,
    before: clipQuestionValue(before),
    after: clipQuestionValue(after),
    ...(after === null ? { cleared: true } : {}),
  };
}

export type QuestionUpdateSemanticInput = {
  question?: string;
  answer?: string;
  tags?: string[];
};

export type QuestionUpdateSemanticDiff = {
  /** Input reduced to the fields that actually change storage. */
  changedInput: QuestionUpdateSemanticInput;
  diffs: AgentWriteFieldDiff[];
  changedFields: QuestionWriteField[];
  noChanges: boolean;
  /** Stored representation of each surviving field, for conditional writes. */
  renderedAnswer?: string | null;
};

/**
 * Diff a proposed update against the stored row by storage semantics. Pure:
 * no database access, no tag creation — tag comparison is canonical-key based
 * and resolution only happens when the write itself proceeds.
 */
export function diffQuestionUpdateInput(
  row: QuestionWriteRowSnapshot,
  input: QuestionUpdateSemanticInput,
): QuestionUpdateSemanticDiff {
  const changedInput: QuestionUpdateSemanticInput = {};
  const diffs: AgentWriteFieldDiff[] = [];
  const changedFields: QuestionWriteField[] = [];
  let renderedAnswer: string | null | undefined;

  if (input.question !== undefined) {
    const after = input.question.trim();
    if (normalizeQuestionKey(after) !== normalizeQuestionKey(row.question)) {
      changedInput.question = after;
      changedFields.push("question");
      diffs.push(questionDiff("question", row.question, after));
    }
  }

  if (input.answer !== undefined) {
    const afterHtml = renderQuestionAnswerMarkdown(input.answer);
    renderedAnswer = afterHtml;
    if (afterHtml !== row.answer) {
      changedInput.answer = input.answer;
      changedFields.push("answer");
      // The diff shows what the bank actually stores: rendered HTML, with the
      // markdown source available to the card through the raw input.
      diffs.push(questionDiff("answer", row.answer, afterHtml));
    }
  }

  if (input.tags !== undefined) {
    const next = canonicalQuestionTagKeys(input.tags);
    const currentKeys = sortedCopy(row.tags.map((tag) => tag.value));
    const nextKeys = sortedCopy(next.keys);
    const same =
      currentKeys.length === nextKeys.length &&
      currentKeys.every((key, index) => key === nextKeys[index]);
    if (!same) {
      changedInput.tags = input.tags;
      changedFields.push("tags");
      diffs.push(
        questionDiff(
          "tags",
          sortedCopy(row.tags.map((tag) => tag.label)),
          sortedCopy(next.labels),
        ),
      );
    }
  }

  return {
    changedInput,
    diffs,
    changedFields,
    noChanges: changedFields.length === 0,
    renderedAnswer,
  };
}

/**
 * Per-field waiting-period verification: a write may only overwrite a field
 * whose current stored version still matches the proposal-frozen version.
 * Fields the write does not touch are never conflicted; fields already at
 * their target value were stripped as no-ops before this runs.
 */
export function questionWriteConflictingFields(args: {
  row: Pick<QuestionWriteRowSnapshot, "question" | "answer" | "tags">;
  changedFields: readonly QuestionWriteField[];
  expectedOriginals: Partial<QuestionWriteOriginalVersions> | null | undefined;
}): QuestionWriteField[] {
  if (!args.expectedOriginals) return [];
  const conflicts: QuestionWriteField[] = [];
  for (const field of args.changedFields) {
    if (!(field in args.expectedOriginals)) continue;
    const expected = args.expectedOriginals[field];
    if (expected === undefined) continue;
    const current = questionWriteFieldVersion(args.row, field);
    const same = expected === null || current === null
      ? expected === current
      : expected.hash === current.hash && expected.length === current.length;
    if (!same) conflicts.push(field);
  }
  return conflicts;
}
