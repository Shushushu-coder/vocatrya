export const QUESTION_FOLDER_NAME_MAX_LENGTH = 80;

export function normalizeQuestionFolderDisplayName(name: string): string {
  return name.normalize("NFKC").trim().replace(/\s+/gu, " ");
}

// Folder names are user-facing labels, while nameKey is the user-scoped
// duplicate key. This is deliberately narrower than company/title
// canonicalization: punctuation differences stay significant.
export function normalizeQuestionFolderName(name: string): string {
  return normalizeQuestionFolderDisplayName(name).toLowerCase();
}

export function isValidQuestionFolderDisplayName(displayName: string): boolean {
  return Boolean(displayName)
    && [...displayName].length <= QUESTION_FOLDER_NAME_MAX_LENGTH
    && !/[\p{Cc}]/u.test(displayName);
}
