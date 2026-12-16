"use client";

import Link from "next/link";
import type {
  AgentListQuestionsResult,
  AgentQuestionsWriteResult,
} from "@/models/agent.model";
import { useI18n } from "@/i18n";
import { toPlainText } from "@/lib/tasks/description";

function questionHref(questionId: string): string {
  return `/dashboard/questions?question=${encodeURIComponent(questionId)}`;
}

function snapshotText(
  snapshot: Record<string, { value: unknown }> | undefined,
  emptyLabel: string,
): string | null {
  if (!snapshot) return null;
  const entries = Object.entries(snapshot).map(([field, row]) => {
    const value = row.value;
    let text = Array.isArray(value)
      ? value.filter((item): item is string => typeof item === "string").join(", ")
      : typeof value === "string"
        ? value
        : value == null
          ? ""
          : JSON.stringify(value);
    if (/<[a-z][\s\S]*>/i.test(text)) text = toPlainText(text) || text;
    if (text.length > 240) text = `${text.slice(0, 237)}…`;
    return `${field}: ${text || emptyLabel}`;
  });
  return entries.length > 0 ? entries.join(" · ") : null;
}

export function ListQuestionsResult({
  output,
}: {
  output: AgentListQuestionsResult;
}) {
  const { t, formatNumber } = useI18n();
  if (output.status === "unavailable") {
    return (
      <p className="text-sm">
        {t("agent.questionsUnavailable", { reason: output.reason })}
      </p>
    );
  }
  if (output.status === "tag_not_found") {
    return (
      <div className="text-sm">
        <p>{t("agent.questionTagNotFound", { tag: output.tag })}</p>
        {output.availableTags.length > 0 ? (
          <p className="mt-1 text-xs text-muted-foreground">
            {t("agent.questionAvailableTags", {
              tags: output.availableTags.join(", "),
            })}
          </p>
        ) : null}
      </div>
    );
  }
  if (output.status === "folder_not_found") {
    return (
      <div className="text-sm">
        <p>{t("agent.questionFolderNotFound", { folder: output.folder })}</p>
        {output.availableFolders.length > 0 ? (
          <p className="mt-1 text-xs text-muted-foreground">
            {t("agent.questionAvailableFolders", {
              folders: output.availableFolders.join(", "),
            })}
          </p>
        ) : null}
      </div>
    );
  }
  return (
    <div className="text-sm">
      <p>
        {output.truncated
          ? t("agent.listedQuestionsTruncated", {
              count: formatNumber(output.total),
            })
          : t("agent.listedQuestions", { count: formatNumber(output.total) })}
      </p>
      {output.questions.length > 0 ? (
        <ul className="mt-2 space-y-2">
          {output.questions.map((question) => (
            <li key={question.id}>
              <p className="break-words">{question.question}</p>
              <p className="mt-0.5 text-xs text-muted-foreground">
                {[
                  question.folder?.name ?? null,
                  question.category,
                  question.tags.map((tag) => tag.label).join(", ") || null,
                  question.hasAnswer
                    ? t("agent.questionHasAnswer")
                    : t("agent.questionNoAnswer"),
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </p>
              {question.answerPreview ? (
                <p className="mt-0.5 line-clamp-2 text-xs text-muted-foreground">
                  {question.answerPreview}
                </p>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

export function QuestionsWriteResult({
  output,
}: {
  output: AgentQuestionsWriteResult;
}) {
  const { t, formatNumber } = useI18n();
  if (output.validationError) {
    const conflictFields = output.action === "update" ? output.conflictFields ?? [] : [];
    const evidenceMissingFields = output.action === "update" ? output.evidenceMissingFields ?? [] : [];
    const driftConflictFields = conflictFields.filter((field) => !evidenceMissingFields.includes(field));
    const currentValues = output.action === "update"
      ? snapshotText(output.latestSnapshot, t("agent.writeDiffEmpty"))
      : null;
    if (conflictFields.length > 0 || evidenceMissingFields.length > 0) {
      return (
        <div className="text-sm">
          <p>{evidenceMissingFields.length > 0 ? t("agent.questionEvidenceMissing") : t("agent.questionUpdateConflict")}</p>
          {evidenceMissingFields.length > 0 ? (
            <p className="mt-1 text-xs text-muted-foreground">
              {t("agent.evidenceMissingKeys", { keys: evidenceMissingFields.join(", ") })}
            </p>
          ) : null}
          {driftConflictFields.length > 0 ? (
            <p className="mt-1 text-xs text-muted-foreground">
              {t("agent.conflictKeys", { keys: driftConflictFields.join(", ") })}
            </p>
          ) : null}
          {currentValues ? (
            <p className="mt-1 break-words text-xs text-muted-foreground">
              {t("agent.questionCurrentValues", { values: currentValues })}
            </p>
          ) : null}
          {output.action === "update" && output.questionId ? (
            <Link className="mt-1 inline-block text-xs underline" href={questionHref(output.questionId)}>
              {t("agent.openTheQuestion")}
            </Link>
          ) : null}
        </div>
      );
    }
    return (
      <p className="text-sm">
        {t("agent.questionsWriteFailed", {
          error: output.displayError ?? output.validationError,
        })}
      </p>
    );
  }

  if (output.action === "update") {
    const changedFields = output.changedFields ?? [];
    return (
      <div className="text-sm">
        <p>
          {output.status === "ok"
            ? output.noChanges
              ? t("agent.questionNoChanges")
              : t("agent.questionUpdated")
            : t("agent.questionUpdateFailed", {
                error: output.detail ?? t("agent.couldNotComplete"),
              })}
        </p>
        {output.question ? (
          <p className="mt-1 break-words text-xs text-muted-foreground">{output.question}</p>
        ) : null}
        {output.status === "ok" && changedFields.length > 0 ? (
          <p className="mt-1 text-xs text-muted-foreground">
            {t("agent.changedFields", { fields: changedFields.join(", ") })}
          </p>
        ) : null}
        {output.newTags && output.newTags.length > 0 ? (
          <p className="mt-1 text-xs text-muted-foreground">
            {t("agent.questionNewTags", { list: output.newTags.join(", ") })}
          </p>
        ) : null}
        {output.questionId ? (
          <Link className="mt-1 inline-block text-xs underline" href={questionHref(output.questionId)}>
            {t("agent.openTheQuestion")}
          </Link>
        ) : null}
      </div>
    );
  }

  return (
    <div className="text-sm">
      <p>
        {t("agent.questionsCreateSummary", {
          created: formatNumber(output.createdCount),
          duplicate: formatNumber(output.duplicateCount),
          failed: formatNumber(output.failedCount),
        })}
      </p>
      {output.items.length > 0 ? (
        <ul className="mt-2 space-y-1">
          {output.items.map((item) => {
            const itemQuestionId = item.questionId ?? item.existingQuestionId;
            return (
              <li key={item.index} className="break-words">
                <span className="text-xs text-muted-foreground">
                  {item.status === "created"
                    ? t("agent.questionItemCreated")
                    : item.status === "duplicate"
                      ? t("agent.questionItemDuplicate")
                      : t("agent.questionItemFailed")}
                </span>{" "}
                <span>{item.question}</span>
                {itemQuestionId ? (
                  <>
                    {" "}
                    <Link className="text-xs underline" href={questionHref(itemQuestionId)}>
                      {t("agent.openTheQuestion")}
                    </Link>
                  </>
                ) : null}
                {item.status === "failed" && item.detail ? (
                  <span className="block text-xs text-destructive">{item.detail}</span>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
      {output.newTags.length > 0 ? (
        <p className="mt-1 text-xs text-muted-foreground">
          {t("agent.questionNewTags", { list: output.newTags.join(", ") })}
        </p>
      ) : null}
    </div>
  );
}
