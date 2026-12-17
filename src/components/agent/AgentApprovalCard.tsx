"use client";

import { useEffect, useRef, useState } from "react";
import { getToolName, type ToolUIPart, type UIMessage } from "ai";
import {
  Confirmation,
  ConfirmationAction,
  ConfirmationActions,
  ConfirmationRequest,
} from "@/components/ai-elements/confirmation";
import { Badge } from "@/components/ui/badge";
import { Textarea } from "@/components/ui/textarea";
import { classifyDescriptionCompleteness } from "@/lib/jobs/descriptionCompleteness";
import { useI18n } from "@/i18n";
import { materializeAddJobSpanInput } from "@/lib/agent/jobDescriptionSpan";
import { agentToolLabelKey } from "@/lib/agent/toolLabels";
import {
  isNotionAgentToolName,
  NOTION_TOOL,
} from "@/lib/extensions/notion/constants";
import { notionCopy, type NotionCopyKey } from "@/lib/extensions/notion/copy";
import {
  isFeishuAgentToolName,
  FEISHU_TOOL,
} from "@/lib/extensions/feishu/constants";
import { feishuCopy, type FeishuCopyKey } from "@/lib/extensions/feishu/copy";
import { AgentProposalStatus } from "@/components/agent/AgentProposalStatus";
import {
  operationProposalDerivedLabelKey,
  useOperationProposal,
} from "@/components/agent/operationProposalState";
import { AgentWriteFieldDiffList } from "@/components/agent/AgentWriteFieldDiffs";
import { readAgentWriteFieldDiffs, type AgentWriteFieldDiff } from "@/lib/agent/writeDiffs";

export { AgentWriteFieldDiffList };

type Respond = (r: {
  id: string;
  approved: boolean;
  reason?: string;
  editedInput?: Record<string, unknown>;
}) => void;

function Row({ label, value }: { label: string; value?: string }) {
  if (!value) return null;
  return (
    <div className="grid grid-cols-[7rem_1fr] gap-2 py-0.5 text-sm">
      <span className="text-muted-foreground">{label}</span>
      {/* Text, never an anchor: this value came from an attacker-authorable
          posting by way of the model. */}
      <span className="break-words">{value}</span>
    </div>
  );
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

export function AgentDerivedEvidenceList({ evidence }: { evidence: Record<string, string> }) {
  const { t } = useI18n();
  const entries = Object.entries(evidence).filter(([, quote]) => quote.trim().length > 0);
  if (entries.length === 0) return null;
  return (
    <div className="mt-2 rounded-sm border border-amber-500/30 bg-amber-500/5 p-2" data-testid="agent-derived-evidence">
      <p className="text-xs font-medium text-muted-foreground">{t("agent.writeEvidenceTitle")}</p>
      <div className="mt-1 space-y-1">
        {entries.map(([field, quote]) => (
          <div key={field} className="grid grid-cols-[7rem_1fr] gap-2 text-xs">
            <span className="break-words font-medium">{field}</span>
            {/* Plain text only: this quote is attacker-authorable source text. */}
            <span className="min-w-0 whitespace-pre-wrap break-words text-muted-foreground">{quote}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

function vocatryaToolMetadata(part: ToolUIPart): Record<string, unknown> | null {
  const metadata = part.toolMetadata && typeof part.toolMetadata === "object"
    ? (part.toolMetadata as Record<string, unknown>)
    : null;
  return metadata?.vocatrya && typeof metadata.vocatrya === "object"
    ? (metadata.vocatrya as Record<string, unknown>)
    : null;
}

export function toolPartWriteFieldDiffs(part: ToolUIPart): AgentWriteFieldDiff[] {
  return readAgentWriteFieldDiffs(vocatryaToolMetadata(part)?.fieldDiffs);
}

export function toolPartWriteTarget(part: ToolUIPart): Record<string, string | null> | undefined {
  const raw = vocatryaToolMetadata(part)?.writeTarget;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  return Object.fromEntries(
    Object.entries(raw as Record<string, unknown>).filter(
      (entry): entry is [string, string | null] => typeof entry[1] === "string" || entry[1] === null,
    ),
  );
}

export function toolPartCreateItems(part: ToolUIPart): { index: number; question: string; duplicate: boolean }[] {
  const raw = vocatryaToolMetadata(part)?.createItems;
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((row) => {
    if (!row || typeof row !== "object" || Array.isArray(row)) return [];
    const item = row as Record<string, unknown>;
    return typeof item.index === "number" && typeof item.question === "string"
      ? [{ index: item.index, question: item.question, duplicate: item.duplicate === true }]
      : [];
  });
}

export function toolPartDerivedEvidence(part: ToolUIPart): Record<string, string> {
  const raw = vocatryaToolMetadata(part)?.derivedEvidence;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  return Object.fromEntries(
    Object.entries(raw as Record<string, unknown>).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string" && entry[1].trim().length > 0,
    ),
  );
}

function AddJobBody({
  input,
  pastedText,
  priorMessages,
}: {
  input: Record<string, unknown>;
  pastedText?: string;
  priorMessages?: readonly UIMessage[];
}) {
  const { t } = useI18n();
  const directDescription = pastedText ?? text(input.jobDescription);
  const spanResult =
    !directDescription && priorMessages?.length
      ? materializeAddJobSpanInput(input, priorMessages, pastedText)
      : null;
  const spanDescription =
    spanResult?.ok && spanResult.resolvedFromSpan
      ? text(spanResult.input.jobDescription)
      : undefined;
  const description = directDescription ?? spanDescription;
  const source =
    pastedText || spanDescription
      ? t("agent.pastedVerbatim")
      : t("agent.modelSupplied");
  const completeness = description
    ? classifyDescriptionCompleteness(description)
    : undefined;
  const tags = Array.isArray(input.tags) ? input.tags.join(", ") : undefined;

  return (
    <div>
      <Row label={t("common.company")} value={text(input.company)} />
      <Row label={t("agent.jobTitle")} value={text(input.jobTitle)} />
      <Row label={t("common.location")} value={text(input.location)} />
      <Row label={t("agent.source")} value={text(input.source)} />
      <Row label={t("common.url")} value={text(input.jobUrl)} />
      <Row label={t("common.salary")} value={text(input.salaryRange)} />
      <Row label={t("common.tags")} value={tags} />
      {description ? (
        <div className="mt-2 rounded-sm border bg-muted/20 p-2">
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <span>
              {t("agent.descriptionMeta", {
                source,
                chars: description.length,
              })}
            </span>
            {completeness && <Badge variant="outline">{completeness}</Badge>}
          </div>
          {/* Collapsed to ~200 chars: this is verbatim third-party content
              the model did not author, so it is the least interesting thing
              on the card, and a 6KB block would push Confirm below the fold. */}
          <p className="mt-1 line-clamp-3 text-xs">
            {description.slice(0, 200)}
          </p>
        </div>
      ) : (
        <p className="mt-2 text-xs text-muted-foreground">
          {t("agent.noDescriptionAsk")}
        </p>
      )}
    </div>
  );
}

// TODAY-PLAN: the suggest draft is the only approval-gated action — what
// the card lists is verbatim what gets saved on Confirm, since the gated
// toolCall replays this same input.
function TodayPlanBody({ input }: { input: Record<string, unknown> }) {
  const { t } = useI18n();
  const items = Array.isArray(input.items)
    ? input.items.filter((i): i is string => typeof i === "string")
    : [];
  const target = text(input.target);
  return (
    <div className="mt-1">
      <Row
        label={t("todayPlan.cardTarget")}
        value={
          target === "tomorrow"
            ? t("todayPlan.tomorrow")
            : t("todayPlan.today")
        }
      />
      {items.length > 0 && (
        <ul className="mt-1 list-disc space-y-0.5 pl-4 text-sm">
          {items.map((item, i) => (
            <li key={i} className="break-words">
              {item}
            </li>
          ))}
        </ul>
      )}
      <p className="mt-1 text-xs text-muted-foreground">
        {t("todayPlan.adoptHint")}
      </p>
    </div>
  );
}

// INTERVIEW-WRITE: the card shows the exact fields that will be written on
// Confirm — the approval-bound toolCall replays this same input.
function InterviewWriteBody({ input }: { input: Record<string, unknown> }) {
  const { t } = useI18n();
  const action = text(input.action);
  const schedule =
    text(input.scheduledDate) &&
    (typeof input.scheduledHour === "number"
      ? `${text(input.scheduledDate)} ${String(input.scheduledHour).padStart(2, "0")}:${String(typeof input.scheduledMinute === "number" ? input.scheduledMinute : 0).padStart(2, "0")}`
      : text(input.scheduledDate));
  const prepPoints = Array.isArray(input.prepPoints)
    ? input.prepPoints.filter((i): i is string => typeof i === "string")
    : [];
  const items = Array.isArray(input.reflectionItems)
    ? input.reflectionItems.filter(
        (i): i is { questionText?: unknown; answerNotes?: unknown } =>
          typeof i === "object" && i !== null,
      )
    : [];
  return (
    <div className="mt-1">
      <Row
        label={t("agentInterview.action")}
        value={action ? t(`agentInterview.${action}`) : undefined}
      />
      <Row label={t("agentInterview.round")} value={text(input.label)} />
      <Row label={t("agentInterview.scheduledAt")} value={schedule} />
      <Row label={t("agentInterview.format")} value={text(input.format)} />
      <Row label={t("agentInterview.status")} value={text(input.status)} />
      <Row label={t("agentInterview.result")} value={text(input.result)} />
      <Row label={t("agentInterview.notes")} value={text(input.notes)} />
      {prepPoints.length > 0 && (
        <div className="mt-2 rounded-sm border bg-muted/20 p-2">
          <p className="text-xs text-muted-foreground">
            {t("agentInterview.prep")}
          </p>
          <ul className="mt-1 max-h-40 list-disc space-y-0.5 overflow-auto pl-4 text-xs">
            {prepPoints.map((point, i) => (
              <li key={i} className="break-words">
                {point}
              </li>
            ))}
          </ul>
        </div>
      )}
      {text(input.reflectionText) && (
        <div className="mt-2 rounded-sm border bg-muted/20 p-2">
          <p className="text-xs text-muted-foreground">
            {t("agentInterview.reflection")}
          </p>
          <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-words text-xs">
            {text(input.reflectionText)}
          </pre>
        </div>
      )}
      {items.length > 0 && (
        <div className="mt-2 rounded-sm border bg-muted/20 p-2">
          <ul className="mt-1 max-h-40 space-y-1 overflow-auto text-xs">
            {items.map((item, i) => (
              <li key={i} className="break-words">
                <span className="font-medium">{text(item.questionText)}</span>
                {text(item.answerNotes) ? (
                  <span className="text-muted-foreground">
                    {` — ${text(item.answerNotes)}`}
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      )}
      <p className="mt-1 text-xs text-muted-foreground">
        {t("agentInterview.confirmHint")}
      </p>
    </div>
  );
}

function QuestionsWriteBody({
  input,
  writeTarget,
  createItems,
}: {
  input: Record<string, unknown>;
  writeTarget?: Record<string, string | null>;
  createItems?: { index: number; question: string; duplicate: boolean }[];
}) {
  const { t } = useI18n();
  const tagsOf = (value: unknown) =>
    Array.isArray(value)
      ? value.filter((tag): tag is string => typeof tag === "string").join(", ")
      : undefined;

  if (input.action === "update") {
    const question = text(input.question);
    // Presence is significant here: an empty string is the explicit
    // clear-answer operation and must stay visible on the approval card.
    const answer = typeof input.answer === "string" ? input.answer : undefined;
    const tags = tagsOf(input.tags);
    // The stem positions the write for the user; the UUID is a technical
    // detail, demoted out of the primary target row (AWR-S1).
    const stem = writeTarget?.question ?? question ?? undefined;
    const folder = writeTarget && Object.prototype.hasOwnProperty.call(writeTarget, "folder")
      ? writeTarget.folder ?? t("questions.unfiled")
      : undefined;
    return (
      <div className="mt-1">
        <Row
          label={t("agent.questionWriteTarget")}
          value={stem ?? text(input.questionId) ?? "—"}
        />
        {folder ? <Row label={t("questions.folder")} value={folder} /> : null}
        {question !== undefined && stem !== undefined && question !== stem ? (
          <Row label={t("agent.questionWriteQuestion")} value={question} />
        ) : null}
        {answer !== undefined ? (
          <div className="mt-2 rounded-sm border bg-muted/20 p-2">
            <p className="text-xs text-muted-foreground">
              {t("agent.questionWriteAnswer")}
            </p>
            <p className="mt-1 line-clamp-3 whitespace-pre-wrap break-words text-xs">
              {answer || t("agent.questionAnswerCleared")}
            </p>
          </div>
        ) : null}
        {tags !== undefined ? <Row label={t("common.tags")} value={tags || "—"} /> : null}
        {text(input.questionId) ? (
          <p className="mt-1 font-mono text-[10px] text-muted-foreground/70" data-testid="question-write-target-id">
            ID: {text(input.questionId)}
          </p>
        ) : null}
        <p className="mt-1 text-xs text-muted-foreground">
          {t("agent.questionUpdateApprovalHint")}
        </p>
      </div>
    );
  }

  const items = Array.isArray(input.items)
    ? input.items.filter(
        (item): item is { question?: unknown; answer?: unknown; tags?: unknown } =>
          Boolean(item) && typeof item === "object",
      )
    : [];
  return (
    <div className="mt-1">
      <p className="text-xs text-muted-foreground">
        {t("agent.questionCreateApprovalHint", { count: items.length })}
      </p>
      {items.length > 0 ? (
        <ul className="mt-2 max-h-64 space-y-2 overflow-auto">
          {items.map((item, index) => {
            const answer = text(item.answer);
            const tags = tagsOf(item.tags);
            const duplicate = createItems?.find((row) => row.index === index)?.duplicate === true;
            return (
              <li key={index} className="rounded-sm border bg-muted/20 p-2">
                <p className="break-words text-sm">
                  {text(item.question) ?? "—"}
                  {duplicate ? (
                    <Badge variant="secondary" className="ml-2 align-middle text-[10px]" data-testid="question-duplicate-badge">
                      {t("agent.questionDuplicateBadge")}
                    </Badge>
                  ) : null}
                </p>
                {tags ? (
                  <p className="mt-1 text-xs text-muted-foreground">
                    {t("common.tags")}: {tags}
                  </p>
                ) : null}
                {answer ? (
                  <p className="mt-1 line-clamp-2 whitespace-pre-wrap break-words text-xs text-muted-foreground">
                    {answer.slice(0, 240)}
                  </p>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}

function deckSlidePreviewList(value: unknown): { title: string; layout: string }[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return [];
    const row = item as Record<string, unknown>;
    return [{
      title: typeof row.title === "string" ? row.title : "",
      layout: typeof row.layout === "string" ? row.layout : "",
    }];
  });
}

function DeckSlidePreview({ slides, emptyLabel }: { slides: { title: string; layout: string }[]; emptyLabel: string }) {
  const { t } = useI18n();
  if (slides.length === 0) return null;
  return (
    // Decks cap at 30 slides, so the scrollable list renders every page —
    // approving a structure write means seeing the whole outline.
    <ul className="mt-2 max-h-48 space-y-1 overflow-auto">
      {slides.map((slide, index) => (
        <li key={index} className="break-words text-xs">
          <span className="text-muted-foreground">{index + 1}.</span>{" "}
          <span>{slide.title || emptyLabel}</span>
          {slide.layout ? (
            <span className="text-muted-foreground">
              {" · "}
              {t(`decks.layouts.${slide.layout}`) === `decks.layouts.${slide.layout}`
                ? slide.layout
                : t(`decks.layouts.${slide.layout}`)}
            </span>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

function DeckWriteBody({
  input,
  writeTarget,
}: {
  input: Record<string, unknown>;
  writeTarget?: Record<string, string | null>;
}) {
  const { t } = useI18n();
  const categoryOf = (value: unknown) =>
    typeof value === "string" && value
      ? (t(`decks.categories.${value}`) === `decks.categories.${value}` ? value : t(`decks.categories.${value}`))
      : undefined;
  const themeOf = (value: unknown) =>
    typeof value === "string" && value
      ? (t(`decks.themes.${value}`) === `decks.themes.${value}` ? value : t(`decks.themes.${value}`))
      : undefined;

  if (input.action === "create") {
    const slides = deckSlidePreviewList(input.slides);
    return (
      <div className="mt-1">
        <Row label={t("agent.deckWriteTitle")} value={text(input.title)} />
        <Row label={t("agent.deckWriteCategory")} value={categoryOf(input.category)} />
        <Row label={t("agent.deckWriteTheme")} value={themeOf(input.themeId)} />
        {slides.length > 0 ? (
          <>
            <p className="mt-2 text-xs text-muted-foreground">
              {t("agent.deckWriteSlidesHeading", { count: slides.length })}
            </p>
            <DeckSlidePreview slides={slides} emptyLabel={t("agent.deckUntitledSlide")} />
          </>
        ) : (
          <p className="mt-2 text-xs text-muted-foreground">{t("agent.deckWriteEmptyStart")}</p>
        )}
        <p className="mt-1 text-xs text-muted-foreground">
          {t("agent.deckCreateApprovalHint")}
        </p>
      </div>
    );
  }

  const targetTitle = writeTarget?.title ?? undefined;
  const slides = deckSlidePreviewList(input.slides);
  const single = input.slide && typeof input.slide === "object" && !Array.isArray(input.slide)
    ? input.slide as Record<string, unknown>
    : null;
  return (
    <div className="mt-1">
      <Row
        label={t("agent.deckWriteTarget")}
        value={targetTitle ?? text(input.deckId) ?? "—"}
      />
      {text(input.title) ? <Row label={t("agent.deckWriteTitle")} value={text(input.title)} /> : null}
      {categoryOf(input.category) ? <Row label={t("agent.deckWriteCategory")} value={categoryOf(input.category)} /> : null}
      {themeOf(input.themeId) ? <Row label={t("agent.deckWriteTheme")} value={themeOf(input.themeId)} /> : null}
      {slides.length > 0 ? (
        <>
          <p className="mt-2 text-xs text-muted-foreground">
            {t("agent.deckWriteReplaceSlides", { count: slides.length })}
          </p>
          <DeckSlidePreview slides={slides} emptyLabel={t("agent.deckUntitledSlide")} />
        </>
      ) : null}
      {single ? (
        <p className="mt-2 break-words text-xs text-muted-foreground">
          {t("agent.deckWriteSingleSlide", {
            title: typeof single.title === "string" && single.title ? single.title : t("agent.deckUntitledSlide"),
          })}
        </p>
      ) : null}
      {text(input.deckId) ? (
        <p className="mt-1 font-mono text-[10px] text-muted-foreground/70" data-testid="deck-write-target-id">
          ID: {text(input.deckId)}
        </p>
      ) : null}
      <p className="mt-1 text-xs text-muted-foreground">
        {t("agent.deckUpdateApprovalHint")}
      </p>
    </div>
  );
}

function MatchJobBody({ input }: { input: Record<string, unknown> }) {
  const { t } = useI18n();
  const resumeTitle = text(input.resumeTitle);
  return (
    <div className="mt-1">
      <Row
        label={t("matchAnalysis.sourceLabel")}
        value={resumeTitle ?? t("matchAnalysis.sourceCareerProfile")}
      />
      <p className="mt-1 text-xs text-muted-foreground">
        {t("agent.matchApprovalHint")}
      </p>
    </div>
  );
}

// EXT-NOTION: the card shows the exact destination and the verbatim content
// that will be sent — what the user sees here is what the remote call sends,
// since the approval-bound toolCall replays this same input.
function NotionWriteBody({
  toolName,
  input,
}: {
  toolName: string;
  input: Record<string, unknown>;
}) {
  const { locale } = useI18n();
  const nt = notionCopy(locale);
  const target = text(input.target);
  const title = text(input.title);
  const content = text(input.content);
  const pages =
    toolName === NOTION_TOOL.deletePages && Array.isArray(input.targets)
      ? [...new Set(input.targets.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((item) => item.trim()))]
      : [];
  const properties =
    input.properties && typeof input.properties === "object"
      ? JSON.stringify(input.properties, null, 2)
      : undefined;
  return (
    <div className="mt-1">
      <Row
        label={
          toolName === NOTION_TOOL.createPage
            ? nt["approval.destination"]
            : nt["approval.target"]
        }
        value={target ?? title}
      />
      {title && <Row label={nt["approval.title"]} value={title} />}
      {content && (
        <div className="mt-2 rounded-sm border bg-muted/20 p-2">
          <p className="text-xs text-muted-foreground">
            {nt["approval.content"]}
          </p>
          <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-words text-xs">
            {content}
          </pre>
        </div>
      )}
      {pages.length > 0 && (
        <div className="mt-2 rounded-sm border bg-muted/20 p-2">
          <p className="text-xs text-muted-foreground">{nt["approval.pages"]}</p>
          <ul className="mt-1 max-h-40 list-disc space-y-0.5 overflow-auto pl-4 text-xs">
            {pages.map((page) => (
              <li key={page} className="break-all">{page}</li>
            ))}
          </ul>
          <p className="mt-2 text-xs text-muted-foreground">{nt["approval.deleteNote"]}</p>
        </div>
      )}
      {properties && (
        <div className="mt-2 rounded-sm border bg-muted/20 p-2">
          <p className="text-xs text-muted-foreground">
            {nt["approval.properties"]}
          </p>
          <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-words text-xs">
            {properties}
          </pre>
        </div>
      )}
    </div>
  );
}

// EXT-FEISHU: same display contract as the Notion write body — the exact
// target and the verbatim content/edits that will be sent, nothing else.
function FeishuWriteBody({
  toolName,
  input,
}: {
  toolName: string;
  input: Record<string, unknown>;
}) {
  const { locale } = useI18n();
  const ft = feishuCopy(locale);
  const target = text(input.target);
  const title = text(input.title);
  const content = text(input.content);
  const folder = text(input.folderToken);
  const edits =
    toolName === FEISHU_TOOL.updateContent && Array.isArray(input.edits)
      ? (input.edits as Array<{ blockId?: unknown; newText?: unknown }>).filter(
          (edit) => edit && typeof edit === "object",
        )
      : [];
  return (
    <div className="mt-1">
      <Row
        label={
          toolName === FEISHU_TOOL.createDoc
            ? ft["approval.destination"]
            : ft["approval.target"]
        }
        value={toolName === FEISHU_TOOL.createDoc ? folder ?? target : target}
      />
      {title && <Row label={ft["approval.title"]} value={title} />}
      {content && (
        <div className="mt-2 rounded-sm border bg-muted/20 p-2">
          <p className="text-xs text-muted-foreground">
            {ft["approval.content"]}
          </p>
          <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-words text-xs">
            {content}
          </pre>
        </div>
      )}
      {edits.length > 0 && (
        <div className="mt-2 rounded-sm border bg-muted/20 p-2">
          <p className="text-xs text-muted-foreground">{ft["approval.edits"]}</p>
          <ul className="mt-1 max-h-40 space-y-1 overflow-auto text-xs">
            {edits.map((edit, index) => (
              <li key={index} className="break-words">
                <span className="break-all text-muted-foreground">
                  {text(edit.blockId) ?? "—"}
                </span>
                <span className="mx-1">→</span>
                <span>{text(edit.newText) ?? ""}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function UpdateJobBody({ input }: { input: Record<string, unknown> }) {
  const { t } = useI18n();
  const description = text(input.jobDescription);
  return (
    <div>
      <Row label={t("common.company")} value={text(input.company)} />
      <Row label={t("agent.jobTitle")} value={text(input.jobTitle)} />
      <Row label={t("common.location")} value={text(input.location)} />
      <Row label={t("agent.source")} value={text(input.source)} />
      <Row label={t("common.url")} value={text(input.jobUrl)} />
      <Row label={t("common.salary")} value={text(input.salaryRange)} />
      <Row label={t("agent.jobType")} value={text(input.jobType)} />
      <Row label={t("agent.workplaceType")} value={text(input.workplaceType)} />
      <Row label={t("agent.deadline")} value={text(input.deadlineOn) ?? text(input.dueDate)} />
      {description ? (
        <div className="mt-2 rounded-sm border bg-muted/20 p-2">
          <p className="text-xs text-muted-foreground">{t("agent.updatedDescription")}</p>
          <p className="mt-1 line-clamp-3 text-xs">{description.slice(0, 240)}</p>
        </div>
      ) : null}
    </div>
  );
}

function UpdateApplicationStatusBody({ input }: { input: Record<string, unknown> }) {
  const { t } = useI18n();
  const step = input.step && typeof input.step === "object"
    ? (input.step as Record<string, unknown>)
    : null;
  return (
    <div>
      <Row label={t("agent.applicationStatus")} value={text(input.status)} />
      <Row label={t("agent.appliedDate")} value={text(input.appliedDate)} />
      {step ? (
        <div className="mt-2 rounded-sm border bg-muted/20 p-2">
          <Row label={t("agent.processStep")} value={text(step.label)} />
          <Row label={t("agent.stepCategory")} value={text(step.category)} />
          <Row label={t("agent.stepResult")} value={text(step.result)} />
          <Row label={t("agent.stepScheduledAt")} value={text(step.scheduledAt)} />
          <Row label={t("agent.stepNotes")} value={text(step.notes)} />
        </div>
      ) : null}
    </div>
  );
}

export function AgentProposalInputBody({
  toolName,
  input,
  pastedText,
  priorMessages,
  writeTarget,
  createItems,
}: {
  toolName: string;
  input: Record<string, unknown>;
  pastedText?: string;
  priorMessages?: readonly UIMessage[];
  writeTarget?: Record<string, string | null>;
  createItems?: { index: number; question: string; duplicate: boolean }[];
}) {
  switch (toolName) {
    case "add_job":
      return (
        <AddJobBody
          input={input}
          pastedText={pastedText}
          priorMessages={priorMessages}
        />
      );
    case "interview_write":
      return <InterviewWriteBody input={input} />;
    case "questions_write":
      return <QuestionsWriteBody input={input} writeTarget={writeTarget} createItems={createItems} />;
    case "deck_write":
      return <DeckWriteBody input={input} writeTarget={writeTarget} />;
    case "match_job":
      return <MatchJobBody input={input} />;
    case "update_job":
      return <UpdateJobBody input={input} />;
    case "update_application_status":
      return <UpdateApplicationStatusBody input={input} />;
    case "today_plan":
      return <TodayPlanBody input={input} />;
    default:
      if (isNotionAgentToolName(toolName)) {
        return <NotionWriteBody toolName={toolName} input={input} />;
      }
      if (isFeishuAgentToolName(toolName)) {
        return <FeishuWriteBody toolName={toolName} input={input} />;
      }
      return null;
  }
}

export function AgentApprovalCard({
  part,
  pastedText,
  priorMessages,
  onRespond,
}: {
  part: ToolUIPart;
  pastedText?: string;
  priorMessages?: readonly UIMessage[];
  onRespond: Respond;
}) {
  const { t, locale } = useI18n();
  const [declining, setDeclining] = useState(false);
  const [reason, setReason] = useState("");
  const [editingInput, setEditingInput] = useState(false);
  const [inputDraft, setInputDraft] = useState("");
  const [inputEditError, setInputEditError] = useState<string | null>(null);
  const cardRef = useRef<HTMLDivElement>(null);

  // A blocking decision: focus moves here when it appears.
  useEffect(() => {
    if (part.state === "approval-requested") cardRef.current?.focus();
  }, [part.state]);

  const approvalId = part.approval?.id;
  const approved = part.approval?.approved;
  const toolName = getToolName(part);
  const detachedWrite = isNotionAgentToolName(toolName) || isFeishuAgentToolName(toolName);
  // Even when this static transcript part never changes after an inner durable
  // decision, subscribe to the shared proposal row. The hook is unconditional
  // because this card can enter/leave ownership as streaming states change.
  const durableSnapshot = useOperationProposal({
    approvalId: detachedWrite ? approvalId : undefined,
  });

  // AWU-APPROVAL (D5): the card owns the whole approval lifecycle —
  // requested, responded, executed, denied and failed — so an approval-gated
  // tool reads as one card that settles, not a request that vanishes. Output
  // states only count when the part actually carries an approval record; a
  // plain tool output is the result card's job.
  const owns =
    part.state === "approval-requested" ||
    part.state === "approval-responded" ||
    (Boolean(part.approval) &&
      (part.state === "output-available" ||
        part.state === "output-denied" ||
        part.state === "output-error"));
  if (!owns) return null;

  const durableProposal = detachedWrite ? durableSnapshot.proposal : null;
  const input = (part.input ?? {}) as Record<string, unknown>;
  const durableTerminal = durableProposal
    ? ["succeeded", "failed", "uncertain", "cancelled", "rejected", "withdrawn", "expired", "superseded", "unverified"].includes(durableProposal.derived)
    : false;
  const settled =
    part.state === "output-available" ||
    part.state === "output-denied" ||
    part.state === "output-error" ||
    durableTerminal;

  const transcriptStatusLabel = (() => {
    switch (part.state) {
      case "approval-requested":
        return t("agent.needsApproval");
      case "approval-responded":
        return approved === false
          ? t("agent.approvalDenied")
          : t("agent.approvalRunning");
      case "output-available":
        return t("agent.approvalExecuted");
      case "output-denied":
        return t("agent.approvalDenied");
      case "output-error":
        return t("agent.approvalFailed");
      default:
        return "";
    }
  })();
  const statusLabel = durableProposal
    ? t(`agentProposal.${operationProposalDerivedLabelKey(durableProposal.toolName, durableProposal.derived)}`)
    : transcriptStatusLabel;
  const statusDestructive = durableProposal
    ? ["failed", "rejected", "expired", "uncertain", "unverified"].includes(durableProposal.derived)
    : part.state === "output-denied" ||
      part.state === "output-error" ||
      (part.state === "approval-responded" && approved === false);

  const body = (
    <>
      <AgentProposalInputBody
        toolName={toolName}
        input={input}
        pastedText={pastedText}
        priorMessages={priorMessages}
        writeTarget={toolPartWriteTarget(part)}
        createItems={toolPartCreateItems(part)}
      />
      <AgentWriteFieldDiffList diffs={toolPartWriteFieldDiffs(part)} />
      <AgentDerivedEvidenceList evidence={toolPartDerivedEvidence(part)} />
    </>
  );

  const declineReason =
    (part.state === "output-denied" ||
      (part.state === "approval-responded" && approved === false)) &&
    part.approval?.reason
      ? part.approval.reason
      : undefined;
  const errorText =
    part.state === "output-error" && typeof (part as { errorText?: unknown }).errorText === "string"
      ? ((part as { errorText?: string }).errorText as string)
      : undefined;
  const inputJson = JSON.stringify(input, null, 2);
  const decisionControlsSuppressed = Boolean(
    durableProposal && durableProposal.derived !== "pending",
  );
  const canEditInput =
    part.state === "approval-requested" &&
    !isNotionAgentToolName(toolName) &&
    !isFeishuAgentToolName(toolName);
  const confirmApproval = () => {
    if (!approvalId) return;
    if (!editingInput) {
      onRespond({ id: approvalId, approved: true });
      return;
    }
    try {
      const parsed = JSON.parse(inputDraft) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        setInputEditError(t("agent.approvalInputEditInvalid"));
        return;
      }
      setInputEditError(null);
      onRespond({
        id: approvalId,
        approved: true,
        ...(inputDraft.trim() === inputJson.trim()
          ? {}
          : { editedInput: parsed as Record<string, unknown> }),
      });
    } catch {
      setInputEditError(t("agent.approvalInputEditInvalid"));
    }
  };

  return (
    <Confirmation
      ref={cardRef}
      tabIndex={-1}
      approval={part.approval}
      state={part.state}
      className="rounded-sm p-3 outline-hidden"
    >
      <div className="flex items-center gap-2">
        <Badge variant={statusDestructive ? "destructive" : "secondary"}>
          {statusLabel}
        </Badge>
        <span className="text-sm font-semibold">
          {agentToolLabelKey(toolName)
            ? t(agentToolLabelKey(toolName)!)
            : isNotionAgentToolName(toolName)
              ? notionCopy(locale)[`tool.${toolName}` as NotionCopyKey]
              : isFeishuAgentToolName(toolName)
                ? feishuCopy(locale)[`tool.${toolName}` as FeishuCopyKey]
                : t("agent.tools.generic")}
        </span>
      </div>

      {settled ? (
        // Settled states collapse to a status line; the parameters stay one
        // tap away instead of duplicating the full request body under the
        // result card.
        <details className="text-xs">
          <summary className="cursor-pointer select-none text-muted-foreground">
            {t("agent.approvalShowParams")}
          </summary>
          <div className="mt-1">{body}</div>
        </details>
      ) : (
        body
      )}

      {declineReason ? (
        <p className="text-xs text-muted-foreground">
          {t("agent.approvalDeniedReason", { reason: declineReason })}
        </p>
      ) : null}
      {errorText ? (
        <p className="text-xs text-destructive">{errorText}</p>
      ) : null}

      {part.state === "approval-responded" && approved !== false &&
        (!durableProposal || ["queued", "running", "cancelling"].includes(durableProposal.derived)) && (
        <p className="text-xs text-muted-foreground">{t("agent.waiting")}</p>
      )}

      {/* Detached extension writes: the transcript part is only the display;
          the durable proposal is the authority. Hydrate its real state so
          queued ≠ succeeded stays honest across refresh/restart. */}
      {(isNotionAgentToolName(toolName) || isFeishuAgentToolName(toolName)) &&
        approvalId && <AgentProposalStatus approvalId={approvalId} />}

      {!decisionControlsSuppressed && <ConfirmationRequest>
        {canEditInput ? (
          <div className="space-y-2">
            <ConfirmationAction
              variant="ghost"
              className="h-7 px-2 text-xs"
              onClick={() => {
                setEditingInput((open) => {
                  if (!open) setInputDraft(inputJson);
                  return !open;
                });
                setInputEditError(null);
              }}
            >
              {editingInput ? t("agent.approvalInputEditHide") : t("agent.approvalInputEdit")}
            </ConfirmationAction>
            {editingInput ? (
              <div className="space-y-1">
                <Textarea
                  value={inputDraft}
                  onChange={(event) => setInputDraft(event.target.value)}
                  rows={Math.min(12, Math.max(4, inputJson.split("\n").length))}
                  className="font-mono text-xs"
                  aria-label={t("agent.approvalInputEdit")}
                />
                <p className="text-xs text-muted-foreground">{t("agent.approvalInputEditHint")}</p>
                {inputEditError ? <p className="text-xs text-destructive">{inputEditError}</p> : null}
              </div>
            ) : null}
          </div>
        ) : null}
        {declining && (
          <div className="space-y-2">
            <Textarea
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder={t("agent.declineReasonPlaceholder")}
              rows={2}
            />
            <div className="flex gap-2">
              <ConfirmationAction
                onClick={() =>
                  approvalId &&
                  onRespond({ id: approvalId, approved: false, reason })
                }
              >
                {t("agent.send")}
              </ConfirmationAction>
              <ConfirmationAction
                variant="ghost"
                onClick={() =>
                  approvalId && onRespond({ id: approvalId, approved: false })
                }
              >
                {t("agent.skip")}
              </ConfirmationAction>
            </div>
          </div>
        )}
      </ConfirmationRequest>}

      {!declining && !decisionControlsSuppressed && (
        <ConfirmationActions>
          <ConfirmationAction
            onClick={confirmApproval}
          >
            {t(toolName === "today_plan" && input.action === "suggest" ? "todayPlan.adopt" : "agent.confirm")}
          </ConfirmationAction>
          {/* Client-side and always available — it must not depend on a
              server round-trip succeeding. */}
          <ConfirmationAction variant="outline" onClick={() => setDeclining(true)}>
            {t("agent.cancel")}
          </ConfirmationAction>
        </ConfirmationActions>
      )}
    </Confirmation>
  );
}
