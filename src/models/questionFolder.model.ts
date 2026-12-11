export type QuestionFolderSummary = {
  id: string;
  name: string;
  questionCount: number;
  totalQuestionCount: number;
  createdAt?: Date | string;
  updatedAt?: Date | string;
};

export type QuestionFolderOverview = {
  folders: QuestionFolderSummary[];
  totalQuestions: number;
  unfiledCount: number;
};

export type QuestionScope =
  | { kind: "home" }
  | { kind: "all" }
  | { kind: "unfiled" }
  | { kind: "folder"; id: string };

export function scopeFolderId(scope: QuestionScope): string | null | undefined {
  if (scope.kind === "unfiled") return null;
  if (scope.kind === "folder") return scope.id;
  return undefined;
}
