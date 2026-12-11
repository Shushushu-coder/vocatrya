"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import {
  BriefcaseBusiness,
  ExternalLink,
  Loader2,
  Pause,
  Play,
  Plus,
  Radar,
  RefreshCw,
  Trash2,
  XCircle,
} from "lucide-react";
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
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useI18n } from "@/i18n";
import { toastError, toastInfo, toastSuccess } from "@/lib/toast";
import { cn } from "@/lib/utils";
import type { PatrolDashboardData, PatrolPostingDTO, PatrolRunSnapshot, PatrolSourceDTO } from "@/lib/patrol/service";
import {
  acceptPatrolPostingAction,
  deletePatrolSourceAction,
  dismissPatrolPostingAction,
  dismissPatrolPostingsAction,
  getPatrolDashboardData,
  setPatrolSourceEnabledAction,
} from "@/actions/patrol.actions";
import { emitPatrolBadgeRefresh } from "./PatrolNavBadge";
import { PatrolSourceDialog } from "./PatrolSourceDialog";

type StatusFilter = "NEW" | "ACCEPTED" | "DISMISSED";
const ACTIVE_RUN = new Set(["RUNNING", "CANCELLING"]);
const TERMINAL_RUN = new Set(["COMPLETED", "CANCELLED", "FAILED"]);

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}

function sourceStatusKey(source: PatrolSourceDTO, running: boolean): string {
  if (running) return "patrol.statusRunning";
  if (!source.isEnabled) return "patrol.statusPaused";
  if (source.lastRunStatus === "MANUAL_CHECK_REQUIRED") return "patrol.statusManual";
  if (source.lastErrorCode === "EMPTY_LIST") return "patrol.statusEmpty";
  if (source.lastRunStatus === "FETCH_ERROR") return "patrol.statusFetchError";
  if (source.lastRunStatus === "OK") return "patrol.statusOk";
  return "patrol.statusNever";
}

function errorText(t: (key: string) => string, message?: string, code?: string): string {
  if (code) {
    const key = `patrol.errors.${code}`;
    const translated = t(key);
    if (translated !== key) return translated;
  }
  return message ?? t("patrol.errors.generic");
}

export function PatrolDashboardClient({
  initialData,
  jobMutationsEnabled,
}: {
  initialData: PatrolDashboardData;
  jobMutationsEnabled: boolean;
}) {
  const { t, formatDateTime } = useI18n();
  const [data, setData] = useState(initialData);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("NEW");
  const [sourceFilter, setSourceFilter] = useState("all");
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editingSource, setEditingSource] = useState<PatrolSourceDTO | null>(null);
  const [run, setRun] = useState<PatrolRunSnapshot | null>(null);
  const [starting, setStarting] = useState(false);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<{ type: "delete" | "bulk"; source?: PatrolSourceDTO } | null>(null);
  const runRef = useRef<PatrolRunSnapshot | null>(null);

  const [listState, setListState] = useState<"loading" | "ready" | "failed">(initialData.sources.length ? "ready" : "loading");
  const latestLoad = useRef(0);
  const reload = useCallback(async () => {
    const request = ++latestLoad.current;
    try {
      const result = await getPatrolDashboardData();
      if (request !== latestLoad.current) return;
      if (result.success && result.data) {
        setData(result.data);
        setListState("ready");
      } else {
        setListState("failed");
      }
    } catch {
      if (request === latestLoad.current) setListState("failed");
    }
  }, []);

  const refreshRun = useCallback(async () => {
    try {
      const response = await fetch("/api/patrol/run", { cache: "no-store" });
      if (!response.ok) return;
      const body = await response.json();
      const next = body.run ?? null;
      const previous = runRef.current;
      runRef.current = next;
      setRun(next);
      if (previous && ACTIVE_RUN.has(previous.status) && next && TERMINAL_RUN.has(next.status)) {
        await reload();
        emitPatrolBadgeRefresh();
      }
    } catch {
      // Progress polling is non-blocking.
    }
  }, [reload]);

  useEffect(() => {
    void reload();
    void refreshRun();
    return () => { latestLoad.current++; };
  }, [refreshRun, reload]);

  const runStatus = run?.status;
  useEffect(() => {
    if (!runStatus || !ACTIVE_RUN.has(runStatus)) return;
    const interval = window.setInterval(() => void refreshRun(), 1_500);
    return () => window.clearInterval(interval);
  }, [runStatus, refreshRun]);

  const startRun = async (sourceId?: string) => {
    setStarting(true);
    try {
      const response = await fetch("/api/patrol/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(sourceId ? { sourceId } : {}),
      });
      const body = await response.json();
      if (!response.ok || body.success === false) {
        toastError(errorText(t, body.message, body.code));
        return;
      }
      if (body.run) {
        runRef.current = body.run;
        setRun(body.run);
      }
      toastInfo(body.reused ? t("patrol.runAlreadyRunning") : t("patrol.runStarted"));
    } catch {
      toastError(t("patrol.errors.runFailed"));
    } finally {
      setStarting(false);
    }
  };

  const cancelRun = async () => {
    await fetch("/api/patrol/run/cancel", { method: "POST" }).catch(() => null);
    await refreshRun();
  };

  const mutateAndReload = async (
    key: string,
    action: () => Promise<{ success: boolean; message?: string; code?: string }>,
    successMessage: string,
  ) => {
    setPendingId(key);
    const result = await action();
    setPendingId(null);
    if (!result.success) {
      toastError(errorText(t, result.message, result.code));
      return false;
    }
    toastSuccess(successMessage);
    await reload();
    emitPatrolBadgeRefresh();
    return true;
  };

  const latestChecked = data.sources
    .map((source) => source.lastCheckedAt)
    .filter(Boolean)
    .sort()
    .at(-1);
  const enabledCount = data.sources.filter((source) => source.isEnabled).length;
  const running = run && ACTIVE_RUN.has(run.status);
  const visiblePostings = data.postings.filter(
    (posting) => posting.status === statusFilter && (sourceFilter === "all" || posting.sourceId === sourceFilter),
  );
  const newInFilter = data.postings.filter(
    (posting) => posting.status === "NEW" && (sourceFilter === "all" || posting.sourceId === sourceFilter),
  ).length;

  const executeConfirm = async () => {
    if (!confirm) return;
    if (confirm.type === "delete" && confirm.source) {
      const ok = await mutateAndReload(
        `delete-${confirm.source.id}`,
        () => deletePatrolSourceAction(confirm.source!.id),
        t("patrol.sourceDeleted"),
      );
      if (ok) setConfirm(null);
    }
    if (confirm.type === "bulk") {
      const ok = await mutateAndReload(
        "bulk-dismiss",
        () => dismissPatrolPostingsAction(sourceFilter === "all" ? {} : { sourceId: sourceFilter }),
        t("patrol.bulkDismissed"),
      );
      if (ok) setConfirm(null);
    }
  };

  return (
    <div className="space-y-6" data-testid="patrol-page">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-2xl font-semibold">
            <Radar className="h-6 w-6" />
            {t("patrol.title")}
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            {latestChecked
              ? t("patrol.summary", { time: formatDateTime(latestChecked), count: enabledCount })
              : t("patrol.neverRun", { count: enabledCount })}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {running ? (
            <div className="flex items-center gap-2 rounded-md border px-3 py-2 text-sm" data-testid="patrol-run-progress">
              <Loader2 className="h-4 w-4 animate-spin" />
              {run.status === "CANCELLING"
                ? t("patrol.cancellingRun")
                : t("patrol.runningProgress", { completed: run.completedSources, total: run.totalSources })}
              <Button type="button" size="sm" variant="ghost" onClick={() => void cancelRun()}>
                {t("patrol.cancelRun")}
              </Button>
            </div>
          ) : null}
          <Button type="button" variant="outline" onClick={() => void startRun()} disabled={starting || running || !enabledCount}>
            {starting ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
            {t("patrol.runNow")}
          </Button>
          <Button type="button" onClick={() => { setEditingSource(null); setDialogOpen(true); }}>
            <Plus className="h-4 w-4" />
            {t("patrol.addSource")}
          </Button>
        </div>
      </div>

      <section className="space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="text-lg font-medium">{t("patrol.sourcesTitle")}</h2>
          <span className="text-sm text-muted-foreground">{t("patrol.sourceCount", { count: data.sources.length })}</span>
        </div>
        {listState === "loading" && data.sources.length === 0 ? (
          <p role="status">{t("common.loading")}</p>
        ) : listState === "failed" && data.sources.length === 0 ? (
          <Button type="button" variant="outline" onClick={() => void reload()}>{t("patrol.retryLoad")}</Button>
        ) : data.sources.length === 0 ? (
          <Card>
            <CardContent className="flex flex-col items-center gap-3 py-10 text-center">
              <Radar className="h-10 w-10 text-muted-foreground" />
              <p className="text-sm text-muted-foreground">{t("patrol.noSources")}</p>
              <Button type="button" onClick={() => { setEditingSource(null); setDialogOpen(true); }}>
                {t("patrol.createFirstSource")}
              </Button>
            </CardContent>
          </Card>
        ) : (
          <div className="grid gap-3 xl:grid-cols-2">
            {data.sources.map((source) => {
              const isSourceRunning = Boolean(running && run.runningSourceIds.includes(source.id));
              const statusKey = sourceStatusKey(source, isSourceRunning);
              return (
                <Card key={source.id} data-testid={`patrol-source-${source.id}`}>
                  <CardHeader className="pb-3">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <CardTitle className="truncate text-base">{source.companyName}</CardTitle>
                        <div className="mt-1 truncate text-xs text-muted-foreground">{hostOf(source.listUrl)}</div>
                      </div>
                      <div className="flex shrink-0 flex-wrap justify-end gap-1">
                        <Badge variant={statusKey === "patrol.statusManual" || statusKey === "patrol.statusFetchError" ? "destructive" : "secondary"}>
                          {t(statusKey)}
                        </Badge>
                        {source.newCount > 0 && <Badge>{t("patrol.newCount", { count: source.newCount })}</Badge>}
                      </div>
                    </div>
                  </CardHeader>
                  <CardContent className="space-y-3">
                    <div className="flex flex-wrap items-center gap-1.5 text-xs">
                      <Badge variant="outline">{source.matchMode === "STRICT" ? t("patrol.strictMode") : t("patrol.relatedMode")}</Badge>
                      {source.seedKeywords.map((keyword) => <Badge key={keyword} variant="secondary">{keyword}</Badge>)}
                      {source.locations.map((location) => <Badge key={location} variant="outline">{location}</Badge>)}
                    </div>
                    {source.lastErrorCode ? (
                      <p className={cn(
                        "text-xs leading-relaxed",
                        source.lastErrorCode === "EMPTY_LIST" ? "text-muted-foreground" : "text-destructive",
                      )}>
                        {errorText(t, t("patrol.errors.sourceFailed"), source.lastErrorCode)}
                      </p>
                    ) : (
                      <p className="text-xs text-muted-foreground">
                        {t("patrol.lastFound", { count: source.lastFoundTotal })}
                      </p>
                    )}
                    <div className="flex flex-wrap gap-1">
                      <Button type="button" size="sm" variant="ghost" disabled={!source.isEnabled || starting || isSourceRunning} onClick={() => void startRun(source.id)}>
                        <RefreshCw className={cn("h-3.5 w-3.5", isSourceRunning && "animate-spin")} />
                        {t("patrol.refreshSource")}
                      </Button>
                      <Button type="button" size="sm" variant="ghost" onClick={() => { setEditingSource(source); setDialogOpen(true); }}>
                        {t("common.edit")}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={pendingId === `toggle-${source.id}`}
                        onClick={() => void mutateAndReload(`toggle-${source.id}`, () => setPatrolSourceEnabledAction(source.id, !source.isEnabled), source.isEnabled ? t("patrol.sourcePaused") : t("patrol.sourceEnabled"))}
                      >
                        {source.isEnabled ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
                        {source.isEnabled ? t("patrol.pause") : t("patrol.enable")}
                      </Button>
                      <Button type="button" size="sm" variant="ghost" asChild>
                        <a href={source.listUrl} target="_blank" rel="noopener noreferrer">
                          <ExternalLink className="h-3.5 w-3.5" />
                          {t("patrol.openWebsite")}
                        </a>
                      </Button>
                      <Button type="button" size="sm" variant="ghost" className="text-destructive" onClick={() => setConfirm({ type: "delete", source })}>
                        <Trash2 className="h-3.5 w-3.5" />
                        {t("common.delete")}
                      </Button>
                    </div>
                  </CardContent>
                </Card>
              );
            })}
          </div>
        )}
      </section>

      <section className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-lg font-medium">{t("patrol.inboxTitle")}</h2>
          <div className="flex flex-wrap items-center gap-2">
            <Select value={sourceFilter} onValueChange={setSourceFilter}>
              <SelectTrigger className="w-48" data-testid="patrol-source-filter">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">{t("patrol.allSources")}</SelectItem>
                {data.sources.map((source) => <SelectItem key={source.id} value={source.id}>{source.companyName}</SelectItem>)}
              </SelectContent>
            </Select>
            {statusFilter === "NEW" && newInFilter > 0 && (
              <Button type="button" variant="outline" size="sm" onClick={() => setConfirm({ type: "bulk" })}>
                <XCircle className="h-4 w-4" />
                {t("patrol.bulkDismiss")}
              </Button>
            )}
          </div>
        </div>
        <Tabs value={statusFilter} onValueChange={(value) => setStatusFilter(value as StatusFilter)}>
          <TabsList>
            <TabsTrigger value="NEW">{t("patrol.tabNew", { count: data.counts.NEW })}</TabsTrigger>
            <TabsTrigger value="ACCEPTED">{t("patrol.tabAccepted", { count: data.counts.ACCEPTED })}</TabsTrigger>
            <TabsTrigger value="DISMISSED">{t("patrol.tabDismissed", { count: data.counts.DISMISSED })}</TabsTrigger>
          </TabsList>
        </Tabs>
        {visiblePostings.length === 0 ? (
          <Card><CardContent className="py-10 text-center text-sm text-muted-foreground">{t(`patrol.empty${statusFilter}`)}</CardContent></Card>
        ) : (
          <div className="grid gap-3">
            {visiblePostings.map((posting) => (
              <Card key={posting.id} data-testid={`patrol-posting-${posting.id}`}>
                <CardContent className="flex flex-wrap items-start justify-between gap-3 py-4">
                  <div className="min-w-0 flex-1 space-y-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="font-medium">{posting.title}</h3>
                      <Badge variant={posting.matchTier === "STRICT" ? "default" : "secondary"}>
                        {posting.matchTier === "STRICT" ? t("patrol.matchedStrict", { term: posting.matchedTerm }) : t("patrol.matchedRelated", { term: posting.matchedTerm })}
                      </Badge>
                    </div>
                    <div className="text-sm text-muted-foreground">
                      {posting.sourceCompanyName}
                      {[posting.locationText, posting.departmentText, posting.publishedText].filter(Boolean).map((text) => ` · ${text}`).join("")}
                    </div>
                    <a href={posting.postingUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-sm text-primary hover:underline">
                      {t("patrol.openPosting")}
                      <ExternalLink className="h-3.5 w-3.5" />
                    </a>
                  </div>
                  <div className="flex shrink-0 flex-wrap gap-2">
                    {posting.status === "NEW" && (
                      <>
                        <Button
                          type="button"
                          size="sm"
                          disabled={!jobMutationsEnabled || pendingId === `accept-${posting.id}`}
                          onClick={() => void mutateAndReload(`accept-${posting.id}`, () => acceptPatrolPostingAction(posting.id), t("patrol.acceptedToast"))}
                        >
                          <BriefcaseBusiness className="h-4 w-4" />
                          {t("patrol.accept")}
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={pendingId === `dismiss-${posting.id}`}
                          onClick={() => void mutateAndReload(`dismiss-${posting.id}`, () => dismissPatrolPostingAction(posting.id), t("patrol.dismissedToast"))}
                        >
                          {t("patrol.dismiss")}
                        </Button>
                      </>
                    )}
                    {posting.status === "ACCEPTED" && posting.acceptedJobOpportunityId && (
                      <Button type="button" size="sm" variant="outline" asChild>
                        <Link href={`/dashboard/myjobs/${posting.acceptedJobOpportunityId}`}>{t("patrol.viewJob")}</Link>
                      </Button>
                    )}
                  </div>
                </CardContent>
              </Card>
            ))}
          </div>
        )}
      </section>

      <PatrolSourceDialog
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        source={editingSource}
        onSaved={(saved) => {
          setData((current) => ({ ...current, sources: [saved, ...current.sources.filter((item) => item.id !== saved.id)] }));
          void reload();
          emitPatrolBadgeRefresh();
        }}
      />

      <AlertDialog open={Boolean(confirm)} onOpenChange={(open) => !open && setConfirm(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{confirm?.type === "delete" ? t("patrol.confirmDeleteTitle") : t("patrol.confirmBulkTitle")}</AlertDialogTitle>
            <AlertDialogDescription>
              {confirm?.type === "delete"
                ? t("patrol.confirmDeleteDescription", { name: confirm.source?.companyName ?? "" })
                : t("patrol.confirmBulkDescription", { count: newInFilter })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
            <AlertDialogAction onClick={(event) => { event.preventDefault(); void executeConfirm(); }}>
              {t("common.confirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
