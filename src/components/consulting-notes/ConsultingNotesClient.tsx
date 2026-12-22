"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  Archive,
  ArchiveRestore,
  Calendar,
  ChevronDown,
  ChevronUp,
  FileText,
  Hash,
  Loader2,
  NotebookPen,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Search,
  Sparkles,
  UserRound,
  X,
} from "lucide-react";
import {
  createConsultingNoteAction,
  setConsultingNoteArchivedAction,
  setConsultingNotePinnedAction,
  updateConsultingNoteAction,
} from "@/actions/consultingNotes.actions";
import { AgentMarkdown } from "@/components/agent/AgentMarkdown";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { useI18n } from "@/i18n";
import { formatDateOnly } from "@/lib/datetime";
import type {
  CareerConsultingAdvisorSuggestion,
  CareerConsultingNoteDTO,
  UpsertCareerConsultingNoteInput,
} from "@/lib/consultingNotes/types";
import { toastError, toastSuccess } from "@/lib/toast";
import { cn } from "@/lib/utils";

type ArchiveFilter = "active" | "archived";
type PanelState =
  | { mode: "view"; noteId: string }
  | { mode: "edit"; noteId: string }
  | { mode: "create" };

interface NoteDraft {
  title: string;
  consultedOn: string;
  advisorName: string;
  advisorBackground: string;
  tags: string[];
  tagInput: string;
  highlights: string[];
  content: string;
  contentTab: "edit" | "preview";
}

const EMPTY_DRAFT: NoteDraft = {
  title: "",
  consultedOn: "",
  advisorName: "",
  advisorBackground: "",
  tags: [],
  tagInput: "",
  highlights: [],
  content: "",
  contentTab: "edit",
};

const CARD_HIGHLIGHT_COUNT = 3;
const ADVISOR_LIST_ID = "consulting-advisor-suggestions";

function draftFromNote(note: CareerConsultingNoteDTO): NoteDraft {
  return {
    title: note.title,
    consultedOn: note.consultedOn ?? "",
    advisorName: note.advisorName,
    advisorBackground: note.advisorBackground,
    tags: [...note.tags],
    tagInput: "",
    highlights: [...note.highlights],
    content: note.content,
    contentTab: "edit",
  };
}

function noteDisplayTitle(
  note: CareerConsultingNoteDTO,
  untitled: string,
): string {
  if (note.title.trim()) return note.title;
  if (note.advisorName.trim()) return note.advisorName;
  const firstLine = note.content.split("\n").find((line) => line.trim());
  return firstLine?.trim().slice(0, 60) || untitled;
}

function formatAdvisorLine(note: CareerConsultingNoteDTO): string {
  return [note.advisorName, note.advisorBackground]
    .map((part) => part.trim())
    .filter(Boolean)
    .join(" · ");
}

function formatCharCount(content: string, locale: string): string {
  const len = content.trim().length;
  const isZh = locale.toLowerCase().startsWith("zh");
  if (len >= 1000) {
    const k = (len / 1000).toFixed(1).replace(/\.0$/, "");
    return isZh ? `${k}k 字` : `${k}k chars`;
  }
  return isZh ? `${len} 字` : `${len} chars`;
}

function noteMatches(note: CareerConsultingNoteDTO, query: string): boolean {
  if (!query) return true;
  const haystack = [
    note.title,
    note.advisorName,
    note.advisorBackground,
    note.tags.join(" "),
    note.highlights.join("\n"),
    note.content,
  ]
    .join("\n")
    .toLowerCase();
  return query
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((term) => haystack.includes(term));
}

// Mirrors the service ordering: pinned first, then consultedOn desc (nulls
// last), then updatedAt desc, then id for a stable tiebreak.
function sortNotes(notes: CareerConsultingNoteDTO[]): CareerConsultingNoteDTO[] {
  return [...notes].sort((a, b) => {
    const pinDelta =
      Number(b.pinnedAt != null) - Number(a.pinnedAt != null) ||
      Date.parse(b.pinnedAt ?? "") - Date.parse(a.pinnedAt ?? "");
    if (pinDelta !== 0) return pinDelta;
    const aDate = a.consultedOn ?? "";
    const bDate = b.consultedOn ?? "";
    if (aDate !== bDate) return aDate < bDate ? 1 : -1;
    const updatedDelta = Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
    if (updatedDelta !== 0) return updatedDelta;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

function AutoResizeHighlightInput({
  value,
  placeholder,
  ariaLabel,
  inputRef,
  onChange,
  onKeyDown,
}: {
  value: string;
  placeholder: string;
  ariaLabel: string;
  inputRef: (el: HTMLTextAreaElement | null) => void;
  onChange: (value: string) => void;
  onKeyDown: (event: React.KeyboardEvent<HTMLTextAreaElement>) => void;
}) {
  const localRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    const el = localRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [value]);

  return (
    <textarea
      ref={(el) => {
        localRef.current = el;
        inputRef(el);
      }}
      rows={1}
      value={value}
      maxLength={500}
      placeholder={placeholder}
      aria-label={ariaLabel}
      onChange={(event) => onChange(event.target.value)}
      onKeyDown={onKeyDown}
      className="flex min-h-9 w-full resize-none overflow-hidden rounded-md border border-input bg-background px-3 py-2 text-sm leading-snug shadow-xs placeholder:text-muted-foreground focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-ring"
    />
  );
}

export function ConsultingNotesClient({
  initialNotes,
  advisorSuggestions,
}: {
  initialNotes: CareerConsultingNoteDTO[];
  advisorSuggestions: CareerConsultingAdvisorSuggestion[];
}) {
  const { t, locale } = useI18n();
  const [notes, setNotes] = useState(initialNotes);
  const [search, setSearch] = useState("");
  const [selectedTag, setSelectedTag] = useState<string | null>(null);
  const [archiveFilter, setArchiveFilter] = useState<ArchiveFilter>("active");
  const [panel, setPanel] = useState<PanelState | null>(null);
  const [draft, setDraft] = useState<NoteDraft>(EMPTY_DRAFT);
  const [saving, setSaving] = useState(false);
  const [pendingId, setPendingId] = useState<string | null>(null);

  const highlightRefs = useRef<Array<HTMLTextAreaElement | null>>([]);
  const pendingFocusHighlight = useRef<number | null>(null);

  useEffect(() => {
    if (pendingFocusHighlight.current === null) return;
    const idx = pendingFocusHighlight.current;
    pendingFocusHighlight.current = null;
    const target = highlightRefs.current[idx];
    if (target) {
      target.focus();
      const len = target.value.length;
      target.setSelectionRange(len, len);
    }
  }, [draft.highlights.length]);

  const activeCount = useMemo(
    () => notes.filter((note) => !note.archivedAt).length,
    [notes],
  );
  const archivedCount = notes.length - activeCount;

  const bucketNotes = useMemo(
    () =>
      notes.filter((note) =>
        archiveFilter === "archived" ? Boolean(note.archivedAt) : !note.archivedAt,
      ),
    [archiveFilter, notes],
  );

  const availableTags = useMemo(() => {
    const counts = new Map<string, number>();
    for (const note of bucketNotes) {
      for (const tag of note.tags) {
        counts.set(tag, (counts.get(tag) ?? 0) + 1);
      }
    }
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([tag, count]) => ({ tag, count }));
  }, [bucketNotes]);

  const effectiveSelectedTag =
    selectedTag && availableTags.some((entry) => entry.tag === selectedTag)
      ? selectedTag
      : null;

  const filteredNotes = useMemo(() => {
    const query = search.trim();
    return bucketNotes.filter((note) => {
      if (effectiveSelectedTag && !note.tags.includes(effectiveSelectedTag)) {
        return false;
      }
      return noteMatches(note, query);
    });
  }, [bucketNotes, effectiveSelectedTag, search]);

  const hasActiveFilters = Boolean(search.trim() || effectiveSelectedTag);

  const suggestionByName = useMemo(() => {
    const map = new Map<string, CareerConsultingAdvisorSuggestion>();
    for (const suggestion of advisorSuggestions) map.set(suggestion.name, suggestion);
    return map;
  }, [advisorSuggestions]);

  const activeNote = useMemo(() => {
    if (!panel || panel.mode === "create") return null;
    return notes.find((note) => note.id === panel.noteId) ?? null;
  }, [notes, panel]);

  const openViewer = (note: CareerConsultingNoteDTO) => {
    setPanel({ mode: "view", noteId: note.id });
  };

  const openCreator = () => {
    setDraft(EMPTY_DRAFT);
    setPanel({ mode: "create" });
  };

  const enterEditMode = (note: CareerConsultingNoteDTO) => {
    setDraft(draftFromNote(note));
    setPanel({ mode: "edit", noteId: note.id });
  };

  const closePanel = () => {
    if (saving) return;
    setPanel(null);
  };

  const cancelEdit = () => {
    if (saving) return;
    if (panel?.mode === "edit") {
      setPanel({ mode: "view", noteId: panel.noteId });
      return;
    }
    setPanel(null);
  };

  const applyAdvisorSuggestion = (name: string) => {
    const suggestion = suggestionByName.get(name.trim());
    if (suggestion && !draft.advisorBackground.trim()) {
      setDraft((current) => ({
        ...current,
        advisorBackground: suggestion.background,
      }));
    }
  };

  const commitTagInput = () => {
    const tag = draft.tagInput.trim();
    if (!tag) {
      setDraft((current) => ({ ...current, tagInput: "" }));
      return;
    }
    setDraft((current) => {
      const tags = current.tags.includes(tag)
        ? current.tags
        : [...current.tags, tag].slice(0, 8);
      return { ...current, tags, tagInput: "" };
    });
  };

  const removeTag = (tag: string) => {
    setDraft((current) => ({
      ...current,
      tags: current.tags.filter((item) => item !== tag),
    }));
  };

  const setHighlightAt = (index: number, value: string) => {
    setDraft((current) => ({
      ...current,
      highlights: current.highlights.map((item, i) => (i === index ? value : item)),
    }));
  };

  const moveHighlight = (index: number, direction: -1 | 1) => {
    setDraft((current) => {
      const target = index + direction;
      if (target < 0 || target >= current.highlights.length) return current;
      const highlights = [...current.highlights];
      const [moved] = highlights.splice(index, 1);
      highlights.splice(target, 0, moved);
      return { ...current, highlights };
    });
  };

  const removeHighlight = (index: number, focusPrevious = false) => {
    if (focusPrevious && index > 0) {
      pendingFocusHighlight.current = index - 1;
    }
    setDraft((current) => ({
      ...current,
      highlights: current.highlights.filter((_, i) => i !== index),
    }));
  };

  const addHighlight = (insertAfterIndex?: number) => {
    setDraft((current) => {
      if (current.highlights.length >= 20) return current;
      const next = [...current.highlights];
      const insertAt =
        insertAfterIndex === undefined ? next.length : insertAfterIndex + 1;
      next.splice(insertAt, 0, "");
      pendingFocusHighlight.current = insertAt;
      return { ...current, highlights: next };
    });
  };

  const draftPayload = (): UpsertCareerConsultingNoteInput => ({
    title: draft.title,
    consultedOn: draft.consultedOn || null,
    advisorName: draft.advisorName,
    advisorBackground: draft.advisorBackground,
    tags: draft.tags,
    highlights: draft.highlights,
    content: draft.content,
  });

  const upsertNote = async () => {
    if (saving || !panel || panel.mode === "view") return;
    setSaving(true);
    const payload = draftPayload();
    const result =
      panel.mode === "create"
        ? await createConsultingNoteAction(payload)
        : await updateConsultingNoteAction(panel.noteId, payload);
    setSaving(false);
    if (!result.success || !result.data) {
      toastError(result.success ? undefined : result.message);
      return;
    }
    const saved = result.data;
    setNotes((current) =>
      sortNotes(
        current.some((note) => note.id === saved.id)
          ? current.map((note) => (note.id === saved.id ? saved : note))
          : [saved, ...current],
      ),
    );
    setPanel(null);
    toastSuccess(t("consultingNotes.saved"));
  };

  const togglePinned = async (note: CareerConsultingNoteDTO) => {
    if (pendingId) return;
    setPendingId(note.id);
    const result = await setConsultingNotePinnedAction(note.id, !note.pinnedAt);
    setPendingId(null);
    if (!result.success || !result.data) {
      toastError(result.success ? undefined : result.message);
      return;
    }
    setNotes((current) =>
      sortNotes(
        current.map((entry) => (entry.id === note.id ? result.data! : entry)),
      ),
    );
  };

  const toggleArchived = async (note: CareerConsultingNoteDTO) => {
    if (pendingId) return;
    setPendingId(note.id);
    const archived = !note.archivedAt;
    const result = await setConsultingNoteArchivedAction(note.id, archived);
    setPendingId(null);
    if (!result.success || !result.data) {
      toastError(result.success ? undefined : result.message);
      return;
    }
    setNotes((current) =>
      sortNotes(
        current.map((entry) => (entry.id === note.id ? result.data! : entry)),
      ),
    );
    toastSuccess(t(archived ? "consultingNotes.archived" : "consultingNotes.restored"));
  };

  const toggleTagFilter = (tag: string) => {
    setSelectedTag((current) => (current === tag ? null : tag));
  };

  return (
    <div className="space-y-4" data-testid="consulting-notes">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">
            {t("consultingNotes.title")}
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            {t("consultingNotes.description")}
          </p>
        </div>
        <Button type="button" onClick={openCreator}>
          <Plus className="h-4 w-4" />
          {t("consultingNotes.newNote")}
        </Button>
      </div>

      <div className="space-y-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-56 flex-1">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={search}
              className="pl-8"
              placeholder={t("consultingNotes.searchPlaceholder")}
              aria-label={t("common.search")}
              onChange={(event) => setSearch(event.target.value)}
            />
          </div>
          <Tabs
            value={archiveFilter}
            onValueChange={(value) => {
              setArchiveFilter(value as ArchiveFilter);
              setSelectedTag(null);
            }}
          >
            <TabsList>
              <TabsTrigger value="active" data-testid="consulting-notes-tab-active">
                {t("consultingNotes.active")} ({activeCount})
              </TabsTrigger>
              <TabsTrigger value="archived" data-testid="consulting-notes-tab-archived">
                {t("consultingNotes.archivedFilter")} ({archivedCount})
              </TabsTrigger>
            </TabsList>
          </Tabs>
        </div>

        {availableTags.length > 0 ? (
          <div
            className="flex flex-wrap items-center gap-1.5"
            data-testid="consulting-notes-tag-bar"
          >
            <button
              type="button"
              onClick={() => setSelectedTag(null)}
              className={cn(
                "inline-flex items-center rounded-full px-2.5 py-1 text-xs font-medium transition-colors",
                effectiveSelectedTag === null
                  ? "bg-primary text-primary-foreground"
                  : "bg-muted/70 text-muted-foreground hover:bg-muted hover:text-foreground",
              )}
            >
              {t("consultingNotes.allTags")}
            </button>
            {availableTags.map(({ tag, count }) => {
              const active = effectiveSelectedTag === tag;
              return (
                <button
                  key={tag}
                  type="button"
                  onClick={() => toggleTagFilter(tag)}
                  className={cn(
                    "inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-xs transition-colors",
                    active
                      ? "bg-primary text-primary-foreground font-medium"
                      : "bg-muted/70 text-muted-foreground hover:bg-muted hover:text-foreground",
                  )}
                >
                  <span>#{tag}</span>
                  <span className={cn("text-[11px]", active ? "opacity-80" : "opacity-60")}>
                    {count}
                  </span>
                </button>
              );
            })}
          </div>
        ) : null}
      </div>

      {filteredNotes.length === 0 ? (
        <Card className="border-dashed">
          <CardContent className="flex flex-col items-center gap-3 py-12 text-center">
            <NotebookPen className="h-10 w-10 text-muted-foreground" />
            <div>
              <div className="font-medium">
                {hasActiveFilters
                  ? t("consultingNotes.noMatches")
                  : t("consultingNotes.empty")}
              </div>
              <div className="mt-1 text-sm text-muted-foreground">
                {hasActiveFilters
                  ? t("consultingNotes.noMatchesHint")
                  : t("consultingNotes.emptyHint")}
              </div>
            </div>
            {hasActiveFilters ? (
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  setSearch("");
                  setSelectedTag(null);
                }}
              >
                {t("consultingNotes.clearFilters")}
              </Button>
            ) : (
              <Button type="button" variant="outline" onClick={openCreator}>
                <Plus className="h-4 w-4" />
                {t("consultingNotes.createFirst")}
              </Button>
            )}
          </CardContent>
        </Card>
      ) : (
        <div className="grid gap-3.5 @md/main:grid-cols-2 @3xl/main:grid-cols-3">
          {filteredNotes.map((note) => {
            const busy = pendingId === note.id;
            const visibleHighlights = note.highlights.slice(0, CARD_HIGHLIGHT_COUNT);
            const hiddenHighlightCount = note.highlights.length - visibleHighlights.length;
            const advisorLine = formatAdvisorLine(note);
            const hasContent = Boolean(note.content.trim());
            const showFallbackPreview = visibleHighlights.length === 0 && hasContent;

            return (
              <Card
                key={note.id}
                data-testid={`consulting-note-card-${note.id}`}
                className={cn(
                  "group flex min-w-0 cursor-pointer flex-col transition-all duration-150 hover:border-primary/40 hover:shadow-sm",
                  note.pinnedAt && "border-primary/25",
                )}
                onClick={() => openViewer(note)}
              >
                <CardContent className="flex flex-1 flex-col gap-3 px-4 py-4">
                  {/* Title + top-right icon actions */}
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1 space-y-1">
                      <h2 className="line-clamp-2 text-[15px] font-semibold leading-snug tracking-tight text-foreground">
                        {noteDisplayTitle(note, t("consultingNotes.untitled"))}
                      </h2>
                      {advisorLine || note.consultedOn ? (
                        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-muted-foreground">
                          {advisorLine ? (
                            <span className="inline-flex min-w-0 items-center gap-1">
                              <UserRound className="h-3.5 w-3.5 shrink-0 text-muted-foreground/75" />
                              <span className="truncate">{advisorLine}</span>
                            </span>
                          ) : null}
                          {note.consultedOn ? (
                            <span className="inline-flex shrink-0 items-center gap-1">
                              <Calendar className="h-3.5 w-3.5 text-muted-foreground/75" />
                              <span>{formatDateOnly(note.consultedOn, locale)}</span>
                            </span>
                          ) : null}
                        </div>
                      ) : null}
                    </div>

                    <div
                      className="flex shrink-0 items-center gap-0.5 -mr-1 -mt-1"
                      onClick={(event) => event.stopPropagation()}
                    >
                      {busy ? (
                        <Loader2 className="mr-1 h-4 w-4 animate-spin text-muted-foreground" />
                      ) : null}
                      <Button
                        type="button"
                        size="icon"
                        variant="ghost"
                        disabled={busy}
                        aria-label={
                          note.pinnedAt
                            ? t("consultingNotes.unpin")
                            : t("consultingNotes.pin")
                        }
                        title={
                          note.pinnedAt
                            ? t("consultingNotes.unpin")
                            : t("consultingNotes.pin")
                        }
                        className={cn(
                          "h-7 w-7",
                          note.pinnedAt
                            ? "bg-primary/10 text-primary hover:bg-primary/15 hover:text-primary"
                            : "text-muted-foreground/60 opacity-80 hover:text-foreground group-hover:opacity-100",
                        )}
                        onClick={() => void togglePinned(note)}
                      >
                        {note.pinnedAt ? (
                          <PinOff className="h-3.5 w-3.5" />
                        ) : (
                          <Pin className="h-3.5 w-3.5" />
                        )}
                      </Button>
                      <Button
                        type="button"
                        size="icon"
                        variant="ghost"
                        disabled={busy}
                        aria-label={
                          note.archivedAt
                            ? t("consultingNotes.restore")
                            : t("consultingNotes.archive")
                        }
                        title={
                          note.archivedAt
                            ? t("consultingNotes.restore")
                            : t("consultingNotes.archive")
                        }
                        className="h-7 w-7 text-muted-foreground/60 opacity-80 hover:text-foreground group-hover:opacity-100"
                        onClick={() => void toggleArchived(note)}
                      >
                        {note.archivedAt ? (
                          <ArchiveRestore className="h-3.5 w-3.5" />
                        ) : (
                          <Archive className="h-3.5 w-3.5" />
                        )}
                      </Button>
                    </div>
                  </div>

                  {/* Structured highlights list */}
                  {visibleHighlights.length > 0 ? (
                    <div className="space-y-2 pt-0.5">
                      <ol className="space-y-2">
                        {visibleHighlights.map((highlight, index) => (
                          <li
                            key={index}
                            className="flex items-start gap-2.5 text-[13.5px] leading-relaxed text-foreground/90"
                          >
                            <span className="mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-primary/10 text-[11px] font-semibold tabular-nums text-primary">
                              {String(index + 1).padStart(2, "0")}
                            </span>
                            <span className="line-clamp-2 min-w-0 flex-1">
                              {highlight}
                            </span>
                          </li>
                        ))}
                      </ol>
                      {hiddenHighlightCount > 0 ? (
                        <div className="pl-7 text-xs text-muted-foreground">
                          {t("consultingNotes.moreHighlights", {
                            count: hiddenHighlightCount,
                          })}
                        </div>
                      ) : null}
                    </div>
                  ) : null}

                  {/* Fallback 2-line body preview ONLY when there are no highlights */}
                  {showFallbackPreview ? (
                    <p className="line-clamp-2 whitespace-pre-line text-sm leading-relaxed text-muted-foreground">
                      {note.content}
                    </p>
                  ) : null}

                  {/* Compact footer: clickable tags + full-notes indicator */}
                  {note.tags.length > 0 || hasContent ? (
                    <div
                      className="mt-auto flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-2.5"
                      onClick={(event) => event.stopPropagation()}
                    >
                      <div className="flex min-w-0 flex-wrap items-center gap-1">
                        {note.tags.slice(0, 3).map((tag) => {
                          const isSelected = effectiveSelectedTag === tag;
                          return (
                            <button
                              key={tag}
                              type="button"
                              onClick={() => toggleTagFilter(tag)}
                              className={cn(
                                "inline-flex items-center rounded-md px-1.5 py-0.5 text-xs transition-colors",
                                isSelected
                                  ? "bg-primary/15 font-medium text-primary"
                                  : "bg-muted/60 text-muted-foreground hover:bg-muted hover:text-foreground",
                              )}
                            >
                              #{tag}
                            </button>
                          );
                        })}
                        {note.tags.length > 3 ? (
                          <span className="px-1 text-xs text-muted-foreground">
                            +{note.tags.length - 3}
                          </span>
                        ) : null}
                      </div>

                      {hasContent ? (
                        <span className="inline-flex shrink-0 items-center gap-1 text-xs text-muted-foreground/80">
                          <FileText className="h-3 w-3" />
                          <span>
                            {t("consultingNotes.fullNotesChars", {
                              count: formatCharCount(note.content, locale),
                            })}
                          </span>
                        </span>
                      ) : null}
                    </div>
                  ) : null}
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}

      {/* Right-side Sheet: Read-only Viewer OR Create/Edit Form */}
      <Sheet open={panel !== null} onOpenChange={(open) => !open && closePanel()}>
        <SheetContent
          side="right"
          className="flex w-full flex-col gap-0 p-0 sm:max-w-2xl"
          data-testid={
            panel?.mode === "view"
              ? "consulting-note-viewer"
              : "consulting-note-dialog"
          }
          onKeyDown={(event) => {
            if (
              panel &&
              panel.mode !== "view" &&
              (event.ctrlKey || event.metaKey) &&
              event.key === "Enter"
            ) {
              event.preventDefault();
              void upsertNote();
            }
          }}
        >
          {panel?.mode === "view" && activeNote ? (
            <>
              <SheetHeader className="space-y-3 border-b px-6 py-5 pr-12 text-left">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      data-testid="consulting-note-edit-trigger"
                      onClick={() => enterEditMode(activeNote)}
                    >
                      <Pencil className="h-3.5 w-3.5" />
                      {t("consultingNotes.edit")}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={pendingId === activeNote.id}
                      onClick={() => void togglePinned(activeNote)}
                    >
                      {activeNote.pinnedAt ? (
                        <PinOff className="h-3.5 w-3.5" />
                      ) : (
                        <Pin className="h-3.5 w-3.5" />
                      )}
                      {activeNote.pinnedAt
                        ? t("consultingNotes.unpin")
                        : t("consultingNotes.pin")}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={pendingId === activeNote.id}
                      onClick={() => void toggleArchived(activeNote)}
                    >
                      {activeNote.archivedAt ? (
                        <ArchiveRestore className="h-3.5 w-3.5" />
                      ) : (
                        <Archive className="h-3.5 w-3.5" />
                      )}
                      {activeNote.archivedAt
                        ? t("consultingNotes.restore")
                        : t("consultingNotes.archive")}
                    </Button>
                  </div>
                </div>

                <div className="space-y-2">
                  <SheetTitle className="text-xl font-semibold leading-snug">
                    {noteDisplayTitle(activeNote, t("consultingNotes.untitled"))}
                  </SheetTitle>
                  <SheetDescription className="sr-only">
                    {t("consultingNotes.description")}
                  </SheetDescription>

                  {formatAdvisorLine(activeNote) || activeNote.consultedOn ? (
                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-sm text-muted-foreground">
                      {formatAdvisorLine(activeNote) ? (
                        <span className="inline-flex items-center gap-1.5">
                          <UserRound className="h-4 w-4 shrink-0" />
                          <span>{formatAdvisorLine(activeNote)}</span>
                        </span>
                      ) : null}
                      {activeNote.consultedOn ? (
                        <span className="inline-flex items-center gap-1.5">
                          <Calendar className="h-4 w-4 shrink-0" />
                          <span>{formatDateOnly(activeNote.consultedOn, locale)}</span>
                        </span>
                      ) : null}
                    </div>
                  ) : null}

                  {activeNote.tags.length > 0 ? (
                    <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                      {activeNote.tags.map((tag) => (
                        <button
                          key={tag}
                          type="button"
                          onClick={() => {
                            setSelectedTag(tag);
                            setPanel(null);
                          }}
                          className="inline-flex items-center gap-0.5 rounded-md bg-muted/70 px-2 py-0.5 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                        >
                          <Hash className="h-3 w-3 opacity-70" />
                          <span>{tag}</span>
                        </button>
                      ))}
                    </div>
                  ) : null}
                </div>
              </SheetHeader>

              <div className="flex-1 space-y-6 overflow-y-auto px-6 py-5">
                {activeNote.highlights.length > 0 ? (
                  <section className="space-y-3">
                    <div className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                      <Sparkles className="h-3.5 w-3.5 text-primary" />
                      <span>{t("consultingNotes.form.highlights")}</span>
                    </div>
                    <ol className="space-y-2.5 rounded-lg border border-primary/15 bg-primary/[0.03] p-4">
                      {activeNote.highlights.map((highlight, index) => (
                        <li
                          key={index}
                          className="flex items-start gap-3 text-sm leading-relaxed text-foreground"
                        >
                          <span className="mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-primary/12 text-[11px] font-semibold tabular-nums text-primary">
                            {String(index + 1).padStart(2, "0")}
                          </span>
                          <span className="min-w-0 flex-1 whitespace-pre-wrap">
                            {highlight}
                          </span>
                        </li>
                      ))}
                    </ol>
                  </section>
                ) : null}

                <section className="space-y-2.5">
                  <div className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                    <FileText className="h-3.5 w-3.5" />
                    <span>{t("consultingNotes.form.content")}</span>
                  </div>
                  {activeNote.content.trim() ? (
                    <div className="prose-sm max-w-none text-foreground">
                      <AgentMarkdown text={activeNote.content} />
                    </div>
                  ) : (
                    <p className="text-sm text-muted-foreground">
                      {t("consultingNotes.noContent")}
                    </p>
                  )}
                </section>
              </div>
            </>
          ) : panel ? (
            <>
              <SheetHeader className="border-b px-6 py-4 pr-12 text-left">
                <SheetTitle>
                  {panel.mode === "create"
                    ? t("consultingNotes.newNote")
                    : t("consultingNotes.editNote")}
                </SheetTitle>
                <SheetDescription>{t("consultingNotes.formHint")}</SheetDescription>
              </SheetHeader>

              <div className="flex-1 space-y-5 overflow-y-auto px-6 py-4">
                {/* Compact metadata block */}
                <div className="space-y-3 rounded-lg border bg-muted/20 p-3.5">
                  <div className="grid gap-2.5 sm:grid-cols-[1fr_auto]">
                    <div className="grid gap-1">
                      <Label htmlFor="consulting-note-title" className="text-xs text-muted-foreground">
                        {t("consultingNotes.form.title")}
                      </Label>
                      <Input
                        id="consulting-note-title"
                        value={draft.title}
                        maxLength={120}
                        className="h-9 bg-background"
                        placeholder={t("consultingNotes.form.titlePlaceholder")}
                        onChange={(event) =>
                          setDraft((current) => ({ ...current, title: event.target.value }))
                        }
                      />
                    </div>
                    <div className="grid gap-1">
                      <Label htmlFor="consulting-note-date" className="text-xs text-muted-foreground">
                        {t("consultingNotes.form.consultedOn")}
                      </Label>
                      <div className="flex items-center gap-1">
                        <Input
                          id="consulting-note-date"
                          type="date"
                          className="h-9 w-36 bg-background"
                          value={draft.consultedOn}
                          onChange={(event) =>
                            setDraft((current) => ({
                              ...current,
                              consultedOn: event.target.value,
                            }))
                          }
                        />
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="h-9 px-2 text-xs"
                          onClick={() => {
                            const today = new Date();
                            const pad = (n: number) => String(n).padStart(2, "0");
                            setDraft((current) => ({
                              ...current,
                              consultedOn: `${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}`,
                            }));
                          }}
                        >
                          {t("consultingNotes.form.today")}
                        </Button>
                      </div>
                    </div>
                  </div>

                  <div className="grid gap-2.5 sm:grid-cols-2">
                    <div className="grid gap-1">
                      <Label htmlFor="consulting-note-advisor" className="text-xs text-muted-foreground">
                        {t("consultingNotes.form.advisorName")}
                      </Label>
                      <Input
                        id="consulting-note-advisor"
                        list={ADVISOR_LIST_ID}
                        value={draft.advisorName}
                        maxLength={120}
                        className="h-9 bg-background"
                        placeholder={t("consultingNotes.form.advisorNamePlaceholder")}
                        onChange={(event) =>
                          setDraft((current) => ({
                            ...current,
                            advisorName: event.target.value,
                          }))
                        }
                        onBlur={() => applyAdvisorSuggestion(draft.advisorName)}
                      />
                      <datalist id={ADVISOR_LIST_ID}>
                        {advisorSuggestions.map((suggestion) => (
                          <option key={suggestion.name} value={suggestion.name} />
                        ))}
                      </datalist>
                    </div>
                    <div className="grid gap-1">
                      <Label htmlFor="consulting-note-advisor-bg" className="text-xs text-muted-foreground">
                        {t("consultingNotes.form.advisorBackground")}
                      </Label>
                      <Input
                        id="consulting-note-advisor-bg"
                        value={draft.advisorBackground}
                        maxLength={500}
                        className="h-9 bg-background"
                        placeholder={t("consultingNotes.form.advisorBackgroundPlaceholder")}
                        onChange={(event) =>
                          setDraft((current) => ({
                            ...current,
                            advisorBackground: event.target.value,
                          }))
                        }
                      />
                    </div>
                  </div>

                  <div className="grid gap-1.5">
                    <Label htmlFor="consulting-note-tags" className="text-xs text-muted-foreground">
                      {t("consultingNotes.form.tags")}
                    </Label>
                    <div className="flex flex-wrap items-center gap-1.5 rounded-md border border-input bg-background px-2.5 py-1.5 focus-within:ring-1 focus-within:ring-ring">
                      {draft.tags.map((tag) => (
                        <Badge key={tag} variant="secondary" className="gap-1 font-normal">
                          #{tag}
                          <button
                            type="button"
                            aria-label={t("consultingNotes.form.removeTag", { tag })}
                            onClick={() => removeTag(tag)}
                          >
                            <X className="h-3 w-3" />
                          </button>
                        </Badge>
                      ))}
                      <input
                        id="consulting-note-tags"
                        value={draft.tagInput}
                        placeholder={
                          draft.tags.length === 0
                            ? t("consultingNotes.form.tagsPlaceholder")
                            : ""
                        }
                        className="min-w-28 flex-1 bg-transparent py-0.5 text-sm outline-hidden placeholder:text-muted-foreground"
                        onChange={(event) =>
                          setDraft((current) => ({ ...current, tagInput: event.target.value }))
                        }
                        onKeyDown={(event) => {
                          if (event.key === "Enter" || event.key === ",") {
                            event.preventDefault();
                            commitTagInput();
                          } else if (
                            event.key === "Backspace" &&
                            !draft.tagInput &&
                            draft.tags.length > 0
                          ) {
                            removeTag(draft.tags[draft.tags.length - 1]);
                          }
                        }}
                        onBlur={commitTagInput}
                      />
                    </div>
                  </div>
                </div>

                {/* Highlights editor with auto-growing multiline rows */}
                <div className="grid gap-2">
                  <div className="flex items-center justify-between gap-2">
                    <Label>{t("consultingNotes.form.highlights")}</Label>
                    <span className="text-xs text-muted-foreground">
                      {t("consultingNotes.form.highlightHint")}
                    </span>
                  </div>
                  <div className="space-y-2">
                    {draft.highlights.map((highlight, index) => (
                      <div key={index} className="flex items-start gap-1.5">
                        <span className="mt-2 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-primary/10 text-[11px] font-semibold tabular-nums text-primary">
                          {String(index + 1).padStart(2, "0")}
                        </span>
                        <AutoResizeHighlightInput
                          value={highlight}
                          placeholder={t("consultingNotes.form.highlightPlaceholder")}
                          ariaLabel={t("consultingNotes.form.highlightLabel", {
                            index: index + 1,
                          })}
                          inputRef={(el) => {
                            highlightRefs.current[index] = el;
                          }}
                          onChange={(value) => setHighlightAt(index, value)}
                          onKeyDown={(event) => {
                            if (event.key === "Enter" && !event.shiftKey) {
                              event.preventDefault();
                              addHighlight(index);
                            } else if (event.key === "Backspace" && !highlight) {
                              event.preventDefault();
                              removeHighlight(index, true);
                            }
                          }}
                        />
                        <div className="mt-1 flex shrink-0 items-center">
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            className="size-7"
                            aria-label={t("consultingNotes.form.moveHighlightUp")}
                            disabled={index === 0}
                            onClick={() => moveHighlight(index, -1)}
                          >
                            <ChevronUp className="h-3.5 w-3.5" />
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            className="size-7"
                            aria-label={t("consultingNotes.form.moveHighlightDown")}
                            disabled={index === draft.highlights.length - 1}
                            onClick={() => moveHighlight(index, 1)}
                          >
                            <ChevronDown className="h-3.5 w-3.5" />
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            className="size-7"
                            aria-label={t("consultingNotes.form.removeHighlight")}
                            onClick={() => removeHighlight(index)}
                          >
                            <X className="h-3.5 w-3.5" />
                          </Button>
                        </div>
                      </div>
                    ))}
                    {draft.highlights.length < 20 ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => addHighlight()}
                      >
                        <Plus className="h-3.5 w-3.5" />
                        {t("consultingNotes.form.addHighlight")}
                      </Button>
                    ) : null}
                  </div>
                </div>

                {/* Body content editor */}
                <div className="grid gap-1.5">
                  <div className="flex items-center justify-between">
                    <Label htmlFor="consulting-note-content">
                      {t("consultingNotes.form.content")}
                    </Label>
                    <Tabs
                      value={draft.contentTab}
                      onValueChange={(value) =>
                        setDraft((current) => ({
                          ...current,
                          contentTab: value as NoteDraft["contentTab"],
                        }))
                      }
                    >
                      <TabsList className="h-7">
                        <TabsTrigger value="edit" className="px-2 text-xs">
                          {t("consultingNotes.form.edit")}
                        </TabsTrigger>
                        <TabsTrigger value="preview" className="px-2 text-xs">
                          {t("consultingNotes.form.preview")}
                        </TabsTrigger>
                      </TabsList>
                    </Tabs>
                  </div>
                  {draft.contentTab === "edit" ? (
                    <Textarea
                      id="consulting-note-content"
                      value={draft.content}
                      rows={12}
                      maxLength={50000}
                      placeholder={t("consultingNotes.form.contentPlaceholder")}
                      onChange={(event) =>
                        setDraft((current) => ({ ...current, content: event.target.value }))
                      }
                    />
                  ) : (
                    <div className="min-h-48 rounded-md border bg-muted/30 p-3.5">
                      {draft.content.trim() ? (
                        <AgentMarkdown text={draft.content} />
                      ) : (
                        <p className="text-sm text-muted-foreground">
                          {t("consultingNotes.form.previewEmpty")}
                        </p>
                      )}
                    </div>
                  )}
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 border-t px-6 py-3.5">
                <div className="flex items-center gap-1.5">
                  {activeNote ? (
                    <>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={pendingId === activeNote.id}
                        onClick={() => void togglePinned(activeNote)}
                      >
                        {activeNote.pinnedAt ? (
                          <PinOff className="h-3.5 w-3.5" />
                        ) : (
                          <Pin className="h-3.5 w-3.5" />
                        )}
                        {activeNote.pinnedAt
                          ? t("consultingNotes.unpin")
                          : t("consultingNotes.pin")}
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={pendingId === activeNote.id}
                        onClick={() => void toggleArchived(activeNote)}
                      >
                        {activeNote.archivedAt ? (
                          <ArchiveRestore className="h-3.5 w-3.5" />
                        ) : (
                          <Archive className="h-3.5 w-3.5" />
                        )}
                        {activeNote.archivedAt
                          ? t("consultingNotes.restore")
                          : t("consultingNotes.archive")}
                      </Button>
                    </>
                  ) : null}
                </div>
                <div className="flex items-center gap-2">
                  <Button type="button" variant="outline" onClick={cancelEdit}>
                    {t("common.cancel")}
                  </Button>
                  <Button
                    type="button"
                    disabled={saving}
                    onClick={() => void upsertNote()}
                    data-testid="consulting-note-save"
                  >
                    {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
                    {saving ? t("consultingNotes.saving") : t("consultingNotes.save")}
                  </Button>
                </div>
              </div>
            </>
          ) : null}
        </SheetContent>
      </Sheet>
    </div>
  );
}
