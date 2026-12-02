"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowUpRight,
  Download,
  Loader2,
  RefreshCw,
  ShieldAlert,
  X,
} from "lucide-react";

import { useI18n } from "@/i18n";
import { APP_CONSTANTS } from "@/lib/constants";
import { toastError, toastInfo } from "@/lib/toast";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { isDesktopShell } from "@/components/desktop/desktopShell";
import type { AppVersionInfo, ReleaseNotesInfo } from "@/models/version.model";

// The version check must never block startup or paint — it fires on a short
// post-mount delay and every failure degrades to "check failed" text.
const CHECK_DELAY_MS = 1_200;

interface ActivitySnapshot {
  activeConversations: number;
  activeTasks: number;
  busy: boolean;
}

type VersionCheckInfo = AppVersionInfo & { checkFailed?: boolean };

const RELEASE_NOTE_SECTIONS = new Set(["zh-CN", "en"]);

function extractReleaseNotesSection(source: string, locale: string): string | null {
  if (typeof source !== "string") return null;
  const sections = new Map<string, string[]>();
  let collecting: string[] | null = null;
  for (const line of source.replace(/\r\n?/g, "\n").split("\n")) {
    const heading = line.match(/^##\s+(.+?)\s*$/);
    if (heading) {
      collecting = RELEASE_NOTE_SECTIONS.has(heading[1]) ? [] : null;
      if (collecting) sections.set(heading[1], collecting);
      continue;
    }
    collecting?.push(line);
  }
  const picked =
    sections.get(locale) ?? sections.get("zh-CN") ?? sections.get("en");
  const text = picked?.join("\n").trim();
  return text ? text : null;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 MB";
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function VersionUpdateEntry({
  className,
  checkDelayMs = CHECK_DELAY_MS,
  webOnly = false,
}: {
  className?: string;
  // Injection seam for tests; production always uses the deferred check.
  checkDelayMs?: number;
  // When true, suppress mounting/effects inside the Electron desktop shell so
  // the CSS-hidden header fallback never duplicates IPC calls or toasts
  // alongside TitleBarActions.
  webOnly?: boolean;
}) {
  const { t, locale } = useI18n();
  // Both probes wait for mount: SSR and the first client paint stay
  // identical, then the real host decides what the entry can do.
  const [desktop, setDesktop] = useState(false);
  const [bridge, setBridge] = useState<VocatryaUpdateBridge | null>(null);
  const [updateState, setUpdateState] = useState<VocatryaUpdateState | null>(null);
  const [versionInfo, setVersionInfo] = useState<VersionCheckInfo | null>(null);
  const [checkFailed, setCheckFailed] = useState(false);
  const [checking, setChecking] = useState(false);
  const [notes, setNotes] = useState<ReleaseNotesInfo | null>(null);
  const [open, setOpen] = useState(false);
  const [activity, setActivity] = useState<ActivitySnapshot | null>(null);
  const [activityCheckFailed, setActivityCheckFailed] = useState(false);
  const [checkingActivity, setCheckingActivity] = useState(false);
  const [installRequested, setInstallRequested] = useState(false);
  const [installError, setInstallError] = useState<string | null>(null);
  const notesFetchedForRef = useRef<string | null>(null);
  const notesForceRef = useRef(false);
  const [notesRefreshSeq, setNotesRefreshSeq] = useState(0);
  const prevOpenRef = useRef(false);
  const notifiedTagRef = useRef<string | null>(null);
  const notifiedInstallFailureRef = useRef<number | null>(null);

  const suppressed = webOnly && desktop;

  const channel: VocatryaUpdateChannel =
    updateState?.channel === "rc" ? "rc" : "stable";
  const channelRef = useRef(channel);
  channelRef.current = channel;

  const usesMainProcessCheck = Boolean(
    bridge && typeof bridge.checkForUpdate === "function",
  );
  const mainCheck = updateState?.check ?? null;
  const mainVersionInfo: VersionCheckInfo | null =
    usesMainProcessCheck && updateState && mainCheck
      ? {
          current: updateState.currentVersion,
          latest: mainCheck.latestTag,
          updateAvailable: mainCheck.updateAvailable === true,
          releaseUrl: mainCheck.releaseUrl,
          checkFailed: mainCheck.status === "error",
        }
      : null;
  const effectiveVersionInfo = usesMainProcessCheck ? mainVersionInfo : versionInfo;
  const effectiveCheckFailed = usesMainProcessCheck
    ? checkFailed || mainCheck?.status === "error"
    : checkFailed || versionInfo?.checkFailed === true;
  const effectiveChecking =
    checking ||
    (usesMainProcessCheck &&
      (mainCheck?.status === "checking" ||
        (!checkFailed && (!mainCheck || mainCheck.status === "idle"))));

  const queueForcedNotesRefresh = useCallback(() => {
    notesForceRef.current = true;
    notesFetchedForRef.current = null;
    setNotesRefreshSeq((value) => value + 1);
  }, []);

  const runWebCheck = useCallback(
    async ({ force = false }: { force?: boolean } = {}) => {
      if (force) queueForcedNotesRefresh();
      setChecking(true);
      try {
        const res = await fetch(
          `/api/version?channel=${channelRef.current}${force ? "&force=1" : ""}`,
        );
        if (!res.ok) throw new Error(`status ${res.status}`);
        const data = (await res.json()) as VersionCheckInfo;
        setVersionInfo(data);
        setCheckFailed(data.checkFailed === true);
      } catch {
        setCheckFailed(true);
      } finally {
        setChecking(false);
      }
    },
    [queueForcedNotesRefresh],
  );

  const runCheck = useCallback(
    async ({ automatic = false, force = false }: { automatic?: boolean; force?: boolean } = {}) => {
      if (bridge && typeof bridge.checkForUpdate === "function") {
        setChecking(true);
        try {
          const options = force ? { force: true } : automatic ? { automatic: true } : {};
          const result = await bridge.checkForUpdate(options);
          if (result?.state) {
            setUpdateState(result.state);
            setCheckFailed(false);
          } else {
            setCheckFailed(true);
          }
        } catch {
          setCheckFailed(true);
        } finally {
          setChecking(false);
        }
        return;
      }
      await runWebCheck({ force });
    },
    [bridge, runWebCheck],
  );

  // Host probe + live update-state subscription.
  useEffect(() => {
    const inDesktop = isDesktopShell();
    setDesktop(inDesktop);
    if (webOnly && inDesktop) return;
    const candidate = window.vocatryaUpdate;
    if (!candidate || typeof candidate.getState !== "function") return;
    setBridge(candidate);
    let cancelled = false;
    candidate
      .getState()
      .then((state) => {
        if (!cancelled) setUpdateState(state);
      })
      .catch(() => {});
    const unsubscribe =
      typeof candidate.onProgress === "function"
        ? candidate.onProgress((state) => setUpdateState(state))
        : undefined;
    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, [webOnly]);

  // Delayed first check — and an immediate re-check whenever the channel
  // changes (the RC toggle in Settings → About writes through the same
  // bridge, and the pushed snapshot re-runs this effect).
  useEffect(() => {
    if (webOnly && isDesktopShell()) return;
    const timer = setTimeout(() => void runCheck({ automatic: true }), checkDelayMs);
    return () => clearTimeout(timer);
  }, [runCheck, channel, checkDelayMs, webOnly]);

  // Opening the popover triggers an automatic check if stale or previously
  // failed; the main process reuses a fresh (<10 min) check without hitting
  // GitHub again.
  useEffect(() => {
    const justOpened = open && !prevOpenRef.current;
    prevOpenRef.current = open;
    if (!justOpened || suppressed) return;
    if (bridge && typeof bridge.checkForUpdate === "function") {
      if (!checking && mainCheck?.status !== "checking") {
        void runCheck({ automatic: true });
      }
      return;
    }
    if (effectiveCheckFailed && !checking) {
      void runCheck({ automatic: true });
    }
  }, [open, suppressed, bridge, checking, mainCheck?.status, effectiveCheckFailed, runCheck]);

  // Release notes load lazily — only when the popover opens and only once
  // per (channel, latest-tag) pair.
  useEffect(() => {
    if (!open || usesMainProcessCheck) return;
    if (checking && notesForceRef.current) return;
    const tag = effectiveVersionInfo?.latest ?? "";
    const key = `${channel}:${tag}:${locale}`;
    if (notesFetchedForRef.current === key) return;
    notesFetchedForRef.current = key;
    const force = notesForceRef.current;
    notesForceRef.current = false;
    let cancelled = false;
    fetch(`/api/release-notes?channel=${channel}${force ? "&force=1" : ""}`)
      .then((res) => (res.ok ? res.json() : null))
      .then((data: ReleaseNotesInfo | null) => {
        if (!cancelled && data) setNotes(data);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [open, usesMainProcessCheck, checking, channel, effectiveVersionInfo?.latest, locale, notesRefreshSeq]);

  const startDownload = useCallback(async () => {
    if (!bridge) return;
    setInstallError(null);
    try {
      const result = await bridge.startDownload();
      // Pipeline failures also arrive as error-phase snapshots; a refusal
      // before the pipeline starts (not supported / busy) has none — the
      // invoke result is the only surface it gets.
      if (result && result.ok === false) {
        setInstallError(result.code ?? "DOWNLOAD_FAILED");
      }
    } catch {
      setInstallError("DOWNLOAD_FAILED");
    }
  }, [bridge]);

  const cancelDownload = useCallback(async () => {
    if (!bridge) return;
    try {
      await bridge.cancelDownload();
    } catch {
      // Cancel is best-effort; state stays authoritative via snapshots.
    }
  }, [bridge]);

  const doInstall = useCallback(async () => {
    if (!bridge) return;
    setInstallRequested(true);
    setInstallError(null);
    try {
      const result = await bridge.install();
      if (result && result.ok === false) {
        setInstallRequested(false);
        setInstallError(result.code ?? "INSTALL_FAILED");
      }
      // On success the app is already draining through the quit
      // coordinator — the installing snapshot carries the UI forward.
    } catch {
      setInstallRequested(false);
      setInstallError("INSTALL_FAILED");
    }
  }, [bridge]);

  // Before the verified installer takes over, check for in-flight AI
  // streams and running HarnessTasks. A failed probe is stated honestly —
  // never silently treated as "nothing running".
  const requestInstall = useCallback(async () => {
    if (checkingActivity || installRequested) return;
    setCheckingActivity(true);
    setInstallError(null);
    try {
      const res = await fetch("/api/system/activity");
      if (!res.ok) throw new Error(`status ${res.status}`);
      const snapshot = (await res.json()) as ActivitySnapshot;
      if (snapshot.busy) {
        setActivity(snapshot);
        setActivityCheckFailed(false);
        setCheckingActivity(false);
        return;
      }
    } catch {
      setActivity(null);
      setActivityCheckFailed(true);
      setCheckingActivity(false);
      return;
    }
    setCheckingActivity(false);
    setInstallRequested(true);
    void doInstall();
  }, [checkingActivity, installRequested, doInstall]);

  const operation = updateState?.operation ?? null;
  const phase = operation?.phase ?? null;
  const supported = bridge !== null && updateState?.supported === true;
  const updateAvailable = effectiveVersionInfo?.updateAvailable === true;
  const releasePageUrl =
    effectiveVersionInfo?.releaseUrl ??
    `https://github.com/${APP_CONSTANTS.GITHUB_REPO}/releases/latest`;

  const capsuleVersion =
    effectiveVersionInfo?.current ?? updateState?.currentVersion ?? "…";
  const dot = updateAvailable && phase !== "installing" && !installRequested;
  const mainLatestNotes =
    usesMainProcessCheck && mainCheck?.updateAvailable && mainCheck.latestVersion
      ? {
          version: mainCheck.latestVersion,
          notes: mainCheck.releaseNotesBody
            ? extractReleaseNotesSection(mainCheck.releaseNotesBody, locale)
            : null,
          url: mainCheck.releaseUrl,
        }
      : null;
  const expectedLatestVersion = effectiveVersionInfo?.latest?.replace(/^v/, "") ?? null;
  const webLatestNotes =
    !usesMainProcessCheck && notes?.latest && notes.latest.version === expectedLatestVersion
      ? notes.latest
      : null;
  const latestNotes = usesMainProcessCheck ? mainLatestNotes : webLatestNotes;

  const received = operation?.receivedBytes ?? null;
  const total = operation?.totalBytes ?? null;
  const progressText =
    received !== null
      ? total
        ? `${formatBytes(received)} / ${formatBytes(total)}`
        : formatBytes(received)
      : null;
  const progressPercent =
    received !== null && total ? Math.min(100, Math.round((received / total) * 100)) : null;

  const showBusyConfirm = activity !== null || activityCheckFailed;

  // Surface one-time, non-intrusive notifications when a newer release is
  // detected in the background or when the previous install exited non-zero.
  useEffect(() => {
    if (suppressed) return;
    const latestTag = effectiveVersionInfo?.latest ?? null;
    if (
      updateAvailable &&
      latestTag &&
      !open &&
      phase !== "installing" &&
      !installRequested &&
      notifiedTagRef.current !== latestTag
    ) {
      notifiedTagRef.current = latestTag;
      toastInfo(t("settings.update.availableNotice", { version: latestTag }), undefined, {
        action: {
          label: t("settings.update.viewUpdate"),
          onClick: () => setOpen(true),
        },
      });
    }
  }, [suppressed, updateAvailable, effectiveVersionInfo?.latest, open, phase, installRequested, t]);

  useEffect(() => {
    if (suppressed) return;
    const exitCode = updateState?.lastInstall?.exitCode;
    if (
      typeof exitCode === "number" &&
      exitCode !== 0 &&
      notifiedInstallFailureRef.current !== exitCode
    ) {
      notifiedInstallFailureRef.current = exitCode;
      toastError(t("settings.update.installFailed", { code: exitCode }), undefined, {
        action: {
          label: t("settings.update.viewUpdate"),
          onClick: () => setOpen(true),
        },
      });
    }
  }, [suppressed, updateState?.lastInstall?.exitCode, t]);

  if (suppressed) return null;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-testid="version-capsule"
          aria-label={t("settings.update.capsule", { version: capsuleVersion })}
          className={cn(
            "relative inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground",
            dot && "text-primary hover:text-primary",
            className,
          )}
        >
          <span className="font-medium tabular-nums">v{capsuleVersion}</span>
          {dot ? (
            <span
              data-testid="version-dot"
              className="absolute -right-0.5 -top-0.5 h-2 w-2 rounded-full bg-primary"
              aria-label={t("nav.updateAvailable")}
            />
          ) : null}
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        className="w-80"
        data-testid="update-popover"
      >
        <div className="space-y-3">
          <div className="space-y-1">
            <p className="text-sm font-medium leading-none">
              {t("settings.update.title")}
            </p>
            <div className="flex items-center justify-between text-xs text-muted-foreground">
              <span>
                {t("settings.update.currentVersion", {
                  version: effectiveVersionInfo?.current ?? capsuleVersion,
                })}
              </span>
              <span data-testid="update-latest">
                {effectiveVersionInfo?.latest
                  ? t("settings.update.latestVersion", {
                      version: effectiveVersionInfo.latest,
                    })
                  : "—"}
              </span>
            </div>
          </div>

          <div className="text-sm" data-testid="update-status">
            {effectiveChecking ? (
              <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
                {t("settings.update.checking")}
              </span>
            ) : effectiveCheckFailed ? (
              <span className="text-muted-foreground">
                {t("settings.update.checkFailed")}
              </span>
            ) : updateAvailable ? (
              <span className="font-medium">
                {t("settings.update.available")}
              </span>
            ) : effectiveVersionInfo ? (
              <span className="text-muted-foreground">
                {t("settings.update.upToDate")}
              </span>
            ) : (
              <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
                {t("settings.update.checking")}
              </span>
            )}
          </div>

          {updateAvailable && latestNotes ? (
            <div className="max-h-32 overflow-y-auto rounded-md bg-muted/50 p-2 text-xs text-muted-foreground whitespace-pre-wrap" data-testid="update-notes">
              {latestNotes.notes ?? t("settings.update.notesUnavailable")}
            </div>
          ) : null}

          {phase === "downloading" ? (
            <div className="space-y-1.5" data-testid="update-progress">
              <div className="flex items-center justify-between text-xs text-muted-foreground">
                <span>{t("settings.update.downloading")}</span>
                <span className="tabular-nums">
                  {progressPercent !== null
                    ? `${progressPercent}%`
                    : (progressText ?? "")}
                </span>
              </div>
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                <div
                  className="h-full rounded-full bg-primary transition-all"
                  style={{
                    width: progressPercent !== null ? `${progressPercent}%` : "20%",
                  }}
                />
              </div>
            </div>
          ) : null}

          {phase === "resolving" ? (
            <p
              className="inline-flex items-center gap-1.5 text-xs text-muted-foreground"
              data-testid="update-resolving"
            >
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
              {t("settings.update.resolving")}
            </p>
          ) : null}

          {phase === "verifying" ? (
            <p
              className="inline-flex items-center gap-1.5 text-xs text-muted-foreground"
              data-testid="update-verifying"
            >
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
              {t("settings.update.verifying")}
            </p>
          ) : null}

          {phase === "ready" ? (
            <p className="text-xs font-medium" data-testid="update-ready">
              {t("settings.update.ready")}
            </p>
          ) : null}

          {phase === "installing" || installRequested ? (
            <p
              className="inline-flex items-center gap-1.5 text-xs text-muted-foreground"
              data-testid="update-installing"
            >
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
              {t("settings.update.installing")}
            </p>
          ) : null}

          {phase === "error" && operation?.error ? (
            <p className="text-xs text-destructive" data-testid="update-error">
              {t("settings.update.failed", { code: operation.error.code })}
            </p>
          ) : installError ? (
            <p className="text-xs text-destructive" data-testid="update-error">
              {t("settings.update.failed", { code: installError })}
            </p>
          ) : null}

          {phase === "cancelled" ? (
            <p className="text-xs text-muted-foreground" data-testid="update-cancelled">
              {t("settings.update.cancelled")}
            </p>
          ) : null}

          {updateState?.lastInstall && updateState.lastInstall.exitCode !== 0 ? (
            <p className="text-xs text-destructive" data-testid="update-install-failed">
              {t("settings.update.installFailed", {
                code: updateState.lastInstall.exitCode,
              })}
            </p>
          ) : null}

          {!supported ? (
            <p
              className="text-xs text-muted-foreground"
              data-testid="update-desktop-only"
            >
              {desktop
                ? t("settings.update.desktopOnlyDev")
                : t("settings.update.desktopOnly")}
            </p>
          ) : null}

          {showBusyConfirm ? (
            <div
              className="space-y-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-2"
              data-testid="update-busy-confirm"
            >
              <p className="inline-flex items-start gap-1.5 text-xs">
                <ShieldAlert
                  className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600"
                  aria-hidden
                />
                <span>
                  {activity?.busy
                    ? t("settings.update.busyDescription", {
                        conversations: activity.activeConversations,
                        tasks: activity.activeTasks,
                      })
                    : t("settings.update.busyUnknown")}
                </span>
              </p>
              <div className="flex items-center justify-end gap-2">
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-7 text-xs"
                  data-testid="update-busy-wait"
                  onClick={() => {
                    setActivity(null);
                    setActivityCheckFailed(false);
                  }}
                >
                  {t("settings.update.wait")}
                </Button>
                <Button
                  size="sm"
                  className="h-7 text-xs"
                  data-testid="update-busy-proceed"
                  onClick={() => {
                    setActivity(null);
                    setActivityCheckFailed(false);
                    void doInstall();
                  }}
                >
                  {t("settings.update.confirmRestart")}
                </Button>
              </div>
            </div>
          ) : null}

          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="ghost"
              className="h-7 gap-1 px-2 text-xs"
              data-testid="update-recheck"
              disabled={effectiveChecking}
              onClick={() => void runCheck({ force: true })}
            >
              <RefreshCw
                className={cn("h-3.5 w-3.5", effectiveChecking && "animate-spin")}
                aria-hidden
              />
              {t("settings.update.recheck")}
            </Button>
            <a
              href={releasePageUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              data-testid="update-download-link"
            >
              <ArrowUpRight className="h-3.5 w-3.5" aria-hidden />
              {t("settings.update.openDownloadPage")}
            </a>
          </div>

          {supported && !showBusyConfirm && phase !== "installing" && !installRequested ? (
            <div className="flex flex-wrap items-center gap-2">
              {phase === "downloading" || phase === "resolving" ? (
                <Button
                  size="sm"
                  variant="outline"
                  className="h-7 gap-1 text-xs"
                  data-testid="update-cancel"
                  onClick={() => void cancelDownload()}
                >
                  <X className="h-3.5 w-3.5" aria-hidden />
                  {t("settings.update.cancel")}
                </Button>
              ) : phase === "ready" ? (
                <Button
                  size="sm"
                  className="h-7 gap-1 text-xs"
                  data-testid="update-install"
                  disabled={checkingActivity}
                  onClick={() => void requestInstall()}
                >
                  {checkingActivity ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
                  ) : (
                    <Download className="h-3.5 w-3.5" aria-hidden />
                  )}
                  {t("settings.update.install")}
                </Button>
              ) : updateAvailable || phase === "error" || phase === "cancelled" ? (
                <Button
                  size="sm"
                  className="h-7 gap-1 text-xs"
                  data-testid="update-now"
                  onClick={() => void startDownload()}
                >
                  <Download className="h-3.5 w-3.5" aria-hidden />
                  {phase === "error"
                    ? t("settings.update.retry")
                    : t("settings.update.updateNow")}
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>
      </PopoverContent>
    </Popover>
  );
}

export default VersionUpdateEntry;
