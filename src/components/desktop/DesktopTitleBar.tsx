"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { ArrowLeft, ArrowRight, Keyboard } from "lucide-react";

import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { isDesktopShell } from "@/components/desktop/desktopShell";
import { KeyCombo } from "@/components/shortcuts/KeyCombo";
import { useI18n } from "@/i18n";
import { comboToDisplayKeys } from "@/lib/shortcuts/combos";
import { useShortcutSnapshot } from "@/lib/shortcuts/bindings";
import {
  WINDOW_ACTION_IDS,
  WINDOW_ACTION_LABEL_KEYS,
} from "@/lib/shortcuts/registry";
import { useWindowShortcut } from "@/lib/shortcuts/useWindowShortcut";
import { cn } from "@/lib/utils";

// Minimal local view of the Chromium Navigation API. The desktop shell is
// Electron-only (window.vocatryaWindow is exposed by preload.js), where this
// API is always present; the guards keep jsdom tests and any future
// non-Electron host safe.
interface AppNavigation {
  readonly canGoBack: boolean;
  readonly canGoForward: boolean;
  back(): void;
  forward(): void;
  addEventListener(type: "currententrychange", listener: () => void): void;
  removeEventListener(type: "currententrychange", listener: () => void): void;
}

function appNavigation(): AppNavigation | null {
  if (typeof window === "undefined") return null;
  const nav = (window as unknown as { navigation?: Partial<AppNavigation> })
    .navigation;
  if (
    !nav ||
    typeof nav.back !== "function" ||
    typeof nav.addEventListener !== "function"
  ) {
    return null;
  }
  return nav as AppNavigation;
}

// Back/forward state comes from window.navigation so it stays correct across
// reloads, direct URL entry, and auth redirects — the real session-history
// stack, not a renderer-side mirror that drifts.
function useNavHistory() {
  const [state, setState] = useState({ canBack: false, canForward: false });

  useEffect(() => {
    if (!isDesktopShell()) return;
    const nav = appNavigation();
    if (!nav) return;
    const update = () =>
      setState({ canBack: !!nav.canGoBack, canForward: !!nav.canGoForward });
    update();
    nav.addEventListener("currententrychange", update);
    return () => nav.removeEventListener("currententrychange", update);
  }, []);

  const back = useCallback(() => {
    appNavigation()?.back();
  }, []);
  const forward = useCallback(() => {
    appNavigation()?.forward();
  }, []);

  return { ...state, back, forward };
}

const NAV_BUTTON_CLASS =
  "flex h-7 w-7 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40";

// window.navigation performs the history jump itself, so the same handler can
// serve the registry-bound combos and the on-bar buttons without touching
// router state. The actions' isComposing guard keeps IME sessions untouched;
// the desktopOnly scope keeps the binding inert in a plain browser.
function useHistoryShortcuts() {
  useWindowShortcut("historyBack", (e) => {
    const nav = appNavigation();
    if (nav?.canGoBack) {
      e.preventDefault();
      nav.back();
    }
  });
  useWindowShortcut("historyForward", (e) => {
    const nav = appNavigation();
    if (nav?.canGoForward) {
      e.preventDefault();
      nav.forward();
    }
  });
}

const COMMON_SHORTCUTS = [
  { labelKey: "shortcuts.sendMessage", keys: ["Enter"] },
  { labelKey: "shortcuts.newLine", keys: ["Shift", "Enter"] },
  { labelKey: "shortcuts.closeOverlay", keys: ["Esc"] },
] as const;

function formatNavTitle(label: string, combo: string | null | undefined) {
  const keys = comboToDisplayKeys(combo);
  return keys.length > 0 ? `${label} (${keys.join("+")})` : label;
}

function ShortcutHelp() {
  const { t } = useI18n();
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const snapshot = useShortcutSnapshot();
  const globalKeys = comboToDisplayKeys(snapshot.global.combo);
  const showSettingsLink = pathname?.startsWith("/dashboard") ?? false;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={t("nav.keyboardShortcuts")}
          title={t("nav.keyboardShortcuts")}
          className={NAV_BUTTON_CLASS}
        >
          <Keyboard className="h-4 w-4" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" sideOffset={6} className="w-80">
        <h3 className="mb-3 text-sm font-semibold">{t("shortcuts.title")}</h3>
        <div className="space-y-3">
          <section>
            <h4 className="mb-1.5 text-xs font-medium text-muted-foreground">
              {t("shortcuts.windowGroup")}
            </h4>
            <ul className="space-y-1.5">
              {WINDOW_ACTION_IDS.map((action) => {
                const labelKey = WINDOW_ACTION_LABEL_KEYS[action];
                const keys = comboToDisplayKeys(snapshot.window[action]);
                return (
                  <li
                    key={action}
                    className="flex items-center justify-between gap-3 text-sm"
                  >
                    <span className="text-muted-foreground">{t(labelKey)}</span>
                    {keys.length === 0 ? (
                      <span className="text-xs text-muted-foreground">
                        {t("shortcuts.unbound")}
                      </span>
                    ) : (
                      <KeyCombo keys={keys} />
                    )}
                  </li>
                );
              })}
            </ul>
          </section>

          <section className="border-t pt-2.5">
            <h4 className="mb-1.5 text-xs font-medium text-muted-foreground">
              {t("shortcuts.globalGroup")}
            </h4>
            <div className="flex items-center justify-between gap-3 text-sm">
              <span className="text-muted-foreground">
                {t("shortcuts.toggleWindow")}
              </span>
              {!snapshot.global.enabled ? (
                <span className="text-xs text-muted-foreground">
                  {t("shortcuts.disabled")}
                </span>
              ) : (
                <span className="flex shrink-0 items-center gap-1.5">
                  {snapshot.global.error === "occupied" && (
                    <span className="text-[11px] text-destructive">
                      {t("shortcuts.occupied")}
                    </span>
                  )}
                  <KeyCombo keys={globalKeys} />
                </span>
              )}
            </div>
          </section>

          <section className="border-t pt-2.5">
            <h4 className="mb-1.5 text-xs font-medium text-muted-foreground">
              {t("shortcuts.commonGroup")}
            </h4>
            <ul className="space-y-1.5">
              {COMMON_SHORTCUTS.map((item) => (
                <li
                  key={item.labelKey}
                  className="flex items-center justify-between gap-3 text-sm"
                >
                  <span className="text-muted-foreground">
                    {t(item.labelKey)}
                  </span>
                  <KeyCombo keys={[...item.keys]} />
                </li>
              ))}
            </ul>
          </section>
        </div>

        <div className="mt-3 flex items-center justify-between gap-2 border-t pt-2.5 text-xs text-muted-foreground">
          <span>{t("shortcuts.closeShort")}</span>
          {showSettingsLink && (
            <Link
              href="/dashboard/settings#shortcuts"
              onClick={(e) => {
                setOpen(false);
                if (pathname === "/dashboard/settings") {
                  e.preventDefault();
                  window.location.hash = "shortcuts";
                }
              }}
              className="inline-flex items-center gap-1 font-medium text-foreground transition-colors hover:text-primary"
            >
              {t("shortcuts.customize")}
              <ArrowRight className="h-3 w-3" aria-hidden="true" />
            </Link>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}

// The desktop window chrome: page-history controls on the left, shortcut
// reference and dashboard actions grouped on the right. Native caption buttons
// are drawn by Windows over the padded right edge (titleBarOverlay), so this
// bar only reserves space for them. Everything except the interactive controls
// is an app-region: drag zone.
export function DesktopTitleBar() {
  const { t } = useI18n();
  const { canBack, canForward, back, forward } = useNavHistory();
  const snapshot = useShortcutSnapshot();
  useHistoryShortcuts();

  return (
    <header
      data-testid="desktop-titlebar"
      className={cn(
        "desktop-titlebar app-region-drag sticky top-0 z-50 h-9 select-none items-center gap-1 border-b bg-background pl-2",
        // Keep interactive content clear of the native caption buttons the OS
        // draws at the top-right (~46px each on Windows).
        "pr-[140px]",
      )}
    >
      <div className="app-region-no-drag ml-1 flex items-center">
        <button
          type="button"
          aria-label={t("nav.goBack")}
          title={formatNavTitle(t("nav.goBack"), snapshot.window.historyBack)}
          disabled={!canBack}
          onClick={back}
          className={NAV_BUTTON_CLASS}
        >
          <ArrowLeft className="h-4 w-4" />
        </button>
        <button
          type="button"
          aria-label={t("nav.goForward")}
          title={formatNavTitle(
            t("nav.goForward"),
            snapshot.window.historyForward,
          )}
          disabled={!canForward}
          onClick={forward}
          className={NAV_BUTTON_CLASS}
        >
          <ArrowRight className="h-4 w-4" />
        </button>
      </div>
      <div className="min-w-0 flex-1" aria-hidden="true" />
      <div className="app-region-no-drag flex items-center">
        <ShortcutHelp />
      </div>
      {/* Dashboard-scoped actions are portaled in by TitleBarActions; their
          providers only exist under /dashboard, so the slot stays empty on
          auth and other non-dashboard routes. */}
      <div
        id="desktop-titlebar-actions-right"
        className="app-region-no-drag mr-1 flex items-center gap-0.5"
      />
    </header>
  );
}
