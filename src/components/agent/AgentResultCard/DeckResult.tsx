"use client";

import Link from "next/link";
import type {
  AgentDeckWriteResult,
  AgentGetDeckResult,
  AgentListDecksResult,
} from "@/models/agent.model";
import { useI18n } from "@/i18n";

function deckHref(deckId: string): string {
  return `/dashboard/extensions/decks/${encodeURIComponent(deckId)}`;
}

function snapshotText(
  snapshot: Record<string, { value: unknown }> | undefined,
  emptyLabel: string,
): string | null {
  if (!snapshot) return null;
  const entries = Object.entries(snapshot).map(([field, row]) => {
    const value = row.value;
    let text = typeof value === "string"
      ? value
      : value == null
        ? ""
        : JSON.stringify(value);
    // slidesHash values are opaque fingerprints — shorten them for display.
    if (field === "slidesHash" && text.length > 12) text = `${text.slice(0, 12)}…`;
    if (text.length > 240) text = `${text.slice(0, 237)}…`;
    return `${field}: ${text || emptyLabel}`;
  });
  return entries.length > 0 ? entries.join(" · ") : null;
}

function categoryLabel(t: (key: string) => string, category: string): string {
  const key = `decks.categories.${category}`;
  const label = t(key);
  return label === key ? category : label;
}

export function ListDecksResult({
  output,
}: {
  output: AgentListDecksResult;
}) {
  const { t, formatNumber } = useI18n();
  if (output.status === "unavailable") {
    return (
      <p className="text-sm">
        {t("agent.decksUnavailable", { reason: output.reason })}
      </p>
    );
  }
  return (
    <div className="text-sm">
      <p>
        {output.truncated
          ? t("agent.listedDecksTruncated", { count: formatNumber(output.total) })
          : t("agent.listedDecks", { count: formatNumber(output.total) })}
      </p>
      {output.decks.length > 0 ? (
        <ul className="mt-2 space-y-2">
          {output.decks.map((deck) => (
            <li key={deck.id}>
              <Link className="break-words underline" href={deckHref(deck.id)}>
                {deck.title}
              </Link>
              <p className="mt-0.5 text-xs text-muted-foreground">
                {[
                  categoryLabel(t, deck.category),
                  t("agent.deckSlideCount", { count: formatNumber(deck.slideCount) }),
                  deck.firstSlideTitle || null,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </p>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

export function GetDeckResult({
  output,
}: {
  output: AgentGetDeckResult;
}) {
  const { t, formatNumber } = useI18n();
  if (output.status === "not_found") {
    return <p className="text-sm">{t("agent.deckNotFound")}</p>;
  }
  if (output.status === "unavailable") {
    return (
      <p className="text-sm">
        {t("agent.decksUnavailable", { reason: output.message ?? output.reason ?? "" })}
      </p>
    );
  }
  if (output.status === "failed") {
    return <p className="text-sm">{t("agent.deckWriteFailed", { error: output.validationError })}</p>;
  }
  const deck = output.deck;
  return (
    <div className="text-sm">
      <p>
        <Link className="break-words font-medium underline" href={deckHref(deck.id)}>
          {deck.title}
        </Link>
      </p>
      <p className="mt-0.5 text-xs text-muted-foreground">
        {[
          categoryLabel(t, deck.category),
          t("agent.deckSlideCount", { count: formatNumber(deck.slideCount) }),
        ].join(" · ")}
      </p>
      {deck.slides.length > 0 ? (
        <ul className="mt-2 space-y-1">
          {deck.slides.map((slide, index) => (
            <li key={slide.id ?? index} className="break-words text-xs">
              <span className="text-muted-foreground">{index + 1}.</span>{" "}
              <span>{slide.title || t("agent.deckUntitledSlide")}</span>
              <span className="text-muted-foreground">
                {" · "}
                {t(`decks.layouts.${slide.layout}`) === `decks.layouts.${slide.layout}`
                  ? slide.layout
                  : t(`decks.layouts.${slide.layout}`)}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

export function DeckWriteResult({
  output,
}: {
  output: AgentDeckWriteResult;
}) {
  const { t, formatNumber } = useI18n();
  if (output.validationError) {
    const conflictFields = output.conflictFields ?? [];
    const evidenceMissingFields = output.evidenceMissingFields ?? [];
    const driftConflictFields = conflictFields.filter((field) => !evidenceMissingFields.includes(field));
    const currentValues = snapshotText(output.latestSnapshot, t("agent.writeDiffEmpty"));
    if (conflictFields.length > 0 || evidenceMissingFields.length > 0) {
      return (
        <div className="text-sm">
          <p>{evidenceMissingFields.length > 0 ? t("agent.deckEvidenceMissing") : t("agent.deckUpdateConflict")}</p>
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
              {t("agent.deckCurrentValues", { values: currentValues })}
            </p>
          ) : null}
          {output.deckId ? (
            <Link className="mt-1 inline-block text-xs underline" href={deckHref(output.deckId)}>
              {t("agent.openTheDeck")}
            </Link>
          ) : null}
        </div>
      );
    }
    return (
      <p className="text-sm">
        {t("agent.deckWriteFailed", { error: output.validationError })}
      </p>
    );
  }

  const changedFields = output.changedFields ?? [];
  return (
    <div className="text-sm">
      <p>
        {output.action === "create"
          ? t("agent.deckCreated", { title: output.title ?? "" })
          : output.noChanges
            ? t("agent.deckNoChanges")
            : t("agent.deckUpdated")}
      </p>
      {output.action === "update" && changedFields.length > 0 ? (
        <p className="mt-1 text-xs text-muted-foreground">
          {t("agent.changedFields", { fields: changedFields.join(", ") })}
        </p>
      ) : null}
      {typeof output.slideCount === "number" ? (
        <p className="mt-1 text-xs text-muted-foreground">
          {t("agent.deckSlideCount", { count: formatNumber(output.slideCount) })}
        </p>
      ) : null}
      {output.deckId ? (
        <Link className="mt-1 inline-block text-xs underline" href={deckHref(output.deckId)}>
          {t("agent.openTheDeck")}
        </Link>
      ) : null}
    </div>
  );
}
