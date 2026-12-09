"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { RadioGroup, RadioGroupItem } from "../ui/radio-group";
import { Button } from "../ui/button";
import { toastError } from "@/lib/toast";
import { useTheme } from "next-themes";
import { Check, Loader2, RotateCcw } from "lucide-react";
import {
  getUserSettings,
  updateDisplaySettings,
} from "@/actions/userSettings.actions";
import { useI18n } from "@/i18n";
import {
  SaveStatusProvider,
  useSaveStatus,
} from "@/context/SaveStatusContext";
import { SaveStatusIndicator } from "@/components/SaveStatusIndicator";
import { AgentRoleAvatar } from "@/components/agent/AgentRoleAvatar";
import { useCompanionAppearance } from "@/context/CompanionAppearanceContext";
import {
  COMPANION_COLOR_IDS,
  COMPANION_COLOR_PRESETS,
  COMPANION_COLORS,
  COMPANION_SHAPE_IDS,
  DEFAULT_COMPANION_APPEARANCE,
  isDefaultCompanionAppearance,
  isSubagentFollowingVoca,
  JOURNEY_STAGE_TO_ROLE,
  normalizeCompanionAppearance,
  type CompanionAppearanceRole,
  type CompanionAppearanceSettings,
  type CompanionColorId,
  type CompanionShapeId,
  type JourneyStageKey,
} from "@/lib/appearance/companions";
import { cn } from "@/lib/utils";
import type { DisplaySettings as DisplaySettingsData } from "@/models/userSettings.model";

type ThemeValue = DisplaySettingsData["theme"];

const THEME_OPTIONS: { value: ThemeValue; labelKey: string }[] = [
  { value: "light", labelKey: "settings.themeLight" },
  { value: "dark", labelKey: "settings.themeDark" },
  { value: "system", labelKey: "settings.themeSystem" },
];

const ROLE_SLOTS: { role: CompanionAppearanceRole; labelKey: string }[] = [
  { role: "voca", labelKey: "settings.companionSlotVoca" },
];

const JOURNEY_STAGE_PREVIEWS: {
  stage: JourneyStageKey;
  titleKey: string;
}[] = [
  { stage: "prepare", titleKey: "dashboard.journeyPrepareTitle" },
  { stage: "act", titleKey: "dashboard.journeyActTitle" },
  { stage: "review", titleKey: "dashboard.journeyReviewTitle" },
];

const PRESET_LABEL_KEY: Record<string, string> = {
  classic: "settings.companionPresetClassic",
  aurora: "settings.companionPresetAurora",
  sunlit: "settings.companionPresetSunlit",
  botanical: "settings.companionPresetBotanical",
  studio: "settings.companionPresetStudio",
};

const COLOR_LABEL_KEY: Record<CompanionColorId, string> = {
  cobalt: "settings.companionColorCobalt",
  emerald: "settings.companionColorEmerald",
  violet: "settings.companionColorViolet",
  amber: "settings.companionColorAmber",
  coral: "settings.companionColorCoral",
  rose: "settings.companionColorRose",
  teal: "settings.companionColorTeal",
  indigo: "settings.companionColorIndigo",
  lime: "settings.companionColorLime",
  slate: "settings.companionColorSlate",
};

const SHAPE_LABEL_KEY: Record<CompanionShapeId, string> = {
  squircle: "settings.companionShapeSquircle",
  gumdrop: "settings.companionShapeGumdrop",
  blossom: "settings.companionShapeBlossom",
  arch: "settings.companionShapeArch",
  hexagon: "settings.companionShapeHexagon",
  cloud: "settings.companionShapeCloud",
  shield: "settings.companionShapeShield",
  clover: "settings.companionShapeClover",
};

function isThemeValue(value: unknown): value is ThemeValue {
  return value === "light" || value === "dark" || value === "system";
}

function companionAppearanceEquals(
  a: CompanionAppearanceSettings,
  b: CompanionAppearanceSettings,
): boolean {
  return (["voca", "insight", "pilot", "reflect"] as const).every(
    (role) => a[role].color === b[role].color && a[role].shape === b[role].shape,
  );
}

// The page-scoped provider keeps this card's save status independent from the
// dashboard-wide SaveStatusContext used by the resume workspace — the same
// semantics (stale completions never downgrade a newer in-flight save, "saved"
// fades on its own, failures stay visible) without cross-surface bleed.
export default function DisplaySettings() {
  return (
    <SaveStatusProvider>
      <DisplaySettingsPanel />
    </SaveStatusProvider>
  );
}

function DisplaySettingsPanel() {
  const { t } = useI18n();
  const { setTheme, theme, systemTheme } = useTheme();
  const { begin, finish } = useSaveStatus();
  const { appearance, setAppearance } = useCompanionAppearance();
  const [isLoading, setIsLoading] = useState(true);
  const [selected, setSelected] = useState<ThemeValue>("system");

  // `confirmed` is the last value the server actually persisted; `selection`
  // is what is applied right now. They diverge while a save is in flight and
  // again after a failed save rolls back to the confirmed value.
  const confirmedRef = useRef<ThemeValue>("system");
  const selectionRef = useRef<ThemeValue>("system");
  const pendingIntentRef = useRef<ThemeValue | null>(null);
  const pumpingRef = useRef(false);
  const setThemeRef = useRef(setTheme);
  setThemeRef.current = setTheme;
  const tRef = useRef(t);
  tRef.current = t;

  // Companion appearance shares the same serial coalescing & rollback contract.
  const confirmedCompanionsRef = useRef<CompanionAppearanceSettings>(appearance);
  const selectionCompanionsRef = useRef<CompanionAppearanceSettings>(appearance);
  const pendingCompanionsRef = useRef<CompanionAppearanceSettings | null>(null);
  const pumpingCompanionsRef = useRef(false);
  const setAppearanceRef = useRef(setAppearance);
  setAppearanceRef.current = setAppearance;

  const applyTheme = useCallback((value: ThemeValue) => {
    selectionRef.current = value;
    setSelected(value);
    setThemeRef.current(value);
  }, []);

  const applyCompanions = useCallback((next: CompanionAppearanceSettings) => {
    selectionCompanionsRef.current = next;
    setAppearanceRef.current(next);
  }, []);

  // Saves run strictly serial and coalesce to the latest intent: a parallel
  // fire-and-forget could let an older request be the last write the DB
  // completes, leaving persisted state behind the user's actual choice.
  const queueSave = useCallback(() => {
    if (pumpingRef.current) return;
    pumpingRef.current = true;
    void (async () => {
      try {
        while (pendingIntentRef.current !== null) {
          const intent = pendingIntentRef.current;
          pendingIntentRef.current = null;
          const seq = begin();
          let persisted = false;
          try {
            const result = await updateDisplaySettings({ theme: intent });
            // "Saved" requires the persisted document to echo the intent back —
            // a local state change or a bare success flag alone is not proof.
            persisted =
              result?.success === true &&
              result?.data?.settings?.display?.theme === intent;
          } catch (error) {
            console.error("Error saving display settings:", error);
          }
          finish(seq, persisted);
          if (persisted) {
            confirmedRef.current = intent;
          } else {
            toastError(tRef.current("settings.saveDisplayFailed"));
            // Roll back only when the failed intent is still what the user is
            // looking at. A newer queued selection wins over this stale
            // failure and must not be reverted underneath them. Restoring the
            // confirmed value through setTheme also rolls the native window
            // theme back via the provider's existing bridge sync.
            if (
              pendingIntentRef.current === null &&
              selectionRef.current === intent
            ) {
              applyTheme(confirmedRef.current);
            }
          }
        }
      } finally {
        pumpingRef.current = false;
      }
    })();
  }, [applyTheme, begin, finish]);

  const queueCompanionsSave = useCallback(() => {
    if (pumpingCompanionsRef.current) return;
    pumpingCompanionsRef.current = true;
    void (async () => {
      try {
        while (pendingCompanionsRef.current !== null) {
          const intent = pendingCompanionsRef.current;
          pendingCompanionsRef.current = null;
          const seq = begin();
          let persisted = false;
          try {
            const result = await updateDisplaySettings({
              companions: isDefaultCompanionAppearance(intent)
                ? null
                : intent,
            });
            const echoed = normalizeCompanionAppearance(
              result?.data?.settings?.display?.companions,
            );
            persisted =
              result?.success === true &&
              companionAppearanceEquals(echoed, intent);
          } catch (error) {
            console.error("Error saving companion appearance:", error);
          }
          finish(seq, persisted);
          if (persisted) {
            confirmedCompanionsRef.current = intent;
          } else {
            toastError(tRef.current("settings.saveDisplayFailed"));
            if (
              pendingCompanionsRef.current === null &&
              companionAppearanceEquals(
                selectionCompanionsRef.current,
                intent,
              )
            ) {
              applyCompanions(confirmedCompanionsRef.current);
            }
          }
        }
      } finally {
        pumpingCompanionsRef.current = false;
      }
    })();
  }, [applyCompanions, begin, finish]);

  const handleSelect = useCallback(
    (value: string) => {
      if (!isThemeValue(value)) return;
      // Re-selecting what is already applied needs no write: the value is
      // either confirmed or its save is already in flight.
      if (value === selectionRef.current && pendingIntentRef.current === null) {
        return;
      }
      applyTheme(value);
      pendingIntentRef.current = value;
      queueSave();
    },
    [applyTheme, queueSave],
  );

  const commitCompanions = useCallback(
    (next: CompanionAppearanceSettings) => {
      if (
        companionAppearanceEquals(next, selectionCompanionsRef.current) &&
        pendingCompanionsRef.current === null
      ) {
        return;
      }
      applyCompanions(next);
      pendingCompanionsRef.current = next;
      queueCompanionsSave();
    },
    [applyCompanions, queueCompanionsSave],
  );

  const handleRoleColorSelect = useCallback(
    (role: CompanionAppearanceRole, color: CompanionColorId) => {
      const current = selectionCompanionsRef.current;
      if (role === "voca" && isSubagentFollowingVoca(current)) {
        commitCompanions({
          ...current,
          voca: { ...current.voca, color },
          insight: { ...current.insight, color },
          pilot: { ...current.pilot, color },
          reflect: { ...current.reflect, color },
        });
        return;
      }
      commitCompanions({
        ...current,
        [role]: { ...current[role], color },
      });
    },
    [commitCompanions],
  );

  const handleFollowVocaSelect = useCallback(() => {
    const current = selectionCompanionsRef.current;
    const color = current.voca.color;
    commitCompanions({
      ...current,
      insight: { ...current.insight, color },
      pilot: { ...current.pilot, color },
      reflect: { ...current.reflect, color },
    });
  }, [commitCompanions]);

  const handleRoleShapeSelect = useCallback(
    (role: CompanionAppearanceRole, shape: CompanionShapeId) => {
      const current = selectionCompanionsRef.current;
      commitCompanions({
        ...current,
        [role]: { ...current[role], shape },
      });
    },
    [commitCompanions],
  );

  const handlePresetSelect = useCallback(
    (colors: Record<"insight" | "pilot" | "reflect", CompanionColorId>) => {
      const current = selectionCompanionsRef.current;
      commitCompanions({
        ...current,
        insight: { ...current.insight, color: colors.insight },
        pilot: { ...current.pilot, color: colors.pilot },
        reflect: { ...current.reflect, color: colors.reflect },
      });
    },
    [commitCompanions],
  );

  const handleResetCompanions = useCallback(() => {
    commitCompanions(DEFAULT_COMPANION_APPEARANCE);
  }, [commitCompanions]);

  useEffect(() => {
    let cancelled = false;
    const fetchSettings = async () => {
      setIsLoading(true);
      try {
        const result = await getUserSettings();
        const savedTheme = result?.data?.settings?.display?.theme;
        // display.theme is the only authority: when the read yields a valid
        // value it overrides whatever next-themes cached locally.
        if (result?.success && isThemeValue(savedTheme)) {
          if (cancelled) return;
          confirmedRef.current = savedTheme;
          applyTheme(savedTheme);
        } else if (isThemeValue(theme)) {
          if (cancelled) return;
          confirmedRef.current = theme;
          applyTheme(theme);
        }
        if (result?.success) {
          if (cancelled) return;
          const savedCompanions = normalizeCompanionAppearance(
            result?.data?.settings?.display?.companions,
          );
          confirmedCompanionsRef.current = savedCompanions;
          applyCompanions(savedCompanions);
        }
      } catch (error) {
        console.error("Error fetching display settings:", error);
        if (!cancelled && isThemeValue(theme)) {
          confirmedRef.current = theme;
          applyTheme(theme);
        }
      } finally {
        if (!cancelled) setIsLoading(false);
      }
    };
    fetchSettings();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (isLoading) {
    return (
      <div className="space-y-4">
        <div>
          <h3 className="text-lg font-medium">{t("settings.appearance")}</h3>
          <p className="text-sm text-muted-foreground">
            {t("settings.appearanceDescription")}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Loader2 className="h-4 w-4 animate-spin" />
          <span>{t("settings.loadingSettings")}</span>
        </div>
      </div>
    );
  }

  const isDefaultAppearance = isDefaultCompanionAppearance(appearance);
  const followingVoca = isSubagentFollowingVoca(appearance);

  return (
    <div className="space-y-8">
      <div className="space-y-4">
        <div className="flex items-center gap-2">
          <div>
            <h3 className="text-lg font-medium">{t("settings.appearance")}</h3>
            <p className="text-sm text-muted-foreground">
              {t("settings.appearanceDescription")}
            </p>
          </div>
          <SaveStatusIndicator />
        </div>
        <div className="@container">
          <div className="space-y-1">
            <p className="text-sm font-medium leading-none">
              {t("settings.theme")}
            </p>
            <p className="text-sm text-muted-foreground">
              {t("settings.selectThemeDescription")}
            </p>
            <RadioGroup
              value={selected}
              onValueChange={handleSelect}
              className="grid max-w-lg @md:grid-cols-3 gap-8 pt-2"
            >
              {THEME_OPTIONS.map(({ value, labelKey }) => (
                <label
                  key={value}
                  className="relative block cursor-pointer font-normal [&:has([data-state=checked])>div]:border-primary"
                >
                  <RadioGroupItem
                    value={value}
                    aria-label={t(labelKey)}
                    className="sr-only"
                  />
                  {value === "system" ? (
                    systemTheme === "dark" ? (
                      <DarkThemeElement />
                    ) : (
                      <LightThemeElement />
                    )
                  ) : value === "dark" ? (
                    <DarkThemeElement />
                  ) : (
                    <LightThemeElement />
                  )}
                  <span className="block w-full p-2 text-center">
                    {t(labelKey)}
                  </span>
                  {selected === value && (
                    <span
                      className={cn(
                        "absolute right-2 top-2 flex h-5 w-5 items-center justify-center",
                        "rounded-full bg-primary text-primary-foreground shadow-sm",
                      )}
                    >
                      <Check className="h-3 w-3" aria-hidden="true" />
                    </span>
                  )}
                </label>
              ))}
            </RadioGroup>
          </div>
        </div>
      </div>

      {/* Journey boards & companion ceramic appearance */}
      <div
        className="space-y-4 border-t pt-6"
        data-testid="companion-appearance-section"
      >
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="space-y-1">
            <p className="text-sm font-medium leading-none">
              {t("settings.companionAppearanceTitle")}
            </p>
            <p className="text-sm text-muted-foreground">
              {t("settings.companionAppearanceDescription")}
            </p>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={isDefaultAppearance}
            onClick={handleResetCompanions}
            data-testid="companion-appearance-reset"
            className="h-8 gap-1.5 text-xs"
          >
            <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
            {t("settings.companionAppearanceReset")}
          </Button>
        </div>

        {/* Primary Voca companion color & shape customization */}
        <div className="grid max-w-2xl gap-3">
          {ROLE_SLOTS.map(({ role, labelKey }) => {
            const currentStyle = appearance[role];
            const tone = COMPANION_COLORS[currentStyle.color].stageTone;
            return (
              <div
                key={role}
                data-testid={`companion-slot-${role}`}
                className={cn(
                  "rounded-lg border p-4 transition-colors space-y-3.5",
                  tone.card,
                )}
              >
                <div className="flex items-center gap-3">
                  <AgentRoleAvatar
                    role={role === "voca" ? null : role}
                    size={36}
                    motion="idle"
                    label={t(labelKey)}
                  />
                  <div className="min-w-0 flex-1">
                    <p className={cn("text-sm font-semibold", tone.title)}>
                      {t(labelKey)}
                    </p>
                    <p className={cn("text-xs", tone.desc)}>
                      {t(COLOR_LABEL_KEY[currentStyle.color])} ·{" "}
                      {t(SHAPE_LABEL_KEY[currentStyle.shape])}
                    </p>
                  </div>
                </div>

                {/* 10 ceramic color swatches */}
                <div className="space-y-1.5">
                  <span className={cn("block text-xs font-medium", tone.desc)}>
                    {t("settings.companionColorLabel")}
                  </span>
                  <div className="flex flex-wrap items-center gap-2">
                    {COMPANION_COLOR_IDS.map((colorId) => {
                      const spec = COMPANION_COLORS[colorId];
                      const selectedColor = currentStyle.color === colorId;
                      const colorName = t(COLOR_LABEL_KEY[colorId]);
                      return (
                        <button
                          key={colorId}
                          type="button"
                          title={colorName}
                          aria-label={colorName}
                          aria-pressed={selectedColor}
                          data-testid={`companion-color-${role}-${colorId}`}
                          onClick={() => handleRoleColorSelect(role, colorId)}
                          className={cn(
                            "relative flex h-7 w-7 items-center justify-center rounded-full transition-transform hover:scale-110 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2",
                            selectedColor
                              ? "ring-2 ring-foreground ring-offset-2 ring-offset-background"
                              : "ring-1 ring-black/10 dark:ring-white/15",
                          )}
                          style={{
                            background: `linear-gradient(135deg, ${spec.avatarGradient[0]}, ${spec.avatarGradient[1]})`,
                          }}
                        >
                          {selectedColor ? (
                            <Check
                              className="h-3.5 w-3.5 text-white drop-shadow-[0_1px_1px_rgba(0,0,0,0.45)]"
                              aria-hidden="true"
                            />
                          ) : null}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* 8 original ceramic shapes */}
                <div className="space-y-1.5">
                  <span className={cn("block text-xs font-medium", tone.desc)}>
                    {t("settings.companionShapeLabel")}
                  </span>
                  <div className="grid grid-cols-4 gap-1.5 sm:grid-cols-8">
                    {COMPANION_SHAPE_IDS.map((shapeId) => {
                      const selectedShape = currentStyle.shape === shapeId;
                      const shapeName = t(SHAPE_LABEL_KEY[shapeId]);
                      return (
                        <button
                          key={shapeId}
                          type="button"
                          aria-label={shapeName}
                          aria-pressed={selectedShape}
                          data-testid={`companion-shape-${role}-${shapeId}`}
                          onClick={() => handleRoleShapeSelect(role, shapeId)}
                          className={cn(
                            "flex flex-col items-center justify-center gap-1 rounded-md border px-1.5 py-1.5 text-[11px] transition-colors focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring",
                            selectedShape
                              ? "border-foreground/50 bg-background/90 font-medium text-foreground shadow-xs"
                              : "border-transparent bg-background/45 text-muted-foreground hover:bg-background/80 hover:text-foreground",
                          )}
                        >
                          <AgentRoleAvatar
                            role={role === "voca" ? null : role}
                            size={22}
                            motion="static"
                            colorOverride={currentStyle.color}
                            shapeOverride={shapeId}
                          />
                          <span className="truncate">{shapeName}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>
            );
          })}
        </div>

        {/* Optional subagent & homepage journey stage color themes */}
        <div
          className="max-w-2xl space-y-3 rounded-lg border border-border/80 bg-muted/20 p-4"
          data-testid="companion-subagent-themes"
        >
          <div className="space-y-1">
            <p className="text-xs font-medium text-foreground">
              {t("settings.companionPresetsLabel")}
            </p>
            <p className="text-xs text-muted-foreground">
              {t("settings.companionPresetsDescription")}
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              data-testid="companion-preset-follow"
              aria-pressed={followingVoca}
              onClick={handleFollowVocaSelect}
              className={cn(
                "inline-flex items-center gap-2 rounded-full border px-3 py-1.5 text-xs font-medium transition-colors",
                followingVoca
                  ? "border-primary bg-primary/10 text-foreground"
                  : "border-border bg-background text-muted-foreground hover:bg-muted/60 hover:text-foreground",
              )}
            >
              <span
                className="h-3.5 w-3.5 rounded-full ring-1 ring-background"
                style={{
                  background: `linear-gradient(135deg, ${COMPANION_COLORS[appearance.voca.color].avatarGradient[0]}, ${COMPANION_COLORS[appearance.voca.color].avatarGradient[1]})`,
                }}
                aria-hidden="true"
              />
              <span>{t("settings.companionPresetFollow")}</span>
            </button>
            {COMPANION_COLOR_PRESETS.map((preset) => {
              const isActive =
                !followingVoca &&
                appearance.insight.color === preset.colors.insight &&
                appearance.pilot.color === preset.colors.pilot &&
                appearance.reflect.color === preset.colors.reflect;
              return (
                <button
                  key={preset.id}
                  type="button"
                  data-testid={`companion-preset-${preset.id}`}
                  aria-pressed={isActive}
                  onClick={() => handlePresetSelect(preset.colors)}
                  className={cn(
                    "inline-flex items-center gap-2 rounded-full border px-3 py-1.5 text-xs font-medium transition-colors",
                    isActive
                      ? "border-primary bg-primary/10 text-foreground"
                      : "border-border bg-background text-muted-foreground hover:bg-muted/60 hover:text-foreground",
                  )}
                >
                  <span className="inline-flex items-center -space-x-1">
                    {(["insight", "pilot", "reflect"] as const).map((role) => {
                      const [c1, c2] =
                        COMPANION_COLORS[preset.colors[role]].avatarGradient;
                      return (
                        <span
                          key={role}
                          className="h-3.5 w-3.5 rounded-full ring-1 ring-background"
                          style={{
                            background: `linear-gradient(135deg, ${c1}, ${c2})`,
                          }}
                          aria-hidden="true"
                        />
                      );
                    })}
                  </span>
                  <span>{t(PRESET_LABEL_KEY[preset.id])}</span>
                </button>
              );
            })}
          </div>
          <div className="grid grid-cols-3 gap-2">
            {JOURNEY_STAGE_PREVIEWS.map(({ stage, titleKey }) => {
              const role = JOURNEY_STAGE_TO_ROLE[stage];
              const style = appearance[role];
              const tone = COMPANION_COLORS[style.color].stageTone;
              return (
                <div
                  key={stage}
                  data-testid={`companion-stage-preview-${stage}`}
                  data-stage-color={style.color}
                  className={cn(
                    "flex items-center gap-2 rounded-md border px-2.5 py-2 transition-colors",
                    tone.card,
                  )}
                >
                  <AgentRoleAvatar role={role} size={20} motion="static" />
                  <div className="min-w-0 flex-1">
                    <p className={cn("truncate text-xs font-medium", tone.title)}>
                      {t(titleKey)}
                    </p>
                    <p className={cn("truncate text-[11px]", tone.desc)}>
                      {t(COLOR_LABEL_KEY[style.color])}
                    </p>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}

function LightThemeElement() {
  return (
    <div className="cursor-pointer items-center rounded-md border-2 border-muted p-1 hover:border-accent">
      <div className="space-y-2 rounded-sm bg-[#ecedef] p-2">
        <div className="space-y-2 rounded-md bg-white p-2 shadow-xs">
          <div className="h-2 w-4/5 rounded-lg bg-[#ecedef]" />
          <div className="h-2 w-full rounded-lg bg-[#ecedef]" />
        </div>
        <div className="flex items-center space-x-2 rounded-md bg-white p-2 shadow-xs">
          <div className="h-4 w-4 rounded-full bg-[#ecedef]" />
          <div className="h-2 w-full rounded-lg bg-[#ecedef]" />
        </div>
        <div className="flex items-center space-x-2 rounded-md bg-white p-2 shadow-xs">
          <div className="h-4 w-4 rounded-full bg-[#ecedef]" />
          <div className="h-2 w-full rounded-lg bg-[#ecedef]" />
        </div>
      </div>
    </div>
  );
}
function DarkThemeElement() {
  return (
    <div className="cursor-pointer items-center rounded-md border-2 border-muted bg-popover p-1 hover:bg-accent hover:text-accent-foreground">
      <div className="space-y-2 rounded-sm bg-zinc-950 p-2">
        <div className="space-y-2 rounded-md bg-zinc-800 p-2 shadow-xs">
          <div className="h-2 w-4/5 rounded-lg bg-zinc-400" />
          <div className="h-2 w-full rounded-lg bg-zinc-400" />
        </div>
        <div className="flex items-center space-x-2 rounded-md bg-zinc-800 p-2 shadow-xs">
          <div className="h-4 w-4 rounded-full bg-zinc-400" />
          <div className="h-2 w-full rounded-lg bg-zinc-400" />
        </div>
        <div className="flex items-center space-x-2 rounded-md bg-zinc-800 p-2 shadow-xs">
          <div className="h-4 w-4 rounded-full bg-zinc-400" />
          <div className="h-2 w-full rounded-lg bg-zinc-400" />
        </div>
      </div>
    </div>
  );
}
