import { hasDescription, toPlainText } from "@/lib/tasks/description";

// "TBD" was the placeholder the form used to auto-fill for unanswered
// questions. Existing rows keep the value unchanged, but display semantics
// treat exact legacy placeholders as unanswered rather than real content.
export const LEGACY_EMPTY_QUESTION_ANSWER = "TBD";

export function isLegacyEmptyQuestionAnswer(answer?: string | null): boolean {
  return toPlainText(answer) === LEGACY_EMPTY_QUESTION_ANSWER;
}

export function hasQuestionAnswer(answer?: string | null): boolean {
  return hasDescription(answer) && !isLegacyEmptyQuestionAnswer(answer);
}
