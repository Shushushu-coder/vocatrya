"use client";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useQueryDialog } from "@/hooks/useQueryDialog";
import {
  Card,
  CardContent,
  CardFooter,
  CardTitle,
} from "../ui/card";
import { Button } from "../ui/button";
import { FolderPlus, PlusCircle, Search } from "lucide-react";
import { SearchInput } from "../SearchInput";
import { ResponsiveCardHeader } from "../ResponsiveCardHeader";
import {
  createQuestionFolder,
  deleteQuestion,
  deleteQuestionFolder,
  getQuestionById,
  getQuestionFolders,
  getQuestionsList,
  getTagsWithQuestionCounts,
  moveQuestionsToFolder,
  renameQuestionFolder,
  reorderQuestion,
} from "@/actions/question.actions";
import { toastActionResult, toastError, toastSuccess } from "@/lib/toast";
import { QuestionTagManager } from "./QuestionTagManager";
import { getAllTags } from "@/actions/tag.actions";
import { Question, UNTAGGED_QUESTIONS } from "@/models/question.model";
import { Tag } from "@/models/job.model";
import { RecordsCount } from "../RecordsCount";
import { APP_CONSTANTS } from "@/lib/constants";
import Loading from "../Loading";
import { QuestionList } from "./QuestionList";
import { QuestionForm } from "./QuestionForm";
import { QuestionFolderGrid } from "./QuestionFolderGrid";
import { QuestionFolderNav } from "./QuestionFolderNav";
import {
  DeleteQuestionFolderDialog,
  MoveQuestionsDialog,
  QuestionFolderDialog,
} from "./QuestionFolderDialogs";
import { QuestionFocusDialog } from "./QuestionFocusDialog";
import { QuestionOrderDndProvider } from "./QuestionOrderDnd";
import { TagFilterStrip } from "../TagFilterStrip";
import { useI18n } from "@/i18n";
import { insertQuestionAfter } from "@/lib/questions/questionOrder";
import { subscribeQuestionsChanged } from "@/lib/questions/questionsChangedEvent";
import {
  scopeFolderId,
  type QuestionFolderOverview,
  type QuestionFolderSummary,
  type QuestionScope,
} from "@/models/questionFolder.model";

export type TagQuestionCount = {
  id: string;
  label: string;
  value: string;
  questionCount: number;
};

type QuestionsContainerProps = {
  availableTags: Tag[];
  filterKey?: string;
  onFilterChange?: (filter: string | undefined) => void;
  initialTagCounts?: TagQuestionCount[];
  initialTotal?: number;
  onQuestionsChanged?: () => void;
};

const EMPTY_OVERVIEW: QuestionFolderOverview = {
  folders: [],
  totalQuestions: 0,
  unfiledCount: 0,
};

function scopeKey(scope: QuestionScope): string {
  return scope.kind === "folder" ? `folder:${scope.id}` : scope.kind;
}

function folderActionErrorMessage(
  result: { code?: string; message?: string } | undefined,
  t: (key: string) => string,
  fallback: string,
) {
  switch (result?.code) {
    case "INVALID_NAME":
      return t("questions.folderInvalidName");
    case "DUPLICATE_NAME":
      return t("questions.folderDuplicateName");
    case "FOLDER_NOT_FOUND":
      return t("questions.folderNotFound");
    case "QUESTION_NOT_FOUND":
      return t("questions.questionNotFound");
    case "CROSS_SCOPE_REORDER":
      return t("questions.crossScopeReorder");
    default:
      return result?.message || fallback;
  }
}

function QuestionsContainer({
  availableTags,
  filterKey,
  onFilterChange,
  initialTagCounts,
  initialTotal,
  onQuestionsChanged,
}: QuestionsContainerProps) {
  const { t } = useI18n();
  const [questions, setQuestions] = useState<Question[]>([]);
  const [page, setPage] = useState(1);
  const [totalQuestions, setTotalQuestions] = useState(0);
  const [tagCounts, setTagCounts] = useState<TagQuestionCount[]>(
    initialTagCounts ?? [],
  );
  const [tagPool, setTagPool] = useState(availableTags);
  const [untaggedCount, setUntaggedCount] = useState(0);
  const [tagTotal, setTagTotal] = useState(initialTotal ?? 0);
  const [folderOverview, setFolderOverview] = useState<QuestionFolderOverview>(EMPTY_OVERVIEW);
  const [scope, setScope] = useState<QuestionScope>({ kind: "home" });
  const [searchAll, setSearchAll] = useState(false);
  const [editQuestion, setEditQuestion] = useState<Question | null>(null);
  const [loading, setLoading] = useState(false);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [searchTerm, setSearchTerm] = useState("");
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [folderDialogOpen, setFolderDialogOpen] = useState(false);
  const [editingFolder, setEditingFolder] = useState<QuestionFolderSummary | null>(null);
  const [deletingFolder, setDeletingFolder] = useState<QuestionFolderSummary | null>(null);
  const [folderMutationPending, setFolderMutationPending] = useState(false);
  const [moveDialog, setMoveDialog] = useState<{
    ids: string[];
    initialFolderId?: string | null;
  } | null>(null);
  const [movePending, setMovePending] = useState(false);
  const [focusIndex, setFocusIndex] = useState<number | null>(null);
  const [focusSequence, setFocusSequence] = useState<Question[]>([]);
  const [focusReturnId, setFocusReturnId] = useState<string | null>(null);
  const [focusStandalone, setFocusStandalone] = useState(false);
  const [orderMutationPending, setOrderMutationPending] = useState(false);
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();

  useQueryDialog("add-question", () => {
    setEditQuestion(null);
    setDialogOpen(true);
  });

  // Receipt deep links open one question in practice focus without touching
  // the loaded list window, filters, pagination, scroll anchor, or edit draft.
  // The query token is single-use and removed immediately so refresh/back do
  // not repeatedly reopen the dialog.
  const questionLinkHandledRef = useRef<string | null>(null);
  useEffect(() => {
    const questionId = searchParams.get("question");
    if (!questionId) {
      questionLinkHandledRef.current = null;
      return;
    }
    if (questionLinkHandledRef.current === questionId) return;
    questionLinkHandledRef.current = questionId;
    const params = new URLSearchParams(searchParams.toString());
    params.delete("question");
    const query = params.toString();
    router.replace(query ? `${pathname}?${query}` : pathname, { scroll: false });
    void getQuestionById(questionId).then((result) => {
      if (!result?.success || !result.data) {
        toastError(result?.message || t("questions.questionNotFound"));
        return;
      }
      const question = result.data as Question;
      setFocusSequence([question]);
      setFocusReturnId(question.id);
      setFocusStandalone(true);
      setFocusIndex(0);
    });
  }, [pathname, router, searchParams, t]);

  const countsRequest = useRef(0);
  const questionsRequest = useRef(0);
  const appliedSearchRef = useRef("");
  const orderWriteRef = useRef(false);
  // Bumped when an order/move write starts and when it settles: any focus
  // revalidation overlapping that write must discard its possibly pre-order
  // snapshot instead of overwriting the user's ordering.
  const orderWriteVersionRef = useRef(0);
  const focusNextInFlightRef = useRef(false);
  const searchDebounceVersionRef = useRef(0);
  const listGenerationRef = useRef(0);
  const listRegionRef = useRef<HTMLDivElement | null>(null);

  const baseScopeFolderId = scopeFolderId(scope);
  const effectiveScopeFolderId = searchAll ? undefined : baseScopeFolderId;
  const searchQuery = searchTerm.trim();
  const hasFilterCriteria = Boolean(searchQuery || filterKey);
  const showFolderGrid = scope.kind === "home" && !hasFilterCriteria;
  const currentScopeKey = scopeKey(scope);
  const listParamsRef = useRef({ filterKey, searchQuery, effectiveScopeFolderId });

  useLayoutEffect(() => {
    listParamsRef.current = { filterKey, searchQuery, effectiveScopeFolderId };
  }, [filterKey, searchQuery, effectiveScopeFolderId]);

  const loadFolderOverview = useCallback(async () => {
    const result = await getQuestionFolders();
    if (result?.success && result.data) {
      setFolderOverview(result.data);
      return result.data as QuestionFolderOverview;
    }
    toastError(result?.message || t("questions.failedToLoadFolders"));
    return null;
  }, [t]);

  const loadQuestions = useCallback(
    async (
      pageNum: number,
      filter?: string,
      search?: string,
      folderId?: string | null,
    ): Promise<Question[]> => {
      const request = ++questionsRequest.current;
      setLoading(true);
      const result = await getQuestionsList(
        pageNum,
        APP_CONSTANTS.RECORDS_PER_PAGE,
        filter,
        search,
        folderId,
      );
      let loaded: Question[] = [];
      if (result?.success && result.data) {
        loaded = result.data;
        if (request === questionsRequest.current) {
          setQuestions((prev) => {
            if (pageNum === 1) return loaded;
            const seen = new Set(prev.map((row) => row.id));
            return [...prev, ...loaded.filter((row) => !seen.has(row.id))];
          });
          setTotalQuestions(result.total);
          setPage(pageNum);
        }
      } else if (request === questionsRequest.current) {
        toastError(result?.message || t("questions.failedToLoad"));
      }
      if (request === questionsRequest.current) setLoading(false);
      return loaded;
    },
    [t],
  );

  // Per-tag chip counts apply every other active filter (search/scope) but
  // never the current tag restriction itself, so the strip stays usable while
  // a tag is selected.
  const refreshTagCounts = useCallback(async (search?: string, folderId?: string | null) => {
    const request = ++countsRequest.current;
    const result = await getTagsWithQuestionCounts({ search, folderId });
    if (result?.success && request === countsRequest.current) {
      setTagCounts(result.data);
      setUntaggedCount(result.untaggedCount ?? 0);
      setTagTotal(result.totalQuestions);
    }
  }, []);

  const reloadQuestions = useCallback(async () => {
    const current = listParamsRef.current;
    const search = current.searchQuery || undefined;
    await Promise.all([
      loadQuestions(1, current.filterKey, search, current.effectiveScopeFolderId),
      refreshTagCounts(search, current.effectiveScopeFolderId),
      loadFolderOverview(),
    ]);
    onQuestionsChanged?.();
  }, [loadQuestions, refreshTagCounts, loadFolderOverview, onQuestionsChanged]);

  // ---------------------------------------------------------------------
  // AWR-S1.5: agent-write page linkage. Writes arrive as the same-window
  // event (streaming results and durable proposal outcomes observed by this
  // window) or are caught up on focus regain when the write happened outside
  // this window until S2's notification backbone lands. Both paths resync
  // strictly by id and never reset filters, pagination, scroll position, or
  // the open edit draft —
  // the draft lives in editQuestion state, which no sync path ever touches.
  // ---------------------------------------------------------------------

  const questionsRef = useRef(questions);
  const focusSequenceRef = useRef(focusSequence);
  const pageRef = useRef(page);
  useLayoutEffect(() => {
    questionsRef.current = questions;
    focusSequenceRef.current = focusSequence;
    pageRef.current = page;
  }, [questions, focusSequence, page]);

  const patchQuestionRows = useCallback((fresh: Question) => {
    setQuestions((prev) => prev.map((row) => (row.id === fresh.id ? fresh : row)));
    setFocusSequence((prev) => prev.map((row) => (row.id === fresh.id ? fresh : row)));
  }, []);

  const refreshQuestionStats = useCallback(async () => {
    const current = listParamsRef.current;
    const search = current.searchQuery || undefined;
    const generation = listGenerationRef.current;
    const [, , totalProbe] = await Promise.all([
      refreshTagCounts(search, current.effectiveScopeFolderId),
      loadFolderOverview(),
      // Probe the exact list criteria with a one-row page solely for the
      // filtered total. This updates the visible count/pagination metadata
      // without replacing the loaded rows or moving the user's scroll window.
      getQuestionsList(
        1,
        1,
        current.filterKey,
        search,
        current.effectiveScopeFolderId,
      ),
    ]);
    if (totalProbe?.success && generation === listGenerationRef.current) {
      setTotalQuestions(totalProbe.total);
    }
  }, [refreshTagCounts, loadFolderOverview]);

  // Refetch each changed id that is currently visible (list or focus
  // snapshot) and patch it in place. Ids outside the visible window need no
  // fetch: they carry no stale rendering.
  const resyncQuestionsById = useCallback(
    async (ids: string[]) => {
      const visible = new Set([
        ...questionsRef.current.map((row) => row.id),
        ...focusSequenceRef.current.map((row) => row.id),
      ]);
      const targets = [...new Set(ids)].filter((id) => visible.has(id));
      await Promise.all(
        targets.map(async (id) => {
          const result = await getQuestionById(id);
          if (result?.success && result.data) patchQuestionRows(result.data as Question);
        }),
      );
    },
    [patchQuestionRows],
  );

  useEffect(() => {
    return subscribeQuestionsChanged((detail) => {
      void resyncQuestionsById(detail.updatedQuestionIds);
      // Creates never insert into the visible window (they would shift the
      // scroll anchor), but counts and folder stats must reflect them.
      void refreshQuestionStats();
    });
  }, [resyncQuestionsById, refreshQuestionStats]);

  // Focus-regain catch-up: silently revalidate the accumulated page window
  // with the current criteria. This covers writes this window never observes
  // (native-proposal executions, other surfaces) and self-heals filter
  // membership drift, while the in-place array replacement preserves scroll.
  useEffect(() => {
    const revalidate = async () => {
      if (document.visibilityState !== "visible") return;
      if (orderWriteRef.current) return;
      const pages = pageRef.current;
      if (pages < 1 || questionsRef.current.length === 0) return;
      const generation = listGenerationRef.current;
      const orderWriteVersion = orderWriteVersionRef.current;
      const current = listParamsRef.current;
      const search = current.searchQuery || undefined;
      const results = await Promise.all(
        Array.from({ length: pages }, (_, index) =>
          getQuestionsList(
            index + 1,
            APP_CONSTANTS.RECORDS_PER_PAGE,
            current.filterKey,
            search,
            current.effectiveScopeFolderId,
          ),
        ),
      );
      if (generation !== listGenerationRef.current) return;
      if (orderWriteRef.current || orderWriteVersion !== orderWriteVersionRef.current) return;
      // The user paginated further while the revalidation was in flight:
      // applying the narrower window would drop freshly loaded rows.
      if (pageRef.current !== pages) return;
      const merged: Question[] = [];
      const seen = new Set<string>();
      let total: number | null = null;
      for (const result of results) {
        if (!result?.success || !Array.isArray(result.data)) return;
        if (typeof result.total === "number") total = result.total;
        for (const row of result.data as Question[]) {
          if (seen.has(row.id)) continue;
          seen.add(row.id);
          merged.push(row);
        }
      }
      const byId = new Map(merged.map((row) => [row.id, row]));
      // The revalidated window is the current truth for exactly the pages the
      // user has loaded; rows that shifted out of it (new inserts, membership
      // drift, external deletes) must not linger as stale renderings.
      setQuestions(merged);
      setFocusSequence((prev) => prev.map((row) => byId.get(row.id) ?? row));
      if (total !== null) setTotalQuestions(total);
      // The currently practiced question may sit beyond the loaded window;
      // resync it individually so the user never reads a stale answer.
      const focusRow = focusIndex != null ? focusSequenceRef.current[focusIndex] : null;
      if (focusRow && !byId.has(focusRow.id)) {
        void getQuestionById(focusRow.id).then((result) => {
          if (result?.success && result.data) patchQuestionRows(result.data as Question);
        });
      }
      void refreshQuestionStats();
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") void revalidate();
    };
    const onFocus = () => void revalidate();
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [patchQuestionRows, refreshQuestionStats, focusIndex]);

  const selectScope = useCallback((nextScope: QuestionScope) => {
    setScope(nextScope);
    setSearchAll(false);
    setSelectedIds(new Set());
  }, []);

  const openFolderHome = useCallback(() => {
    setScope({ kind: "home" });
    setSearchAll(false);
    setSelectedIds(new Set());
    setSearchTerm("");
    onFilterChange?.(undefined);
  }, [onFilterChange]);

  useLayoutEffect(() => {
    listGenerationRef.current += 1;
  }, [filterKey, effectiveScopeFolderId, searchQuery]);

  useEffect(() => {
    // Selection is meaningful only for the exact visible result set; keeping
    // hidden rows selected after a scope/filter change would inflate the batch
    // count while making those rows impossible to act on predictably.
    setSelectedIds((prev) => (prev.size === 0 ? prev : new Set()));
  }, [filterKey, effectiveScopeFolderId, searchQuery]);

  useEffect(() => {
    searchDebounceVersionRef.current += 1;
  }, [filterKey, effectiveScopeFolderId, currentScopeKey]);

  useEffect(() => {
    appliedSearchRef.current = searchQuery;
    loadQuestions(1, filterKey, searchQuery || undefined, effectiveScopeFolderId);
    refreshTagCounts(searchQuery || undefined, effectiveScopeFolderId);
    loadFolderOverview();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filterKey, effectiveScopeFolderId, currentScopeKey]);

  // Debounced search. On the folder-grid home page any criteria switch the
  // main area to a global flat result list; inside a folder the scope toggle
  // decides whether the same criteria stay local or search all questions.
  useEffect(() => {
    if (focusIndex != null || searchQuery === appliedSearchRef.current) return;

    const debounceVersion = searchDebounceVersionRef.current;
    const timer = setTimeout(() => {
      // A scope/filter change before the debounce fires already triggers its
      // own immediate reload. Do not let the stale timer become the newest
      // request afterwards and overwrite that scope's results.
      if (debounceVersion !== searchDebounceVersionRef.current) return;
      appliedSearchRef.current = searchQuery;
      loadQuestions(1, filterKey, searchQuery || undefined, effectiveScopeFolderId);
      refreshTagCounts(searchQuery || undefined, effectiveScopeFolderId);
    }, 300);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchQuery, focusIndex]);

  const onDeleteQuestion = async (questionId: string) => {
    const result = await deleteQuestion(questionId);
    toastActionResult(result, {
      success: t("questions.questionDeleted"),
      onSuccess: () => reloadQuestions(),
    });
  };

  const onEditQuestion = async (question: Question) => {
    const { data, success, message } = await getQuestionById(question.id);
    if (!success) {
      toastError(message);
      return;
    }
    setEditQuestion(data);
    setDialogOpen(true);
  };

  const addQuestionForm = () => {
    setEditQuestion(null);
    setDialogOpen(true);
  };

  const openCreateFolder = () => {
    setEditingFolder(null);
    setFolderDialogOpen(true);
  };

  const submitFolder = async (name: string) => {
    setFolderMutationPending(true);
    const result = editingFolder
      ? await renameQuestionFolder(editingFolder.id, name)
      : await createQuestionFolder(name);
    setFolderMutationPending(false);
    if (!result?.success) {
      toastError(folderActionErrorMessage(result, t, t("questions.folderSaveFailed")));
      return;
    }
    toastSuccess(editingFolder ? t("questions.folderRenamed") : t("questions.folderCreated"));
    setFolderDialogOpen(false);
    setEditingFolder(null);
    await reloadQuestions();
  };

  const confirmDeleteFolder = async () => {
    if (!deletingFolder) return;
    const deletedId = deletingFolder.id;
    const result = await deleteQuestionFolder(deletedId);
    if (!result?.success) {
      toastError(folderActionErrorMessage(result, t, t("questions.folderDeleteFailed")));
      return;
    }
    toastSuccess(t("questions.folderDeleted"));
    setDeletingFolder(null);
    if (scope.kind === "folder" && scope.id === deletedId) {
      // The scope-change effect performs the home reload. Reloading here would
      // still use the deleted folder id from the pre-state-update closure and
      // surface a spurious failure toast.
      setScope({ kind: "home" });
      return;
    }
    await reloadQuestions();
  };

  const onMoveQuestion = (question: Question) => {
    setMoveDialog({ ids: [question.id], initialFolderId: question.folderId ?? null });
  };

  const onMoveSelected = () => {
    const orderedIds = questions.map((question) => question.id).filter((id) => selectedIds.has(id));
    if (orderedIds.length > 0) setMoveDialog({ ids: orderedIds });
  };

  const submitMove = async (targetFolderId: string | null) => {
    if (!moveDialog) return;
    setMovePending(true);
    const result = await moveQuestionsToFolder(moveDialog.ids, targetFolderId);
    setMovePending(false);
    if (!result?.success) {
      toastError(folderActionErrorMessage(result, t, t("questions.moveFailed")));
      return;
    }
    toastSuccess(t("questions.moveSucceeded"));
    setMoveDialog(null);
    setSelectedIds(new Set());
    await reloadQuestions();
  };

  const canManualOrder = (scope.kind === "folder" || scope.kind === "unfiled") && !searchAll && !filterKey && !searchQuery;

  // Manual ordering is optimistic because drag feedback must feel immediate.
  // A single in-flight write and a scope generation guard prevent a failed or
  // stale response from rolling back a newer list/filter state.
  const saveReorder = useCallback(async (questionId: string, afterQuestionId: string | null) => {
    if (!canManualOrder || orderWriteRef.current || loading) return;
    orderWriteRef.current = true;
    orderWriteVersionRef.current += 1;
    setOrderMutationPending(true);
    const snapshot = questions;
    const generation = listGenerationRef.current;
    setQuestions(insertQuestionAfter(snapshot, questionId, afterQuestionId));
    try {
      const result = await reorderQuestion(baseScopeFolderId ?? null, questionId, afterQuestionId);
      if (!result?.success) {
        if (generation === listGenerationRef.current) setQuestions(snapshot);
        toastError(folderActionErrorMessage(result, t, t("questions.reorderFailed")));
      }
    } catch (error) {
      if (generation === listGenerationRef.current) setQuestions(snapshot);
      toastError(error instanceof Error ? error.message : t("questions.reorderFailed"));
    } finally {
      orderWriteRef.current = false;
      orderWriteVersionRef.current += 1;
      setOrderMutationPending(false);
    }
  }, [baseScopeFolderId, canManualOrder, loading, questions, t]);

  const reorderByKeyboard = useCallback((question: Question, direction: "up" | "down") => {
    if (!canManualOrder) return;
    const index = questions.findIndex((row) => row.id === question.id);
    if (index < 0) return;
    let afterQuestionId: string | null;
    if (direction === "up") {
      if (index === 0) return;
      afterQuestionId = index === 1 ? null : questions[index - 2].id;
    } else {
      if (index >= questions.length - 1) return;
      afterQuestionId = questions[index + 1].id;
    }
    void saveReorder(question.id, afterQuestionId);
  }, [canManualOrder, questions, saveReorder]);

  const moveQuestionByDrop = useCallback(async (questionId: string, targetFolderId: string | null) => {
    const question = questions.find((row) => row.id === questionId);
    if (!question || (question.folderId ?? null) === targetFolderId || orderWriteRef.current) return;
    orderWriteRef.current = true;
    orderWriteVersionRef.current += 1;
    setOrderMutationPending(true);
    try {
      const result = await moveQuestionsToFolder([questionId], targetFolderId);
      if (!result?.success) {
        toastError(folderActionErrorMessage(result, t, t("questions.moveFailed")));
        return;
      }
      toastSuccess(t("questions.moveSucceeded"));
      await reloadQuestions();
    } finally {
      orderWriteRef.current = false;
      orderWriteVersionRef.current += 1;
      setOrderMutationPending(false);
    }
  }, [questions, reloadQuestions, t]);

  const onSelectedChange = useCallback((questionId: string, selected: boolean) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (selected) next.add(questionId);
      else next.delete(questionId);
      return next;
    });
  }, []);

  const openFocus = useCallback((question: Question) => {
    const index = questions.findIndex((row) => row.id === question.id);
    if (index >= 0) {
      setFocusSequence(questions);
      setFocusReturnId(question.id);
      setFocusStandalone(false);
      setFocusIndex(index);
    }
  }, [questions]);

  const closeFocus = useCallback(() => {
    const returnId = focusReturnId;
    setFocusIndex(null);
    setFocusSequence([]);
    setFocusReturnId(null);
    setFocusStandalone(false);
    if (returnId) {
      window.setTimeout(() => {
        const trigger = document.querySelector<HTMLButtonElement>(
          `[data-question-id="${CSS.escape(returnId)}"] [data-testid="question-open-focus"]`,
        );
        if (trigger) trigger.focus();
        else listRegionRef.current?.focus();
      }, 0);
    }
  }, [focusReturnId]);

  const focusQuestion = focusIndex == null ? null : focusSequence[focusIndex] ?? null;
  const focusNext = useCallback(async () => {
    if (focusIndex == null || focusStandalone || loading || focusNextInFlightRef.current) return;
    focusNextInFlightRef.current = true;
    try {
      let loadedCount = focusSequence.length;
      if (focusIndex + 1 >= loadedCount && loadedCount < totalQuestions) {
        const loaded = await loadQuestions(page + 1, filterKey, searchQuery || undefined, effectiveScopeFolderId);
        const knownIds = new Set(focusSequence.map((row) => row.id));
        const appended = loaded.filter((row) => !knownIds.has(row.id));
        if (appended.length > 0) {
          setFocusSequence((current) => {
            const currentIds = new Set(current.map((row) => row.id));
            return [...current, ...appended.filter((row) => !currentIds.has(row.id))];
          });
        }
        loadedCount += appended.length;
      }
      if (focusIndex + 1 < loadedCount) setFocusIndex(focusIndex + 1);
    } finally {
      focusNextInFlightRef.current = false;
    }
  }, [effectiveScopeFolderId, filterKey, focusIndex, focusSequence, focusStandalone, loadQuestions, loading, page, searchQuery, totalQuestions]);

  const focusPrevious = useCallback(() => {
    if (focusIndex != null && focusIndex > 0) setFocusIndex(focusIndex - 1);
  }, [focusIndex]);

  const currentFolderSelectValue = baseScopeFolderId ?? null;
  async function refreshPool() {
    const tags = await getAllTags();
    if (Array.isArray(tags)) setTagPool(tags);
    else toastError(t("questions.failedToLoad"));
  }

  async function onTagsSaved(fresh?: Question) {
    const current = listParamsRef.current;
    const matches = current.filterKey === UNTAGGED_QUESTIONS
      ? !fresh?.tags.length
      : !current.filterKey || fresh?.tags.some(tag => tag.id === current.filterKey);
    if (!fresh || !matches) {
      setSelectedIds(new Set());
      await Promise.all([refreshPool(), reloadQuestions()]);
      return;
    }
    patchQuestionRows(fresh);
    await Promise.all([refreshPool(), refreshTagCounts(current.searchQuery || undefined, current.effectiveScopeFolderId)]);
    onQuestionsChanged?.();
  }

  const currentNavScope: QuestionScope = searchAll || scope.kind === "home" ? { kind: "all" } : scope;
  const selectedCount = selectedIds.size;
  const showFolderBadge = effectiveScopeFolderId === undefined;
  const activeFolder = scope.kind === "folder"
    ? folderOverview.folders.find((folder) => folder.id === scope.id) ?? null
    : null;

  return (
    <>
      <Card className="h-full">
        <ResponsiveCardHeader>
          <div className="flex items-baseline gap-2">
            <CardTitle>{t("questions.title")}</CardTitle>
            {!loading && !showFolderGrid && totalQuestions > 0 && (
              <RecordsCount
                count={questions.length}
                total={totalQuestions}
                label={t("questions.recordsLabel")}
              />
            )}
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2 sm:ml-auto">
            <SearchInput
              value={searchTerm}
              onChange={setSearchTerm}
              placeholder={t("questions.searchPlaceholder")}
            />
            <Button
              size="sm"
              variant="outline"
              className="h-8 gap-1"
              onClick={openCreateFolder}
              data-testid="new-question-folder-btn"
            >
              <FolderPlus className="h-3.5 w-3.5" />
              <span className="sr-only sm:not-sr-only sm:whitespace-nowrap">
                {t("questions.newFolder")}
              </span>
            </Button>
            <Button
              size="sm"
              variant="outline"
              className="h-8 gap-1"
              onClick={addQuestionForm}
            >
              <PlusCircle className="h-3.5 w-3.5" />
              <span className="sr-only sm:not-sr-only sm:whitespace-nowrap">
                {t("questions.newQuestion")}
              </span>
            </Button>
          </div>
        </ResponsiveCardHeader>
        <CardContent>
          <TagFilterStrip
            subtle
            className="mb-4 border-b pb-3"
            action={<QuestionTagManager
              onFilter={id => { selectScope({ kind: "all" }); setSearchTerm(""); onFilterChange?.(id); }}
              onChanged={async (source, target) => {
                setSelectedIds(new Set());
                if (source && filterKey === source && onFilterChange) {
                  onFilterChange(target);
                  await refreshPool();
                  onQuestionsChanged?.();
                } else {
                  await Promise.all([refreshPool(), reloadQuestions()]);
                }
              }}
            />}
            title={t("questions.skillTags")}
            items={[
              { id: UNTAGGED_QUESTIONS, label: t("questions.untagged"), count: untaggedCount },
              ...tagCounts.map((tag) => ({
                id: tag.id,
                label: tag.label,
                count: tag.questionCount,
              })),
            ]}
            totalCount={tagTotal}
            selectedId={filterKey}
            onSelect={(id) => onFilterChange?.(id)}
          />
          {showFolderGrid ? (
            <QuestionFolderGrid
              overview={folderOverview}
              onOpenAll={() => selectScope({ kind: "all" })}
              onOpenUnfiled={() => selectScope({ kind: "unfiled" })}
              onOpenFolder={(folderId) => selectScope({ kind: "folder", id: folderId })}
              onRenameFolder={(folder) => {
                setEditingFolder(folder);
                setFolderDialogOpen(true);
              }}
              onDeleteFolder={setDeletingFolder}
            />
          ) : (
            <QuestionOrderDndProvider
              questions={questions}
              canReorder={canManualOrder}
              onReorderQuestion={(questionId, afterQuestionId) => void saveReorder(questionId, afterQuestionId)}
              onMoveQuestionToFolder={(questionId, targetFolderId) => void moveQuestionByDrop(questionId, targetFolderId)}
            >
              <QuestionFolderNav
                overview={folderOverview}
                currentScope={currentNavScope}
                onSelect={selectScope}
                onOpenHome={openFolderHome}
              />
              {(scope.kind === "folder" || scope.kind === "unfiled") && (
                <div className="mb-3 flex items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-8 gap-1"
                    onClick={() => setSearchAll((value) => !value)}
                    data-testid="question-search-scope-toggle"
                  >
                    <Search className="h-3.5 w-3.5" />
                    {searchAll ? t("questions.searchCurrentFolder") : t("questions.searchAllQuestions")}
                  </Button>
                  <span className="text-xs text-muted-foreground">
                    {searchAll ? t("questions.searchingAllScope") : t("questions.searchingCurrentScope")}
                  </span>
                  {scope.kind === "folder" && activeFolder && (
                    <span className="ml-auto flex items-center gap-1">
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="h-8 px-2 text-xs"
                        onClick={() => {
                          setEditingFolder(activeFolder);
                          setFolderDialogOpen(true);
                        }}
                      >
                        {t("questions.renameFolder")}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="h-8 px-2 text-xs text-destructive"
                        onClick={() => setDeletingFolder(activeFolder)}
                      >
                        {t("questions.deleteFolder")}
                      </Button>
                    </span>
                  )}
                </div>
              )}
              {selectedCount > 0 && (
                <div className="mb-3 flex items-center justify-between rounded-lg border bg-accent/40 px-3 py-2" data-testid="question-batch-bar">
                  <span className="text-sm">{t("questions.selectedCount", { count: selectedCount })}</span>
                  <div className="flex gap-2">
                    <Button type="button" size="sm" variant="outline" onClick={onMoveSelected}>
                      {t("questions.moveSelected")}
                    </Button>
                    <Button type="button" size="sm" variant="ghost" onClick={() => setSelectedIds(new Set())}>
                      {t("questions.clearSelection")}
                    </Button>
                  </div>
                </div>
              )}
              {loading && questions.length === 0 && <Loading />}
              {(!loading || questions.length > 0) && (
                <div ref={listRegionRef} tabIndex={-1} className="outline-none" data-testid="question-list-container">
                  <QuestionList
                    tagEditor={{ tags: tagPool, onSaved: onTagsSaved }}
                    questions={questions}
                    onEdit={onEditQuestion}
                    onDelete={onDeleteQuestion}
                    onMove={onMoveQuestion}
                    onOpenFocus={openFocus}
                    onMoveUp={canManualOrder ? (question) => reorderByKeyboard(question, "up") : undefined}
                    onMoveDown={canManualOrder ? (question) => reorderByKeyboard(question, "down") : undefined}
                    showFolder={showFolderBadge}
                    selectedIds={selectedIds}
                    onSelectedChange={onSelectedChange}
                    dragMode={canManualOrder ? "reorder" : "move"}
                    dragDisabled={loading || orderMutationPending}
                  />
                </div>
              )}
              {!loading && questions.length < totalQuestions && (
                <div className="flex justify-center p-4">
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() =>
                      loadQuestions(page + 1, filterKey, searchQuery || undefined, effectiveScopeFolderId)
                    }
                    disabled={loading}
                  >
                    {t("questions.loadMore")}
                  </Button>
                </div>
              )}
            </QuestionOrderDndProvider>
          )}
        </CardContent>
        <CardFooter></CardFooter>
      </Card>
      <QuestionForm
        availableTags={tagPool}
        folders={folderOverview.folders}
        currentFolderId={currentFolderSelectValue}
        editQuestion={editQuestion}
        resetEditQuestion={() => setEditQuestion(null)}
        onQuestionSaved={() => { void refreshPool(); void reloadQuestions(); }}
        dialogOpen={dialogOpen}
        setDialogOpen={setDialogOpen}
      />
      <QuestionFolderDialog
        open={folderDialogOpen}
        onOpenChange={setFolderDialogOpen}
        folder={editingFolder}
        onSubmit={submitFolder}
        pending={folderMutationPending}
      />
      <DeleteQuestionFolderDialog
        folder={deletingFolder}
        open={deletingFolder != null}
        onOpenChange={(open) => {
          if (!open) setDeletingFolder(null);
        }}
        onConfirm={confirmDeleteFolder}
      />
      <MoveQuestionsDialog
        open={moveDialog != null}
        onOpenChange={(open) => {
          if (!open) setMoveDialog(null);
        }}
        folders={folderOverview.folders}
        questionCount={moveDialog?.ids.length ?? 0}
        initialFolderId={moveDialog?.initialFolderId ?? null}
        onSubmit={submitMove}
        pending={movePending}
      />
      <QuestionFocusDialog
        question={focusQuestion}
        open={focusIndex != null}
        onOpenChange={(open) => {
          if (!open) closeFocus();
        }}
        position={focusIndex ?? 0}
        total={focusStandalone ? 1 : totalQuestions}
        canPrevious={(focusIndex ?? 0) > 0}
        canNext={!focusStandalone && !loading && focusIndex != null && (focusIndex < focusSequence.length - 1 || focusSequence.length < totalQuestions)}
        onPrevious={focusPrevious}
        onNext={() => void focusNext()}
      />
    </>
  );
}

export default QuestionsContainer;
