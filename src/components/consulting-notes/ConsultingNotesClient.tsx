"use client";

import { useMemo, useState } from "react";
import {
  Archive,
  ArchiveRestore,
  ChevronDown,
  ChevronUp,
  Loader2,
  NotebookPen,
  Pin,
  PinOff,
  Plus,
  Search,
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
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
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

type ArchiveFilter = "active" | "archived";
type EditorState =
  | { mode: "create" }
  | { mode: "edit"; note: CareerConsultingNoteDTO };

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
  const [archiveFilter, setArchiveFilter] = useState<ArchiveFilter>("active");
  const [editor, setEditor] = useState<EditorState | null>(null);
  const [draft, setDraft] = useState<NoteDraft>(EMPTY_DRAFT);
  const [saving, setSaving] = useState(false);
  const [pendingId, setPendingId] = useState<string | null>(null);

  const activeCount = useMemo(
    () => notes.filter((note) => !note.archivedAt).length,
    [notes],
  );
  const archivedCount = notes.length - activeCount;

  const filteredNotes = useMemo(() => {
    const query = search.trim();
    return notes.filter((note) => {
      const archived = Boolean(note.archivedAt);
      if (archiveFilter === "archived" ? !archived : archived) return false;
      return noteMatches(note, query);
    });
  }, [archiveFilter, notes, search]);

  const suggestionByName = useMemo(() => {
    const map = new Map<string, CareerConsultingAdvisorSuggestion>();
    for (const suggestion of advisorSuggestions) map.set(suggestion.name, suggestion);
    return map;
  }, [advisorSuggestions]);

  const openEditor = (state: EditorState) => {
    setDraft(state.mode === "edit" ? draftFromNote(state.note) : EMPTY_DRAFT);
    setEditor(state);
  };

  const closeEditor = () => {
    if (saving) return;
    setEditor(null);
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

  const removeHighlight = (index: number) => {
    setDraft((current) => ({
      ...current,
      highlights: current.highlights.filter((_, i) => i !== index),
    }));
  };

  const addHighlight = () => {
    setDraft((current) => ({
      ...current,
      highlights: [...current.highlights, ""].slice(0, 20),
    }));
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
    if (saving || !editor) return;
    setSaving(true);
    const payload = draftPayload();
    const result =
      editor.mode === "create"
        ? await createConsultingNoteAction(payload)
        : await updateConsultingNoteAction(editor.note.id, payload);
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
    setEditor(null);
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

  const editingNote = editor?.mode === "edit" ? editor.note : null;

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
        <Button type="button" onClick={() => openEditor({ mode: "create" })}>
          <Plus className="h-4 w-4" />
          {t("consultingNotes.newNote")}
        </Button>
      </div>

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
        <Tabs value={archiveFilter} onValueChange={(value) => setArchiveFilter(value as ArchiveFilter)}>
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

      {filteredNotes.length === 0 ? (
        <Card className="border-dashed">
          <CardContent className="flex flex-col items-center gap-3 py-12 text-center">
            <NotebookPen className="h-10 w-10 text-muted-foreground" />
            <div>
              <div className="font-medium">{t("consultingNotes.empty")}</div>
              <div className="mt-1 text-sm text-muted-foreground">
                {t("consultingNotes.emptyHint")}
              </div>
            </div>
            <Button
              type="button"
              variant="outline"
              onClick={() => openEditor({ mode: "create" })}
            >
              <Plus className="h-4 w-4" />
              {t("consultingNotes.createFirst")}
            </Button>
          </CardContent>
        </Card>
      ) : (
        <div className="grid gap-3 @md/main:grid-cols-2 @3xl/main:grid-cols-3">
          {filteredNotes.map((note) => {
            const busy = pendingId === note.id;
            const visibleHighlights = note.highlights.slice(0, CARD_HIGHLIGHT_COUNT);
            const hiddenHighlightCount = note.highlights.length - visibleHighlights.length;
            const advisorLine = [note.advisorName, note.advisorBackground]
              .map((part) => part.trim())
              .filter(Boolean)
              .join(" · ");
            return (
              <Card
                key={note.id}
                data-testid={`consulting-note-card-${note.id}`}
                className="flex min-w-0 cursor-pointer flex-col"
                onClick={() => openEditor({ mode: "edit", note })}
              >
                <CardContent className="flex flex-1 flex-col gap-2 px-4 py-4">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      {note.consultedOn ? (
                        <div className="text-xs text-muted-foreground">
                          {formatDateOnly(note.consultedOn, locale)}
                        </div>
                      ) : null}
                      <div className="mt-0.5 flex items-center gap-1.5 font-medium">
                        {note.pinnedAt ? (
                          <Pin className="h-3.5 w-3.5 shrink-0 text-primary" />
                        ) : null}
                        <span className="truncate">
                          {noteDisplayTitle(note, t("consultingNotes.untitled"))}
                        </span>
                      </div>
                    </div>
                    {busy ? (
                      <Loader2 className="h-4 w-4 shrink-0 animate-spin text-muted-foreground" />
                    ) : null}
                  </div>

                  {advisorLine || note.tags.length > 0 ? (
                    <div className="flex flex-wrap items-center gap-1.5">
                      {advisorLine ? (
                        <Badge variant="secondary" className="max-w-full truncate font-normal">
                          {advisorLine}
                        </Badge>
                      ) : null}
                      {note.tags.slice(0, 3).map((tag) => (
                        <Badge key={tag} variant="outline" className="font-normal">
                          {tag}
                        </Badge>
                      ))}
                      {note.tags.length > 3 ? (
                        <Badge variant="outline" className="font-normal">
                          +{note.tags.length - 3}
                        </Badge>
                      ) : null}
                    </div>
                  ) : null}

                  {visibleHighlights.length > 0 ? (
                    <div className="rounded-md border-l-2 border-primary/40 bg-muted/40 px-2.5 py-2">
                      <ul className="space-y-1">
                        {visibleHighlights.map((highlight, index) => (
                          <li
                            key={index}
                            className="text-sm leading-snug text-foreground"
                          >
                            {highlight}
                          </li>
                        ))}
                      </ul>
                      {hiddenHighlightCount > 0 ? (
                        <div className="mt-1 text-xs text-muted-foreground">
                          {t("consultingNotes.moreHighlights", {
                            count: hiddenHighlightCount,
                          })}
                        </div>
                      ) : null}
                    </div>
                  ) : null}

                  {note.content.trim() ? (
                    <p className="line-clamp-4 whitespace-pre-line text-sm text-muted-foreground">
                      {note.content}
                    </p>
                  ) : null}

                  <div
                    className="mt-auto flex flex-wrap items-center gap-1.5 border-t pt-3"
                    onClick={(event) => event.stopPropagation()}
                  >
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={busy}
                      onClick={() => void togglePinned(note)}
                    >
                      {note.pinnedAt ? (
                        <PinOff className="h-3.5 w-3.5" />
                      ) : (
                        <Pin className="h-3.5 w-3.5" />
                      )}
                      {note.pinnedAt
                        ? t("consultingNotes.unpin")
                        : t("consultingNotes.pin")}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={busy}
                      onClick={() => void toggleArchived(note)}
                    >
                      {note.archivedAt ? (
                        <ArchiveRestore className="h-3.5 w-3.5" />
                      ) : (
                        <Archive className="h-3.5 w-3.5" />
                      )}
                      {note.archivedAt
                        ? t("consultingNotes.restore")
                        : t("consultingNotes.archive")}
                    </Button>
                  </div>
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}

      <Dialog open={editor !== null} onOpenChange={(open) => !open && closeEditor()}>
        <DialogContent
          className="max-h-[90vh] max-w-3xl overflow-y-auto"
          data-testid="consulting-note-dialog"
          onKeyDown={(event) => {
            if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
              event.preventDefault();
              void upsertNote();
            }
          }}
        >
          <DialogHeader>
            <DialogTitle>
              {editor?.mode === "create"
                ? t("consultingNotes.newNote")
                : t("consultingNotes.editNote")}
            </DialogTitle>
            <DialogDescription>{t("consultingNotes.formHint")}</DialogDescription>
          </DialogHeader>

          <div className="grid gap-4">
            <div className="grid gap-3 sm:grid-cols-[1fr_auto]">
              <div className="grid gap-1.5">
                <Label htmlFor="consulting-note-title">
                  {t("consultingNotes.form.title")}
                </Label>
                <Input
                  id="consulting-note-title"
                  value={draft.title}
                  maxLength={120}
                  placeholder={t("consultingNotes.form.titlePlaceholder")}
                  onChange={(event) =>
                    setDraft((current) => ({ ...current, title: event.target.value }))
                  }
                />
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="consulting-note-date">
                  {t("consultingNotes.form.consultedOn")}
                </Label>
                <div className="flex items-center gap-1.5">
                  <Input
                    id="consulting-note-date"
                    type="date"
                    className="w-40"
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

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="grid gap-1.5">
                <Label htmlFor="consulting-note-advisor">
                  {t("consultingNotes.form.advisorName")}
                </Label>
                <Input
                  id="consulting-note-advisor"
                  list={ADVISOR_LIST_ID}
                  value={draft.advisorName}
                  maxLength={120}
                  placeholder={t("consultingNotes.form.advisorNamePlaceholder")}
                  onChange={(event) =>
                    setDraft((current) => ({ ...current, advisorName: event.target.value }))
                  }
                  onBlur={() => applyAdvisorSuggestion(draft.advisorName)}
                />
                <datalist id={ADVISOR_LIST_ID}>
                  {advisorSuggestions.map((suggestion) => (
                    <option key={suggestion.name} value={suggestion.name} />
                  ))}
                </datalist>
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="consulting-note-advisor-bg">
                  {t("consultingNotes.form.advisorBackground")}
                </Label>
                <Input
                  id="consulting-note-advisor-bg"
                  value={draft.advisorBackground}
                  maxLength={500}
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
              <Label htmlFor="consulting-note-tags">
                {t("consultingNotes.form.tags")}
              </Label>
              <Input
                id="consulting-note-tags"
                value={draft.tagInput}
                placeholder={t("consultingNotes.form.tagsPlaceholder")}
                onChange={(event) =>
                  setDraft((current) => ({ ...current, tagInput: event.target.value }))
                }
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === ",") {
                    event.preventDefault();
                    commitTagInput();
                  } else if (event.key === "Backspace" && !draft.tagInput && draft.tags.length > 0) {
                    removeTag(draft.tags[draft.tags.length - 1]);
                  }
                }}
                onBlur={commitTagInput}
              />
              {draft.tags.length > 0 ? (
                <div className="flex flex-wrap gap-1.5">
                  {draft.tags.map((tag) => (
                    <Badge key={tag} variant="secondary" className="gap-1 font-normal">
                      {tag}
                      <button
                        type="button"
                        aria-label={t("consultingNotes.form.removeTag", { tag })}
                        onClick={() => removeTag(tag)}
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </Badge>
                  ))}
                </div>
              ) : null}
            </div>

            <div className="grid gap-1.5">
              <Label>{t("consultingNotes.form.highlights")}</Label>
              <div className="space-y-1.5">
                {draft.highlights.map((highlight, index) => (
                  <div key={index} className="flex items-center gap-1.5">
                    <div className="w-1 self-stretch rounded-full bg-primary/50" />
                    <Input
                      value={highlight}
                      maxLength={500}
                      placeholder={t("consultingNotes.form.highlightPlaceholder")}
                      aria-label={t("consultingNotes.form.highlightLabel", {
                        index: index + 1,
                      })}
                      onChange={(event) => setHighlightAt(index, event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") {
                          event.preventDefault();
                          addHighlight();
                        }
                      }}
                    />
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="size-7 shrink-0"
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
                      className="size-7 shrink-0"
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
                      className="size-7 shrink-0"
                      aria-label={t("consultingNotes.form.removeHighlight")}
                      onClick={() => removeHighlight(index)}
                    >
                      <X className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                ))}
                {draft.highlights.length < 20 ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={addHighlight}
                  >
                    <Plus className="h-3.5 w-3.5" />
                    {t("consultingNotes.form.addHighlight")}
                  </Button>
                ) : null}
              </div>
            </div>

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
                  rows={10}
                  maxLength={50000}
                  placeholder={t("consultingNotes.form.contentPlaceholder")}
                  onChange={(event) =>
                    setDraft((current) => ({ ...current, content: event.target.value }))
                  }
                />
              ) : (
                <div className="min-h-40 rounded-md border bg-muted/30 p-3">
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

          <DialogFooter className="sm:justify-between">
            <div className="flex items-center gap-1.5">
              {editingNote ? (
                <>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={pendingId === editingNote.id}
                    onClick={() => void togglePinned(editingNote)}
                  >
                    {editingNote.pinnedAt ? (
                      <PinOff className="h-3.5 w-3.5" />
                    ) : (
                      <Pin className="h-3.5 w-3.5" />
                    )}
                    {editingNote.pinnedAt
                      ? t("consultingNotes.unpin")
                      : t("consultingNotes.pin")}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={pendingId === editingNote.id}
                    onClick={() => void toggleArchived(editingNote)}
                  >
                    {editingNote.archivedAt ? (
                      <ArchiveRestore className="h-3.5 w-3.5" />
                    ) : (
                      <Archive className="h-3.5 w-3.5" />
                    )}
                    {editingNote.archivedAt
                      ? t("consultingNotes.restore")
                      : t("consultingNotes.archive")}
                  </Button>
                </>
              ) : null}
            </div>
            <div className="flex items-center gap-2">
              <Button type="button" variant="outline" onClick={closeEditor}>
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
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
