"use client";

import { useEffect, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, PanelRightClose, PanelRightOpen, X } from "lucide-react";
import { DeckCanvas } from "@/components/decks/DeckCanvas";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import type { DeckSceneCopy } from "@/lib/decks/layout";
import type { DeckSlide } from "@/lib/decks/schema";
import type { DeckTheme } from "@/lib/decks/themes";

type Translate = (key: string, params?: Record<string, string | number>) => string;

export function DeckRehearsal({
  slides,
  initialIndex,
  theme,
  copy,
  t,
  onClose,
  onUpdateNotes,
}: {
  slides: DeckSlide[];
  initialIndex: number;
  theme: DeckTheme;
  copy: DeckSceneCopy;
  t: Translate;
  onClose: () => void;
  onUpdateNotes: (slideId: string, field: "speakerNotes" | "defenseNotes", value: string) => void;
}) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [index, setIndex] = useState(Math.max(0, Math.min(initialIndex, slides.length - 1)));
  const [notesOpen, setNotesOpen] = useState(true);
  const slide = slides[index];

  useEffect(() => {
    const element = rootRef.current;
    if (!element?.requestFullscreen) return;
    const request = element.requestFullscreen();
    request?.catch(() => {
      // The fixed overlay still works when browser fullscreen is unavailable or denied.
    });
    return () => {
      if (document.fullscreenElement === element) {
        document.exitFullscreen().catch(() => {});
      }
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      } else if (event.key === "ArrowRight" || event.key === "PageDown" || event.key === " ") {
        event.preventDefault();
        setIndex((current) => Math.min(slides.length - 1, current + 1));
      } else if (event.key === "ArrowLeft" || event.key === "PageUp") {
        event.preventDefault();
        setIndex((current) => Math.max(0, current - 1));
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose, slides.length]);

  if (!slide) return null;

  return (
    <div ref={rootRef} className="fixed inset-0 z-50 flex flex-col bg-neutral-950 text-neutral-50" data-testid="deck-rehearsal">
      <header className="flex h-12 shrink-0 items-center justify-between border-b border-white/10 px-4">
        <div className="text-sm font-medium">
          {t("decks.rehearsal.progress", { current: index + 1, total: slides.length })}
        </div>
        <div className="flex items-center gap-1">
          <Button type="button" size="icon" variant="ghost" className="text-neutral-100 hover:bg-white/10" disabled={index === 0} aria-label={t("decks.rehearsal.previous")} onClick={() => setIndex((current) => Math.max(0, current - 1))}>
            <ChevronLeft className="h-4 w-4" />
          </Button>
          <Button type="button" size="icon" variant="ghost" className="text-neutral-100 hover:bg-white/10" disabled={index >= slides.length - 1} aria-label={t("decks.rehearsal.next")} onClick={() => setIndex((current) => Math.min(slides.length - 1, current + 1))}>
            <ChevronRight className="h-4 w-4" />
          </Button>
          <Button type="button" size="icon" variant="ghost" className="text-neutral-100 hover:bg-white/10" aria-label={notesOpen ? t("decks.rehearsal.hideNotes") : t("decks.rehearsal.showNotes")} onClick={() => setNotesOpen((open) => !open)}>
            {notesOpen ? <PanelRightClose className="h-4 w-4" /> : <PanelRightOpen className="h-4 w-4" />}
          </Button>
          <Button type="button" size="icon" variant="ghost" className="text-neutral-100 hover:bg-white/10" aria-label={t("decks.rehearsal.close")} onClick={onClose}>
            <X className="h-4 w-4" />
          </Button>
        </div>
      </header>
      <div className="flex min-h-0 flex-1">
        <main className="flex min-w-0 flex-1 items-center justify-center overflow-auto p-5">
          <div className="w-full max-w-[1240px]">
            <DeckCanvas
              slide={slide}
              theme={theme}
              copy={copy}
              page={index + 1}
              total={slides.length}
              editable={false}
              emptyPlaceholder=""
            />
          </div>
        </main>
        {notesOpen ? (
          <aside className="flex w-80 shrink-0 flex-col gap-3 overflow-y-auto border-l border-white/10 bg-neutral-900 p-4">
            <div>
              <div className="mb-1 text-xs font-semibold uppercase tracking-wide text-neutral-400">{t("decks.editor.speakerNotes")}</div>
              <Textarea
                value={slide.speakerNotes}
                className="min-h-36 border-white/15 bg-neutral-950 text-xs text-neutral-100"
                maxLength={4000}
                onChange={(event) => onUpdateNotes(slide.id, "speakerNotes", event.target.value)}
              />
            </div>
            <div>
              <div className="mb-1 text-xs font-semibold uppercase tracking-wide text-neutral-400">{t("decks.editor.defenseNotes")}</div>
              <Textarea
                value={slide.defenseNotes ?? ""}
                className="min-h-28 border-white/15 bg-neutral-950 text-xs text-neutral-100"
                maxLength={4000}
                onChange={(event) => onUpdateNotes(slide.id, "defenseNotes", event.target.value)}
              />
            </div>
          </aside>
        ) : null}
      </div>
    </div>
  );
}
