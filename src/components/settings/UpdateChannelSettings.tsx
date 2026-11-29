"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { toastError } from "@/lib/toast";
import { useI18n, type Locale } from "@/i18n";
import { useSaveStatus } from "@/context/SaveStatusContext";

// Same fallback pattern as DesktopPreferencesSettings: until a declared key
// lands in the bundles, t() echoes the key and the paired fallback keeps
// the page readable.
function useCopy() {
  const { t, locale } = useI18n();
  return (key: string, fallback: Record<Locale, string>) => {
    const translated = t(key);
    return translated === key ? fallback[locale] : translated;
  };
}

function isUpdateState(value: unknown): value is VocatryaUpdateState {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.supported === "boolean" &&
    (v.channel === "stable" || v.channel === "rc") &&
    typeof v.currentVersion === "string"
  );
}

function UpdateChannelPanel({ bridge }: { bridge: VocatryaUpdateBridge }) {
  const copy = useCopy();
  const { t } = useI18n();
  const { begin, finish } = useSaveStatus();
  const [phase, setPhase] = useState<"loading" | "ready" | "error">("loading");
  const [channel, setChannel] = useState<VocatryaUpdateChannel>("stable");
  const [busy, setBusy] = useState(false);
  const [retrySeq, setRetrySeq] = useState(0);
  const confirmedRef = useRef<VocatryaUpdateChannel>("stable");
  const copyRef = useRef(copy);
  copyRef.current = copy;

  useEffect(() => {
    let cancelled = false;
    setPhase("loading");
    void (async () => {
      try {
        const state = await bridge.getState();
        if (cancelled) return;
        if (isUpdateState(state)) {
          confirmedRef.current = state.channel;
          setChannel(state.channel);
          setPhase("ready");
        } else {
          setPhase("error");
        }
      } catch {
        if (!cancelled) setPhase("error");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [bridge, retrySeq]);

  // The write resolves to the authoritative snapshot: a rejected write or
  // an echo that disagrees rolls the switch back to the confirmed channel.
  const handleToggle = useCallback(
    async (rcEnabled: boolean) => {
      const intent: VocatryaUpdateChannel = rcEnabled ? "rc" : "stable";
      if (intent === channel || busy) return;
      setBusy(true);
      setChannel(intent);
      const seq = begin();
      let persisted = false;
      try {
        const next = await bridge.setChannel(intent);
        persisted = isUpdateState(next) && next.channel === intent;
        if (isUpdateState(next)) {
          confirmedRef.current = next.channel;
          setChannel(next.channel);
        }
      } catch {
        persisted = false;
      }
      if (!persisted) {
        setChannel(confirmedRef.current);
        toastError(
          copyRef.current("settings.update.channelSaveFailed", {
            "zh-CN": "更新通道偏好保存失败。",
            en: "Failed to save the update channel preference.",
          }),
        );
      }
      finish(seq, persisted);
      setBusy(false);
    },
    [begin, bridge, busy, channel, finish],
  );

  if (phase === "loading") {
    return (
      <div
        className="flex items-center gap-2"
        data-testid="update-channel-loading"
      >
        <Loader2 className="h-4 w-4 animate-spin" />
        <span>{t("settings.loadingSettings")}</span>
      </div>
    );
  }

  if (phase === "error") {
    return (
      <div
        className="flex items-center gap-2"
        data-testid="update-channel-error"
      >
        <p className="text-sm text-muted-foreground break-words">
          {copy("settings.update.channelLoadFailed", {
            "zh-CN": "无法读取更新通道的实际状态。",
            en: "Could not read the update channel's actual state.",
          })}
        </p>
        <Button
          variant="outline"
          size="sm"
          data-testid="update-channel-retry"
          onClick={() => setRetrySeq((n) => n + 1)}
        >
          {t("common.retry")}
        </Button>
      </div>
    );
  }

  return (
    <div
      className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1 py-3"
      data-testid="update-channel"
    >
      <div className="min-w-0 flex-1 basis-56">
        <div className="text-sm font-medium leading-none break-words">
          {copy("settings.update.rcTitle", {
            "zh-CN": "接收内测版（RC）",
            en: "Receive RC builds",
          })}
        </div>
        <p className="mt-1 text-sm text-muted-foreground break-words">
          {copy("settings.update.rcDescription", {
            "zh-CN":
              "开启后版本检查同时覆盖预发布版本；关闭时仅检查正式版。下载仍走 GitHub Release 强制校验。",
            en: "When on, update checks include prereleases; when off, only stable releases are checked. Downloads still verify against the GitHub release manifest.",
          })}
        </p>
      </div>
      <div className="shrink-0">
        <Switch
          checked={channel === "rc"}
          disabled={busy}
          onCheckedChange={(enabled) => void handleToggle(enabled)}
          aria-label={copy("settings.update.rcTitle", {
            "zh-CN": "接收内测版（RC）",
            en: "Receive RC builds",
          })}
          data-testid="update-channel-switch"
        />
      </div>
    </div>
  );
}

// The channel preference is a device-scope file owned by the desktop main
// process. A browser session gets an honest availability statement, never
// a fake switch; inside the shell the toggle works on dev and installed
// builds alike — the file exists either way, execution is what
// packaged-only gating covers.
export default function UpdateChannelSettings() {
  const copy = useCopy();
  const [bridge, setBridge] = useState<
    VocatryaUpdateBridge | null | undefined
  >(undefined);

  useEffect(() => {
    const candidate = window.vocatryaUpdate;
    setBridge(
      candidate &&
        typeof candidate.getState === "function" &&
        typeof candidate.setChannel === "function"
        ? candidate
        : null,
    );
  }, []);

  if (bridge === undefined) return null;

  return (
    <section className="space-y-2 border-t pt-4" data-testid="update-channel-section">
      {bridge === null ? (
        <div
          className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1 py-3"
          data-testid="update-channel-unavailable"
        >
          <p className="min-w-0 flex-1 basis-56 text-sm text-muted-foreground break-words">
            {copy("settings.update.channelUnavailable", {
              "zh-CN":
                "更新通道偏好保存在本机，只能在 Vocatrya 桌面应用内读取和修改；浏览器会话无法访问。",
              en: "The update channel preference lives on this device and can only be read or changed inside the Vocatrya desktop app; a browser session cannot reach it.",
            })}
          </p>
          <div className="shrink-0">
            <Badge variant="outline">
              {copy("settings.capabilityDesktopOnly", {
                "zh-CN": "仅桌面应用",
                en: "Desktop app only",
              })}
            </Badge>
          </div>
        </div>
      ) : (
        <UpdateChannelPanel bridge={bridge} />
      )}
    </section>
  );
}
