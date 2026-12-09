"use client";

import { useMemo } from "react";
import Link from "next/link";
import {
  ArrowDown,
  ArrowUp,
  BriefcaseBusiness,
  CalendarClock,
  ChartColumn,
  Check,
  ChevronRight,
  CircleHelp,
  Files,
  FolderOpen,
  ListTodo,
  MessageSquare,
  Plus,
  Puzzle,
  Radar,
  RotateCcw,
  SlidersHorizontal,
  Sparkles,
  SquareCheckBig,
  type LucideIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { useAgentChat } from "@/components/agent/AgentChatProvider";
import { useCareerSurfaces } from "@/context/CareerSurfacesContext";
import { useI18n } from "@/i18n";
import { useToolbarSkills } from "@/lib/agent/skills/preferences";
import {
  MAX_QUICK_SHORTCUTS,
  MIN_QUICK_SHORTCUTS,
  skillQuickShortcutId,
  useQuickShortcuts,
} from "@/lib/dashboard/quickShortcuts";
import { cn } from "@/lib/utils";

type QuickShortcutItem = {
  id: string;
  label: string;
  description: string;
  icon: LucideIcon;
  href?: string;
  onTrigger?: () => void;
};

export default function JourneySection({
  jobsAbRead,
}: {
  jobsAbRead: boolean;
}) {
  const { t } = useI18n();
  const { open, openSkill } = useAgentChat();
  const { jobMutationsEnabled, resumeV1Enabled } = useCareerSurfaces();
  const { enabledSkills } = useToolbarSkills();
  const {
    selectedIds,
    isDefault,
    toggleShortcut,
    moveShortcut,
    resetShortcuts,
  } = useQuickShortcuts();

  const availableEntries = useMemo<QuickShortcutItem[]>(() => {
    const items: QuickShortcutItem[] = [
      ...(jobMutationsEnabled
        ? [
            {
              id: "addJob",
              label: t("dashboard.quickLaunchAddJobTitle"),
              description: t("dashboard.quickLaunchAddJobDesc"),
              href: "/dashboard/myjobs?add-job=true",
              icon: Plus,
            },
          ]
        : []),
      ...(resumeV1Enabled
        ? [
            {
              id: "resumes",
              label: t("dashboard.quickLaunchResumesTitle"),
              description: t("dashboard.quickLaunchResumesDesc"),
              href: "/dashboard/profile/resumes",
              icon: Files,
            },
          ]
        : []),
      {
        id: "patrol",
        label: t("dashboard.quickLaunchPatrolTitle"),
        description: t("dashboard.quickLaunchPatrolDesc"),
        href: "/dashboard/patrol",
        icon: Radar,
      },
      ...(jobsAbRead
        ? [
            {
              id: "upcoming",
              label: t("dashboard.quickLaunchUpcomingTitle"),
              description: t("dashboard.quickLaunchUpcomingDesc"),
              href: "/dashboard/myjobs?tab=upcoming",
              icon: CalendarClock,
            },
          ]
        : []),
      {
        id: "voca",
        label: t("dashboard.quickLaunchVocaTitle"),
        description: t("dashboard.quickLaunchVocaDesc"),
        icon: MessageSquare,
        onTrigger: () => open(),
      },
      {
        id: "jobs",
        label: t("dashboard.quickLaunchJobsTitle"),
        description: t("dashboard.quickLaunchJobsDesc"),
        href: "/dashboard/myjobs",
        icon: BriefcaseBusiness,
      },
      {
        id: "materials",
        label: t("dashboard.quickLaunchMaterialsTitle"),
        description: t("dashboard.quickLaunchMaterialsDesc"),
        href: "/dashboard/profile",
        icon: FolderOpen,
      },
      {
        id: "addTask",
        label: t("dashboard.quickLaunchAddTaskTitle"),
        description: t("dashboard.quickLaunchAddTaskDesc"),
        href: "/dashboard/tasks?add-task=true",
        icon: ListTodo,
      },
      {
        id: "tasks",
        label: t("dashboard.quickLaunchTasksTitle"),
        description: t("dashboard.quickLaunchTasksDesc"),
        href: "/dashboard/tasks",
        icon: SquareCheckBig,
      },
      {
        id: "questions",
        label: t("dashboard.quickLaunchQuestionsTitle"),
        description: t("dashboard.quickLaunchQuestionsDesc"),
        href: "/dashboard/questions",
        icon: CircleHelp,
      },
      {
        id: "analytics",
        label: t("dashboard.quickLaunchAnalyticsTitle"),
        description: t("dashboard.quickLaunchAnalyticsDesc"),
        href: "/dashboard/analytics",
        icon: ChartColumn,
      },
      {
        id: "extensions",
        label: t("dashboard.quickLaunchExtensionsTitle"),
        description: t("dashboard.quickLaunchExtensionsDesc"),
        href: "/dashboard/extensions",
        icon: Puzzle,
      },
      ...enabledSkills.map((skill) => {
        const base = `extensions.skills.items.${skill.i18nKey}`;
        return {
          id: skillQuickShortcutId(skill.id),
          label: t(`${base}.name`),
          description: t(`${base}.description`),
          icon: Sparkles,
          onTrigger: () => {
            if (skill.declarative?.mode === "inline") {
              open({ skill: skill.id });
            } else if (openSkill) {
              openSkill(skill.id);
            } else {
              open();
            }
          },
        } satisfies QuickShortcutItem;
      }),
    ];
    return items;
  }, [
    enabledSkills,
    jobMutationsEnabled,
    jobsAbRead,
    open,
    openSkill,
    resumeV1Enabled,
    t,
  ]);

  const entryById = useMemo(
    () => new Map(availableEntries.map((item) => [item.id, item])),
    [availableEntries],
  );

  const pinnedEntries = useMemo(() => {
    const resolved = selectedIds
      .map((id) => entryById.get(id))
      .filter((item): item is QuickShortcutItem => Boolean(item));
    if (resolved.length > 0) return resolved;
    return availableEntries.slice(0, 3);
  }, [availableEntries, entryById, selectedIds]);

  const pinnedIdSet = useMemo(
    () => new Set(pinnedEntries.map((item) => item.id)),
    [pinnedEntries],
  );

  const unpinnedEntries = useMemo(
    () => availableEntries.filter((item) => !pinnedIdSet.has(item.id)),
    [availableEntries, pinnedIdSet],
  );

  const atMin = pinnedEntries.length <= MIN_QUICK_SHORTCUTS;
  const atMax = pinnedEntries.length >= MAX_QUICK_SHORTCUTS;

  const tileClassName =
    "group flex min-w-0 items-center gap-3 rounded-xl border bg-card px-3.5 py-3 text-left shadow-xs transition-colors hover:bg-accent/50 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring";

  return (
    <section data-testid="journey-overview" className="grid min-w-0 gap-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <h2 className="text-base font-semibold text-foreground">
            {t("dashboard.quickLaunchTitle")}
          </h2>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {t("dashboard.quickLaunchIntro")}
          </p>
        </div>
        <Popover>
          <PopoverTrigger asChild>
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="quick-shortcuts-customize"
              className="h-8 gap-1.5 text-xs"
            >
              <SlidersHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{t("dashboard.quickLaunchCustomize")}</span>
            </Button>
          </PopoverTrigger>
          <PopoverContent align="end" className="w-80 p-3">
            <div className="flex flex-col gap-3">
              <div className="flex items-center justify-between gap-2 border-b pb-2">
                <span className="text-xs font-medium text-foreground">
                  {t("dashboard.quickLaunchSelectedCount", {
                    count: pinnedEntries.length,
                    max: MAX_QUICK_SHORTCUTS,
                  })}
                </span>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  data-testid="quick-shortcuts-reset"
                  disabled={isDefault}
                  onClick={resetShortcuts}
                  className="h-7 gap-1 px-2 text-xs"
                >
                  <RotateCcw className="h-3 w-3" aria-hidden="true" />
                  <span>{t("dashboard.quickLaunchReset")}</span>
                </Button>
              </div>
              <div className="max-h-80 space-y-3 overflow-y-auto pr-1">
                <div className="space-y-1">
                  <p className="px-1 text-[11px] font-medium text-muted-foreground">
                    {t("dashboard.quickLaunchPinnedSection")}
                  </p>
                  {pinnedEntries.map((entry, index) => (
                    <div
                      key={entry.id}
                      className="flex items-center gap-1 rounded-md border bg-muted/20 px-2 py-1.5"
                    >
                      <entry.icon
                        className="h-3.5 w-3.5 shrink-0 text-muted-foreground"
                        aria-hidden="true"
                      />
                      <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
                        {entry.label}
                      </span>
                      <button
                        type="button"
                        data-testid={`quick-shortcut-move-up-${entry.id}`}
                        aria-label={t("dashboard.quickLaunchMoveUp", {
                          name: entry.label,
                        })}
                        disabled={index === 0}
                        onClick={() => moveShortcut(entry.id, "up")}
                        className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-30"
                      >
                        <ArrowUp className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        data-testid={`quick-shortcut-move-down-${entry.id}`}
                        aria-label={t("dashboard.quickLaunchMoveDown", {
                          name: entry.label,
                        })}
                        disabled={index === pinnedEntries.length - 1}
                        onClick={() => moveShortcut(entry.id, "down")}
                        className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-30"
                      >
                        <ArrowDown className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        data-testid={`quick-shortcut-toggle-${entry.id}`}
                        aria-pressed="true"
                        aria-label={t("dashboard.quickLaunchRemoveItem", {
                          name: entry.label,
                        })}
                        disabled={atMin}
                        onClick={() => toggleShortcut(entry.id)}
                        className="inline-flex h-6 w-6 items-center justify-center rounded bg-primary/10 text-primary hover:bg-primary/20 disabled:opacity-30"
                      >
                        <Check className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
                {unpinnedEntries.length > 0 ? (
                  <div className="space-y-1">
                    <p className="px-1 text-[11px] font-medium text-muted-foreground">
                      {t("dashboard.quickLaunchAvailableSection")}
                    </p>
                    {unpinnedEntries.map((entry) => (
                      <button
                        key={entry.id}
                        type="button"
                        data-testid={`quick-shortcut-toggle-${entry.id}`}
                        aria-pressed="false"
                        disabled={atMax}
                        onClick={() => toggleShortcut(entry.id)}
                        className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-muted disabled:opacity-40"
                      >
                        <entry.icon
                          className="h-3.5 w-3.5 shrink-0 text-muted-foreground"
                          aria-hidden="true"
                        />
                        <span className="min-w-0 flex-1 truncate text-xs text-foreground">
                          {entry.label}
                        </span>
                        <Plus
                          className="h-3.5 w-3.5 shrink-0 text-muted-foreground"
                          aria-hidden="true"
                        />
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>
            </div>
          </PopoverContent>
        </Popover>
      </div>
      <div className="grid min-w-0 grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5">
        {pinnedEntries.map((entry) => {
          const content = (
            <>
              <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-muted/70 text-foreground transition-colors group-hover:bg-background">
                <entry.icon className="h-4 w-4" aria-hidden="true" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-medium text-foreground">
                  {entry.label}
                </span>
                <span className="block truncate text-xs text-muted-foreground">
                  {entry.description}
                </span>
              </span>
              <ChevronRight
                className={cn(
                  "h-4 w-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5",
                )}
                aria-hidden="true"
              />
            </>
          );
          if (entry.href) {
            return (
              <Link
                key={entry.id}
                href={entry.href}
                data-testid={`quick-shortcut-${entry.id}`}
                className={tileClassName}
              >
                {content}
              </Link>
            );
          }
          return (
            <button
              key={entry.id}
              type="button"
              data-testid={`quick-shortcut-${entry.id}`}
              onClick={entry.onTrigger}
              className={tileClassName}
            >
              {content}
            </button>
          );
        })}
      </div>
    </section>
  );
}
