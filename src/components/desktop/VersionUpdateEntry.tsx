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

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 MB";
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function VersionUpdateEntry({
  className,
  checkDelayMs = CHECK_DELAY_MS,
}: {
  className?: string;
  // Injection seam for tests; production always uses the deferred check.
  checkDelayMs?: number;
}) {
  const { t } = useI18n();
  // Both probes wait for mount: SSR and the first client paint stay
  // identical, then the real host decides what the entry can do.
  const [desktop, setDesktop] = useState(false);
  const [bridge, setBridge] = useState<VocatryaUpdateBridge | null>(null);
  const [updateState, setUpdateState] = useState<VocatryaUpdateState | null>(null);
  const [versionInfo, setVersionInfo] = useState<AppVersionInfo | null>(null);
  const [checkFailed, setCheckFailed] = useState(false);
  const [checking, setChecking] = useState(false);
  const [notes, setNotes] = useState<ReleaseNotesInfo | null>(null);
  const [open, setOpen] = useState(false);
  const [activity, setActivity] = useState<ActivitySnapshot | null>(null);
  const [activityCheckFailed, setActivityCheckFailed] = useState(false);
  const [installRequested, setInstallRequested] = useState(false);
  const [installError, setInstallError] = useState<string | null>(null);
  const notesFetchedForRef = useRef<string | null>(null);

  const channel: VocatryaUpdateChannel =
    updateState?.channel === "rc" ? "rc" : "stable";
  const channelRef = useRef(channel);
  channelRef.current = channel;

  const recheck = useCallback(async () => {
    setChecking(true);
    try {
      const res = await fetch(`/api/version?channel=${channelRef.current}`);
      if (!res.ok) throw new Error(`status ${res.status}`);
      const data = (await res.json()) as AppVersionInfo;
      setVersionInfo(data);
      setCheckFailed(false);
    } catch {
      setCheckFailed(true);
    } finally {
      setChecking(false);
    }
  }, []);

  // Host probe + live update-state subscription.
  useEffect(() => {
    setDesktop(isDesktopShell());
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
  }, []);

  // Delayed first check — and an immediate re-check whenever the channel
  // changes (the RC toggle in Settings → About writes through the same
  // bridge, and the pushed snapshot re-runs this effect).
  useEffect(() => {
    const timer = setTimeout(() => void recheck(), checkDelayMs);
    return () => clearTimeout(timer);
  }, [recheck, channel, checkDelayMs]);

  // Release notes load lazily — only when the popover opens and only once
  // per (channel, latest-tag) pair.
  useEffect(() => {
    if (!open) return;
    const tag = versionInfo?.latest ?? "";
    const key = `${channel}:${tag}`;
    if (notesFetchedForRef.current === key) return;
    notesFetchedForRef.current = key;
    let cancelled = false;
    fetch(`/api/release-notes?channel=${channel}`)
      .then((res) => (res.ok ? res.json() : null))
      .then((data: ReleaseNotesInfo | null) => {
        if (!cancelled && data) setNotes(data);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [open, channel, versionInfo?.latest]);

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
    try {
      const res = await fetch("/api/system/activity");
      if (!res.ok) throw new Error(`status ${res.status}`);
      const snapshot = (await res.json()) as ActivitySnapshot;
      if (snapshot.busy) {
        setActivity(snapshot);
        setActivityCheckFailed(false);
        return;
      }
    } catch {
      setActivity(null);
      setActivityCheckFailed(true);
      return;
    }
    setInstallRequested(true);
    void doInstall();
  }, [doInstall]);

  const operation = updateState?.operation ?? null;
  const phase = operation?.phase ?? null;
  const supported = bridge !== null && updateState?.supported === true;
  const updateAvailable = versionInfo?.updateAvailable === true;
  const releasePageUrl =
    versionInfo?.releaseUrl ??
    `https://github.com/${APP_CONSTANTS.GITHUB_REPO}/releases/latest`;

  const capsuleVersion =
    versionInfo?.current ?? updateState?.currentVersion ?? "…";
  const dot = updateAvailable && phase !== "installing" && !installRequested;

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

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-testid="version-capsule"
          aria-label={t("settings.update.capsule", { version: capsuleVersion })}
          className={cn(
            "relative inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground",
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
                  version: versionInfo?.current ?? capsuleVersion,
                })}
              </span>
              <span data-testid="update-latest">
                {versionInfo?.latest
                  ? t("settings.update.latestVersion", {
                      version: versionInfo.latest,
                    })
                  : "—"}
              </span>
            </div>
          </div>

          <div className="text-sm" data-testid="update-status">
            {checkFailed ? (
              <span className="text-muted-foreground">
                {t("settings.update.checkFailed")}
              </span>
            ) : updateAvailable ? (
              <span className="font-medium">
                {t("settings.update.available")}
              </span>
            ) : versionInfo ? (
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

          {updateAvailable && notes?.latest ? (
            <div className="max-h-32 overflow-y-auto rounded-md bg-muted/50 p-2 text-xs text-muted-foreground whitespace-pre-wrap" data-testid="update-notes">
              {notes.latest.notes ?? t("settings.update.notesUnavailable")}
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
              disabled={checking}
              onClick={() => void recheck()}
            >
              <RefreshCw
                className={cn("h-3.5 w-3.5", checking && "animate-spin")}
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
                  onClick={() => void requestInstall()}
                >
                  <Download className="h-3.5 w-3.5" aria-hidden />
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
