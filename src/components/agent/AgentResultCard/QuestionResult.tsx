"use client";

import type {
  AgentListQuestionsResult,
  AgentQuestionsWriteResult,
} from "@/models/agent.model";
import { useI18n } from "@/i18n";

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
    return (
      <p className="text-sm">
        {t("agent.questionsWriteFailed", {
          error: output.displayError ?? output.validationError,
        })}
      </p>
    );
  }

  if (output.action === "update") {
    return (
      <div className="text-sm">
        <p>
          {output.status === "ok"
            ? t("agent.questionUpdated")
            : t("agent.questionUpdateFailed", {
                error: output.detail ?? t("agent.couldNotComplete"),
              })}
        </p>
        {output.newTags && output.newTags.length > 0 ? (
          <p className="mt-1 text-xs text-muted-foreground">
            {t("agent.questionNewTags", { list: output.newTags.join(", ") })}
          </p>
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
          {output.items.map((item) => (
            <li key={item.index} className="break-words">
              <span className="text-xs text-muted-foreground">
                {item.status === "created"
                  ? t("agent.questionItemCreated")
                  : item.status === "duplicate"
                    ? t("agent.questionItemDuplicate")
                    : t("agent.questionItemFailed")}
              </span>{" "}
              <span>{item.question}</span>
            </li>
          ))}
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
