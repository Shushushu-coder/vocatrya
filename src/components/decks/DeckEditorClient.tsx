"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, Copy, Download, ExternalLink, FileText, Loader2, Play, Plus, Trash2 } from "lucide-react";
import {
  getDeckSnapshotAction,
  saveDeckSlidesAction,
  updateDeckDetailsAction,
} from "@/actions/decks.actions";
import { subscribeDecksChanged } from "@/lib/decks/decksChangedEvent";
import { DeckCanvas } from "@/components/decks/DeckCanvas";
import { DeckRehearsal } from "@/components/decks/DeckRehearsal";
import { DeckSlideRail } from "@/components/decks/DeckSlideRail";
import { DeckStructurePanel } from "@/components/decks/DeckStructurePanel";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { useI18n } from "@/i18n/context";
import { createDeckSceneCopy } from "@/lib/decks/layout";
import {
  DECK_CATEGORIES,
  DECK_LAYOUT_IDS,
  DECK_MAX_SLIDES,
  DECK_THEME_IDS,
  createEmptySlide,
  deckSlideTextMaxLength,
  setValueAtPath,
  type DeckCategory,
  type DeckLayoutId,
  type DeckSlide,
  type DeckThemeId,
} from "@/lib/decks/schema";
import { getDeckTheme } from "@/lib/decks/themes";
import type { DeckSourceLinkDTO } from "@/lib/decks/aiDraft";
import type { PresentationDeckDTO } from "@/lib/decks/types";
import { toastError } from "@/lib/toast";

type SaveState = "saved" | "dirty" | "saving" | "error";

function cloneSlideWithNewId(slide: DeckSlide): DeckSlide {
  const clone = JSON.parse(JSON.stringify(slide)) as DeckSlide;
  clone.id = `slide-${globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2)}`;
  return clone;
}

export function DeckEditorClient({
  initialDeck,
  sourceLink = null,
}: {
  initialDeck: PresentationDeckDTO;
  sourceLink?: DeckSourceLinkDTO | null;
}) {
  const { t } = useI18n();
  const [deckMeta, setDeckMeta] = useState(initialDeck);
  const [title, setTitle] = useState(initialDeck.title);
  const [slides, setSlides] = useState<DeckSlide[]>(initialDeck.slides);
  const [activeSlideId, setActiveSlideId] = useState(initialDeck.slides[0]?.id ?? "");
  const [newSlideLayout, setNewSlideLayout] = useState<DeckLayoutId>("star_overview");
  const [saveState, setSaveState] = useState<SaveState>("saved");
  const [rehearsalOpen, setRehearsalOpen] = useState(false);
  const [exportingFormat, setExportingFormat] = useState<"pptx" | "pdf" | null>(null);

  const slidesRef = useRef(slides);
  const saveChainRef = useRef<Promise<boolean>>(Promise.resolve(true));
  const copy = useMemo(() => createDeckSceneCopy(t), [t]);
  const theme = getDeckTheme(deckMeta.themeId);
  const activeIndex = Math.max(0, slides.findIndex((slide) => slide.id === activeSlideId));
  const activeSlide = slides[activeIndex] ?? slides[0];

  const applySlides = useCallback((nextSlides: DeckSlide[], nextActiveId?: string) => {
    slidesRef.current = nextSlides;
    setSlides(nextSlides);
    setSaveState("dirty");
    if (nextActiveId) setActiveSlideId(nextActiveId);
  }, []);

  const performSave = useCallback(async (): Promise<boolean> => {
    const payload = slidesRef.current;
    setSaveState("saving");
    let result: Awaited<ReturnType<typeof saveDeckSlidesAction>>;
    try {
      result = await saveDeckSlidesAction(deckMeta.id, payload);
    } catch (error) {
      result = {
        success: false,
        message: error instanceof Error && error.message ? error.message : String(error),
      };
    }
    if (result.success && result.data) {
      setDeckMeta((current) => ({ ...current, updatedAt: result.data!.updatedAt }));
      setSaveState(slidesRef.current === payload ? "saved" : "dirty");
      return true;
    }
    setSaveState("error");
    toastError(result.success ? undefined : result.message, t("decks.editor.saveErrorTitle"));
    return false;
  }, [deckMeta.id, t]);

  const saveSlides = useCallback((): Promise<boolean> => {
    const next = saveChainRef.current.catch(() => false).then(performSave);
    saveChainRef.current = next.catch(() => false);
    return next;
  }, [performSave]);

  const exportDeck = useCallback(
    async (format: "pptx" | "pdf") => {
      if (exportingFormat) return;
      setExportingFormat(format);
      const saved = await saveSlides();
      setExportingFormat(null);
      if (!saved) return;
      const anchor = document.createElement("a");
      anchor.href = `/api/decks/${deckMeta.id}/export?format=${format}`;
      anchor.download = "";
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
    },
    [deckMeta.id, exportingFormat, saveSlides],
  );

  useEffect(() => {
    if (saveState !== "dirty") return;
    const timer = window.setTimeout(() => {
      void saveSlides();
    }, 800);
    return () => window.clearTimeout(timer);
  }, [saveState, slides, saveSlides]);

  useEffect(() => {
    if (saveState === "saved") return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [saveState]);

  // DECK-STUDIO-S3 live-sync: an approved agent write in this window broadcasts
  // decks-changed. A clean editor auto-applies the fresh snapshot; an editor
  // with unsaved inline edits NEVER gets silently overwritten — it surfaces a
  // refresh prompt the user explicitly confirms instead.
  const [externalUpdatePending, setExternalUpdatePending] = useState(false);
  const refreshFromServer = useCallback(async () => {
    // Wait for any in-flight autosave to settle before reading, so the refresh
    // never interleaves with a write the serialized chain already accepted.
    await saveChainRef.current.catch(() => false);
    const result = await getDeckSnapshotAction(deckMeta.id);
    if (!result.success || !result.data) return;
    const fresh = result.data;
    setDeckMeta(fresh);
    setTitle(fresh.title);
    slidesRef.current = fresh.slides;
    setSlides(fresh.slides);
    setSaveState("saved");
    setExternalUpdatePending(false);
    if (!fresh.slides.some((slide) => slide.id === activeSlideId)) {
      setActiveSlideId(fresh.slides[0]?.id ?? "");
    }
  }, [deckMeta.id, activeSlideId]);

  useEffect(() => {
    return subscribeDecksChanged((detail) => {
      if (!detail.updatedDeckIds.includes(deckMeta.id)) return;
      if (saveState === "saved") {
        void refreshFromServer();
      } else {
        setExternalUpdatePending(true);
      }
    });
  }, [deckMeta.id, saveState, refreshFromServer]);

  const layoutLabel = useCallback(
    (layout: DeckLayoutId) => t(`decks.layouts.${layout}`),
    [t],
  );
  const categoryLabel = useCallback(
    (category: DeckCategory) => t(`decks.categories.${category}`),
    [t],
  );
  const themeLabel = useCallback(
    (themeId: DeckThemeId) => t(`decks.themes.${themeId}`),
    [t],
  );

  const updateDetails = useCallback(
    async (patch: { title?: string; category?: DeckCategory; themeId?: DeckThemeId }) => {
      const previous = deckMeta;
      setDeckMeta((current) => ({ ...current, ...patch }));
      const result = await updateDeckDetailsAction(deckMeta.id, patch);
      if (result.success && result.data) {
        setDeckMeta((current) => ({ ...result.data!, slides: current.slides }));
      } else {
        setDeckMeta(previous);
        if (patch.title !== undefined) setTitle(previous.title);
        toastError(result.success ? undefined : result.message, t("decks.editor.saveErrorTitle"));
      }
    },
    [deckMeta, t],
  );

  const updateActiveSlide = useCallback(
    (updater: (slide: DeckSlide) => DeckSlide) => {
      if (!activeSlide) return;
      applySlides(slidesRef.current.map((slide) => (slide.id === activeSlide.id ? updater(slide) : slide)));
    },
    [activeSlide, applySlides],
  );

  const handleEditText = useCallback(
    (path: string, value: string) => {
      const bounded = value.slice(0, deckSlideTextMaxLength(path));
      updateActiveSlide((slide) => setValueAtPath(slide, path, bounded));
    },
    [updateActiveSlide],
  );

  const handleMoveSwimlaneNode = useCallback(
    (nodeIndex: number, laneId: string, colIndex: number) => {
      updateActiveSlide((slide) => {
        if (slide.layout !== "swimlane_sop") return slide;
        return {
          ...slide,
          nodes: slide.nodes.map((node, index) => (index === nodeIndex ? { ...node, laneId, colIndex } : node)),
        };
      });
    },
    [updateActiveSlide],
  );

  const handleStructureChange = useCallback(
    (nextSlide: DeckSlide) => {
      applySlides(slidesRef.current.map((slide) => (slide.id === nextSlide.id ? nextSlide : slide)));
    },
    [applySlides],
  );

  const handleNotesChange = useCallback(
    (slideId: string, field: "speakerNotes" | "defenseNotes", value: string) => {
      applySlides(slidesRef.current.map((slide) => (slide.id === slideId ? { ...slide, [field]: value } : slide)));
    },
    [applySlides],
  );

  const convertLayout = useCallback(
    (layout: DeckLayoutId) => {
      if (!activeSlide || layout === activeSlide.layout) return;
      if (!window.confirm(t("decks.editor.confirmConvertLayout"))) return;
      const blank = createEmptySlide(layout, activeSlide.id);
      const converted = {
        ...blank,
        title: activeSlide.title,
        takeaway: activeSlide.takeaway,
        speakerNotes: activeSlide.speakerNotes,
        defenseNotes: activeSlide.defenseNotes,
      };
      handleStructureChange(converted);
    },
    [activeSlide, handleStructureChange, t],
  );

  const addSlide = useCallback(() => {
    if (slidesRef.current.length >= DECK_MAX_SLIDES) return;
    const slide = createEmptySlide(newSlideLayout);
    applySlides([...slidesRef.current, slide], slide.id);
  }, [applySlides, newSlideLayout]);

  const duplicateSlide = useCallback(() => {
    if (!activeSlide || slidesRef.current.length >= DECK_MAX_SLIDES) return;
    const clone = cloneSlideWithNewId(activeSlide);
    const next = [...slidesRef.current];
    next.splice(activeIndex + 1, 0, clone);
    applySlides(next, clone.id);
  }, [activeIndex, activeSlide, applySlides]);

  const deleteSlide = useCallback(() => {
    if (!activeSlide || slidesRef.current.length <= 1) return;
    if (!window.confirm(t("decks.editor.confirmDeleteSlide"))) return;
    const index = slidesRef.current.findIndex((slide) => slide.id === activeSlide.id);
    const next = slidesRef.current.filter((slide) => slide.id !== activeSlide.id);
    applySlides(next, next[Math.max(0, index - 1)]?.id);
  }, [activeSlide, applySlides, t]);

  const saveStateText = {
    saved: t("decks.editor.saveSaved"),
    dirty: t("decks.editor.saveDirty"),
    saving: t("decks.editor.saveSaving"),
    error: t("decks.editor.saveError"),
  }[saveState];

  if (!activeSlide) return null;

  return (
    <div className="flex h-[calc(100vh-4rem)] min-h-[560px] flex-col gap-3" data-testid="deck-editor">
      <header className="flex shrink-0 flex-wrap items-center gap-2">
        <Button asChild variant="ghost" size="sm" className="px-2">
          <Link href="/dashboard/extensions/decks">
            <ArrowLeft className="h-4 w-4" />
            {t("common.back")}
          </Link>
        </Button>
        <Input
          value={title}
          aria-label={t("decks.form.title")}
          className="h-9 min-w-56 max-w-md flex-1 text-base font-semibold"
          maxLength={120}
          onChange={(event) => setTitle(event.target.value)}
          onBlur={() => {
            const nextTitle = title.trim();
            if (nextTitle && nextTitle !== deckMeta.title) void updateDetails({ title: nextTitle });
            else setTitle(deckMeta.title);
          }}
        />
        <Select value={deckMeta.category} onValueChange={(category) => void updateDetails({ category: category as DeckCategory })}>
          <SelectTrigger className="h-9 w-28" aria-label={t("decks.form.category")}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {DECK_CATEGORIES.map((category) => (
              <SelectItem key={category} value={category}>{categoryLabel(category)}</SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select value={deckMeta.themeId} onValueChange={(themeId) => void updateDetails({ themeId: themeId as DeckThemeId })}>
          <SelectTrigger className="h-9 w-36" aria-label={t("decks.form.theme")}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {DECK_THEME_IDS.map((themeId) => (
              <SelectItem key={themeId} value={themeId}>{themeLabel(themeId)}</SelectItem>
            ))}
          </SelectContent>
        </Select>
        {sourceLink ? (
          <Button
            asChild
            variant="outline"
            size="sm"
            className="h-9 max-w-64"
            title={sourceLink.detail ? `${sourceLink.title} · ${sourceLink.detail}` : sourceLink.title}
          >
            <Link href={sourceLink.href} data-testid="deck-source-link">
              <ExternalLink className="h-3.5 w-3.5" />
              <span className="truncate">{t("decks.editor.sourceBadge", { title: sourceLink.title })}</span>
            </Link>
          </Button>
        ) : null}
        <span className="min-w-16 text-xs text-muted-foreground" aria-live="polite">{saveStateText}</span>
        {externalUpdatePending ? (
          <span className="flex items-center gap-1 rounded-sm border border-amber-500/40 bg-amber-500/10 px-2 py-0.5 text-xs" data-testid="deck-external-update-banner">
            <span>{t("decks.editor.externalUpdateNotice")}</span>
            <button
              type="button"
              className="underline"
              data-testid="deck-external-update-refresh"
              onClick={() => void refreshFromServer()}
            >
              {t("decks.editor.externalUpdateRefresh")}
            </button>
          </span>
        ) : null}
        <div className="ml-auto flex items-center gap-1">
          <Button type="button" variant="outline" size="sm" disabled={exportingFormat !== null} onClick={() => void exportDeck("pptx")}>
            {exportingFormat === "pptx" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}
            {t("decks.editor.exportPptx")}
          </Button>
          <Button type="button" variant="outline" size="sm" disabled={exportingFormat !== null} onClick={() => void exportDeck("pdf")}>
            {exportingFormat === "pdf" ? <Loader2 className="h-4 w-4 animate-spin" /> : <FileText className="h-4 w-4" />}
            {t("decks.editor.exportPdf")}
          </Button>
          <Button type="button" size="sm" onClick={() => setRehearsalOpen(true)}>
            <Play className="h-4 w-4" />
            {t("decks.editor.rehearsal")}
          </Button>
        </div>
      </header>

      <div className="grid min-h-0 flex-1 grid-cols-[176px_minmax(0,1fr)_320px] gap-3">
        <aside className="flex min-h-0 flex-col rounded-lg border bg-muted/20 p-2">
          <div className="mb-2 px-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            {t("decks.editor.slides")}
          </div>
          <ScrollArea className="min-h-0 flex-1 pr-1">
            <DeckSlideRail
              slides={slides}
              activeSlideId={activeSlide.id}
              layoutLabel={layoutLabel}
              reorderLabel={t("decks.editor.reorderSlide")}
              onSelect={setActiveSlideId}
              onReorder={(nextSlides) => applySlides(nextSlides)}
            />
          </ScrollArea>
          <div className="mt-2 space-y-1 border-t pt-2">
            <Select value={newSlideLayout} onValueChange={(layout) => setNewSlideLayout(layout as DeckLayoutId)}>
              <SelectTrigger className="h-8 text-xs" aria-label={t("decks.editor.newSlideLayout")}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {DECK_LAYOUT_IDS.map((layout) => (
                  <SelectItem key={layout} value={layout}>{layoutLabel(layout)}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-8 w-full text-xs"
              disabled={slides.length >= DECK_MAX_SLIDES}
              onClick={addSlide}
            >
              <Plus className="h-3.5 w-3.5" />
              {t("decks.editor.addSlide")}
            </Button>
          </div>
        </aside>

        <main className="flex min-h-0 min-w-0 flex-col overflow-y-auto rounded-lg border bg-muted/20 p-3">
          <div className="mb-2 flex flex-wrap items-center gap-2">
            <Label className="text-xs">{t("decks.editor.layout")}</Label>
            <Select value={activeSlide.layout} onValueChange={(layout) => convertLayout(layout as DeckLayoutId)}>
              <SelectTrigger className="h-8 w-44 text-xs" aria-label={t("decks.editor.layout")}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {DECK_LAYOUT_IDS.map((layout) => (
                  <SelectItem key={layout} value={layout}>{layoutLabel(layout)}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            <div className="ml-auto flex items-center gap-1">
              <Button type="button" size="sm" variant="outline" className="h-8 text-xs" disabled={slides.length >= DECK_MAX_SLIDES} onClick={duplicateSlide}>
                <Copy className="h-3.5 w-3.5" />
                {t("decks.editor.duplicateSlide")}
              </Button>
              <Button type="button" size="sm" variant="outline" className="h-8 text-xs" disabled={slides.length <= 1} onClick={deleteSlide}>
                <Trash2 className="h-3.5 w-3.5" />
                {t("decks.editor.deleteSlide")}
              </Button>
            </div>
          </div>
          <DeckCanvas
            slide={activeSlide}
            theme={theme}
            copy={copy}
            page={activeIndex + 1}
            total={slides.length}
            emptyPlaceholder={t("decks.editor.emptyField")}
            dragNodeLabel={t("decks.editor.dragNode")}
            onEditText={handleEditText}
            onMoveSwimlaneNode={handleMoveSwimlaneNode}
          />
          <p className="mt-2 text-xs text-muted-foreground">{t("decks.editor.canvasHint")}</p>
        </main>

        <aside className="min-h-0 rounded-lg border bg-card">
          <Tabs defaultValue="structure" className="flex h-full min-h-0 flex-col">
            <TabsList className="mx-2 mt-2 grid w-auto grid-cols-2">
              <TabsTrigger value="structure">{t("decks.editor.structure")}</TabsTrigger>
              <TabsTrigger value="notes">{t("decks.editor.notes")}</TabsTrigger>
            </TabsList>
            <TabsContent value="structure" className="min-h-0 flex-1 overflow-y-auto p-3">
              <DeckStructurePanel slide={activeSlide} t={t} onChange={handleStructureChange} />
            </TabsContent>
            <TabsContent value="notes" className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
              <div className="space-y-1.5">
                <Label htmlFor="deck-speaker-notes">{t("decks.editor.speakerNotes")}</Label>
                <Textarea
                  id="deck-speaker-notes"
                  value={activeSlide.speakerNotes}
                  className="min-h-44 text-sm"
                  maxLength={4000}
                  onChange={(event) => handleNotesChange(activeSlide.id, "speakerNotes", event.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="deck-defense-notes">{t("decks.editor.defenseNotes")}</Label>
                <Textarea
                  id="deck-defense-notes"
                  value={activeSlide.defenseNotes ?? ""}
                  className="min-h-32 text-sm"
                  maxLength={4000}
                  onChange={(event) => handleNotesChange(activeSlide.id, "defenseNotes", event.target.value)}
                />
              </div>
            </TabsContent>
          </Tabs>
        </aside>
      </div>

      {rehearsalOpen ? (
        <DeckRehearsal
          slides={slides}
          initialIndex={activeIndex}
          theme={theme}
          copy={copy}
          t={t}
          onClose={() => setRehearsalOpen(false)}
          onUpdateNotes={handleNotesChange}
        />
      ) : null}
    </div>
  );
}
