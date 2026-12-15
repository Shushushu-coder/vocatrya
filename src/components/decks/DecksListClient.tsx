"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";
import {
  Archive,
  ArchiveRestore,
  Copy,
  Download,
  FileText,
  Loader2,
  Pin,
  PinOff,
  Plus,
  Presentation,
  Search,
  Trash2,
} from "lucide-react";
import {
  createDeckAction,
  deleteDeckAction,
  duplicateDeckAction,
  setDeckArchivedAction,
  setDeckPinnedAction,
} from "@/actions/decks.actions";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useI18n } from "@/i18n";
import type { DeckAiSourceOptions } from "@/lib/decks/aiDraft";
import { DeckAiWizard } from "./DeckAiWizard";
import {
  DECK_CATEGORIES,
  DECK_LAYOUT_IDS,
  DECK_THEME_IDS,
  type DeckCategory,
  type DeckLayoutId,
  type DeckThemeId,
} from "@/lib/decks/schema";
import type { DeckListItemDTO, DeckSourceType, PresentationDeckDTO } from "@/lib/decks/types";
import { toastError, toastSuccess } from "@/lib/toast";

type ArchiveFilter = "active" | "archived";
type CategoryFilter = "ALL" | DeckCategory;

function listItemFromDeck(deck: {
  id: string;
  title: string;
  category: DeckCategory;
  themeId: DeckThemeId;
  slides: { title: string; layout: DeckLayoutId }[];
  sourceType: DeckListItemDTO["sourceType"];
  sourceId: string | null;
  pinnedAt: string | null;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
}): DeckListItemDTO {
  return {
    id: deck.id,
    title: deck.title,
    category: deck.category,
    themeId: deck.themeId,
    sourceType: deck.sourceType,
    sourceId: deck.sourceId,
    pinnedAt: deck.pinnedAt,
    archivedAt: deck.archivedAt,
    createdAt: deck.createdAt,
    updatedAt: deck.updatedAt,
    slideCount: deck.slides.length,
    firstSlideTitle: deck.slides[0]?.title ?? "",
    layouts: [...new Set(deck.slides.map((slide) => slide.layout))],
  };
}

const EMPTY_AI_SOURCE_OPTIONS: DeckAiSourceOptions = {
  careerMaterials: [],
  interviewDebriefs: [],
};

export function DecksListClient({
  initialDecks,
  aiSourceOptions = EMPTY_AI_SOURCE_OPTIONS,
  aiInitialOpen = false,
  aiInitialSourceType = null,
  aiInitialSourceId = null,
  aiInitialSourceMissing = false,
}: {
  initialDecks: DeckListItemDTO[];
  aiSourceOptions?: DeckAiSourceOptions;
  aiInitialOpen?: boolean;
  aiInitialSourceType?: DeckSourceType | null;
  aiInitialSourceId?: string | null;
  aiInitialSourceMissing?: boolean;
}) {
  const { t, formatDateTime } = useI18n();
  const router = useRouter();
  const [decks, setDecks] = useState(initialDecks);
  const [search, setSearch] = useState("");
  const [categoryFilter, setCategoryFilter] = useState<CategoryFilter>("ALL");
  const [archiveFilter, setArchiveFilter] = useState<ArchiveFilter>("active");
  const [createOpen, setCreateOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<DeckListItemDTO | null>(null);
  const [form, setForm] = useState({
    title: "",
    category: "PROJECT" as DeckCategory,
    themeId: "slate-navy" as DeckThemeId,
    layout: "star_overview" as DeckLayoutId,
  });

  const filteredDecks = useMemo(() => {
    const query = search.trim().toLowerCase();
    return decks.filter((deck) => {
      const archived = Boolean(deck.archivedAt);
      if (archiveFilter === "archived" ? !archived : archived) return false;
      if (categoryFilter !== "ALL" && deck.category !== categoryFilter) return false;
      if (!query) return true;
      return `${deck.title}\n${deck.firstSlideTitle}`.toLowerCase().includes(query);
    });
  }, [archiveFilter, categoryFilter, decks, search]);

  const resetForm = () => {
    setForm({ title: "", category: "PROJECT", themeId: "slate-navy", layout: "star_overview" });
  };

  const handleAiDeckCreated = (deck: PresentationDeckDTO) => {
    setDecks((current) => [listItemFromDeck(deck), ...current]);
  };

  const createDeck = async () => {
    const title = form.title.trim();
    if (!title || creating) return;
    setCreating(true);
    const result = await createDeckAction({ ...form, title });
    setCreating(false);
    if (!result.success || !result.data) {
      toastError(result.success ? undefined : result.message, t("decks.list.createErrorTitle"));
      return;
    }
    const item = listItemFromDeck(result.data);
    setDecks((current) => [item, ...current]);
    setCreateOpen(false);
    resetForm();
    toastSuccess(t("decks.list.created"));
    router.push(`/dashboard/extensions/decks/${result.data.id}`);
  };

  const togglePinned = async (deck: DeckListItemDTO) => {
    if (pendingId) return;
    setPendingId(deck.id);
    const pinned = !deck.pinnedAt;
    const result = await setDeckPinnedAction(deck.id, pinned);
    setPendingId(null);
    if (!result.success || !result.data) {
      toastError(result.success ? undefined : result.message);
      return;
    }
    setDecks((current) =>
      [...current]
        .map((entry) => (entry.id === deck.id ? { ...entry, pinnedAt: result.data!.pinnedAt, updatedAt: result.data!.updatedAt } : entry))
        .sort((a, b) => {
          if (Boolean(a.pinnedAt) !== Boolean(b.pinnedAt)) return a.pinnedAt ? -1 : 1;
          return Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
        }),
    );
  };

  const toggleArchived = async (deck: DeckListItemDTO) => {
    if (pendingId) return;
    setPendingId(deck.id);
    const archived = !deck.archivedAt;
    const result = await setDeckArchivedAction(deck.id, archived);
    setPendingId(null);
    if (!result.success || !result.data) {
      toastError(result.success ? undefined : result.message);
      return;
    }
    setDecks((current) => current.map((entry) => (entry.id === deck.id ? { ...entry, archivedAt: result.data!.archivedAt, updatedAt: result.data!.updatedAt } : entry)));
    toastSuccess(archived ? t("decks.list.archived") : t("decks.list.restored"));
  };

  const duplicateDeck = async (deck: DeckListItemDTO) => {
    if (pendingId) return;
    setPendingId(deck.id);
    const result = await duplicateDeckAction(deck.id);
    setPendingId(null);
    if (!result.success || !result.data) {
      toastError(result.success ? undefined : result.message);
      return;
    }
    setDecks((current) => [listItemFromDeck(result.data!), ...current]);
    toastSuccess(t("decks.list.duplicated"));
  };

  const deleteDeck = async () => {
    if (!deleteTarget || pendingId) return;
    setPendingId(deleteTarget.id);
    const result = await deleteDeckAction(deleteTarget.id);
    setPendingId(null);
    if (!result.success) {
      toastError(result.message);
      return;
    }
    setDecks((current) => current.filter((entry) => entry.id !== deleteTarget.id));
    setDeleteTarget(null);
    toastSuccess(t("decks.list.deleted"));
  };

  return (
    <div className="space-y-4" data-testid="decks-list">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">{t("decks.title")}</h1>
          <p className="mt-1 text-sm text-muted-foreground">{t("decks.description")}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <DeckAiWizard
            key={`${aiInitialSourceType ?? "none"}:${aiInitialSourceId ?? "none"}:${aiInitialOpen ? "open" : "closed"}`}
            sourceOptions={aiSourceOptions}
            initialOpen={aiInitialOpen}
            initialSourceType={aiInitialSourceType}
            initialSourceId={aiInitialSourceId}
            initialSourceMissing={aiInitialSourceMissing}
            onCreated={handleAiDeckCreated}
          />
          <Button type="button" onClick={() => setCreateOpen(true)}>
            <Plus className="h-4 w-4" />
            {t("decks.list.create")}
          </Button>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-56 flex-1">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={search}
            className="pl-8"
            placeholder={t("decks.list.searchPlaceholder")}
            aria-label={t("common.search")}
            onChange={(event) => setSearch(event.target.value)}
          />
        </div>
        <Select value={categoryFilter} onValueChange={(value) => setCategoryFilter(value as CategoryFilter)}>
          <SelectTrigger className="w-40" aria-label={t("decks.list.categoryFilter")}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="ALL">{t("decks.list.allCategories")}</SelectItem>
            {DECK_CATEGORIES.map((category) => (
              <SelectItem key={category} value={category}>{t(`decks.categories.${category}`)}</SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Tabs value={archiveFilter} onValueChange={(value) => setArchiveFilter(value as ArchiveFilter)}>
          <TabsList>
            <TabsTrigger value="active">{t("decks.list.active")}</TabsTrigger>
            <TabsTrigger value="archived">{t("decks.list.archivedFilter")}</TabsTrigger>
          </TabsList>
        </Tabs>
      </div>

      {filteredDecks.length === 0 ? (
        <Card className="border-dashed">
          <CardContent className="flex flex-col items-center gap-3 py-12 text-center">
            <Presentation className="h-10 w-10 text-muted-foreground" />
            <div>
              <div className="font-medium">{t("decks.list.empty")}</div>
              <div className="mt-1 text-sm text-muted-foreground">{t("decks.list.emptyHint")}</div>
            </div>
            <Button type="button" variant="outline" onClick={() => setCreateOpen(true)}>
              <Plus className="h-4 w-4" />
              {t("decks.list.create")}
            </Button>
          </CardContent>
        </Card>
      ) : (
        <div className="grid gap-3 xl:grid-cols-2">
          {filteredDecks.map((deck) => {
            const busy = pendingId === deck.id;
            return (
              <Card key={deck.id} data-testid={`deck-card-${deck.id}`} className="min-w-0">
                <CardHeader className="pb-3">
                  <div className="flex min-w-0 items-start justify-between gap-3">
                    <div className="min-w-0">
                      <CardTitle className="flex min-w-0 items-center gap-2 text-base">
                        {deck.pinnedAt ? <Pin className="h-3.5 w-3.5 shrink-0 text-primary" /> : null}
                        <span className="truncate">{deck.title}</span>
                      </CardTitle>
                      <div className="mt-1 flex flex-wrap items-center gap-1.5">
                        <Badge variant="secondary">{t(`decks.categories.${deck.category}`)}</Badge>
                        <Badge variant="outline">{t(`decks.themes.${deck.themeId}`)}</Badge>
                        {deck.layouts.map((layout) => (
                          <Badge key={layout} variant="outline" className="font-normal">{t(`decks.layouts.${layout}`)}</Badge>
                        ))}
                      </div>
                    </div>
                    {busy ? <Loader2 className="h-4 w-4 shrink-0 animate-spin text-muted-foreground" /> : null}
                  </div>
                </CardHeader>
                <CardContent className="space-y-3">
                  <div className="text-sm text-muted-foreground">
                    {deck.firstSlideTitle || t("decks.list.untitledFirstSlide")}
                  </div>
                  <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
                    <span>{t("decks.list.slideCount", { count: deck.slideCount })}</span>
                    <span>{formatDateTime(deck.updatedAt)}</span>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5 border-t pt-3">
                    <Button asChild size="sm" variant="default">
                      <Link href={`/dashboard/extensions/decks/${deck.id}`}>{t("decks.list.open")}</Link>
                    </Button>
                    <Button asChild size="sm" variant="outline">
                      <a href={`/api/decks/${deck.id}/export?format=pptx`} download aria-label={t("decks.editor.exportPptx")}>
                        <Download className="h-3.5 w-3.5" />
                        PPTX
                      </a>
                    </Button>
                    <Button asChild size="sm" variant="outline">
                      <a href={`/api/decks/${deck.id}/export?format=pdf`} download aria-label={t("decks.editor.exportPdf")}>
                        <FileText className="h-3.5 w-3.5" />
                        PDF
                      </a>
                    </Button>
                    <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void togglePinned(deck)}>
                      {deck.pinnedAt ? <PinOff className="h-3.5 w-3.5" /> : <Pin className="h-3.5 w-3.5" />}
                      {deck.pinnedAt ? t("decks.list.unpin") : t("decks.list.pin")}
                    </Button>
                    <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void duplicateDeck(deck)}>
                      <Copy className="h-3.5 w-3.5" />
                      {t("decks.list.duplicate")}
                    </Button>
                    <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void toggleArchived(deck)}>
                      {deck.archivedAt ? <ArchiveRestore className="h-3.5 w-3.5" /> : <Archive className="h-3.5 w-3.5" />}
                      {deck.archivedAt ? t("decks.list.restore") : t("decks.list.archive")}
                    </Button>
                    <Button type="button" size="sm" variant="ghost" className="text-destructive hover:text-destructive" disabled={busy} onClick={() => setDeleteTarget(deck)}>
                      <Trash2 className="h-3.5 w-3.5" />
                      {t("decks.list.delete")}
                    </Button>
                  </div>
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}

      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent data-testid="deck-create-dialog">
          <DialogHeader>
            <DialogTitle>{t("decks.list.create")}</DialogTitle>
            <DialogDescription>{t("decks.list.createDescription")}</DialogDescription>
          </DialogHeader>
          <div className="grid gap-3">
            <div className="grid gap-1.5">
              <Label htmlFor="deck-create-title">{t("decks.form.title")}</Label>
              <Input
                id="deck-create-title"
                value={form.title}
                maxLength={120}
                placeholder={t("decks.form.titlePlaceholder")}
                onChange={(event) => setForm((current) => ({ ...current, title: event.target.value }))}
              />
            </div>
            <div className="grid gap-1.5">
              <Label>{t("decks.form.category")}</Label>
              <Select value={form.category} onValueChange={(category) => setForm((current) => ({ ...current, category: category as DeckCategory }))}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  {DECK_CATEGORIES.map((category) => (
                    <SelectItem key={category} value={category}>{t(`decks.categories.${category}`)}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="grid gap-1.5">
              <Label>{t("decks.form.theme")}</Label>
              <Select value={form.themeId} onValueChange={(themeId) => setForm((current) => ({ ...current, themeId: themeId as DeckThemeId }))}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  {DECK_THEME_IDS.map((themeId) => (
                    <SelectItem key={themeId} value={themeId}>{t(`decks.themes.${themeId}`)}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="grid gap-1.5">
              <Label>{t("decks.form.layout")}</Label>
              <Select value={form.layout} onValueChange={(layout) => setForm((current) => ({ ...current, layout: layout as DeckLayoutId }))}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  {DECK_LAYOUT_IDS.map((layout) => (
                    <SelectItem key={layout} value={layout}>{t(`decks.layouts.${layout}`)}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setCreateOpen(false)}>{t("common.cancel")}</Button>
            <Button type="button" disabled={creating || !form.title.trim()} onClick={() => void createDeck()}>
              {creating ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
              {creating ? t("decks.form.creating") : t("decks.form.create")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AlertDialog open={Boolean(deleteTarget)} onOpenChange={(open) => !open && setDeleteTarget(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("decks.list.deleteTitle")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("decks.list.deleteDescription", { title: deleteTarget?.title ?? "" })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
            <AlertDialogAction className="bg-destructive text-destructive-foreground hover:bg-destructive/90" onClick={() => void deleteDeck()}>
              {t("decks.list.delete")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
