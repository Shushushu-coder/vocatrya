"use client";

import { useMemo, useRef, useState } from "react";
import Link from "next/link";
import {
  ArrowDown,
  ArrowUp,
  BriefcaseBusiness,
  CalendarClock,
  ChartColumn,
  ChevronRight,
  CircleHelp,
  Files,
  FolderOpen,
  ListTodo,
  MessageSquare,
  NotebookPen,
  Plus,
  Presentation,
  Puzzle,
  Radar,
  RotateCcw,
  Search,
  SlidersHorizontal,
  Sparkles,
  SquareCheckBig,
  X,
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
import { translate, useI18n } from "@/i18n";
import { BUILT_IN_SKILLS } from "@/lib/agent/skills/registry";
import { useToolbarSkills } from "@/lib/agent/skills/preferences";
import {
  MAX_QUICK_SHORTCUTS,
  canRemoveQuickShortcut,
  skillQuickShortcutId,
  useQuickShortcuts,
} from "@/lib/dashboard/quickShortcuts";
import { SETTINGS_SECTION_GROUPS, type SettingsSection } from "@/lib/settings/sections";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

type QuickShortcutItem = {
  id: string;
  labelKey: string;
  descriptionKey?: string;
  pathKeys?: readonly string[];
  keywords?: string;
  available?: boolean;
  icon: LucideIcon;
  href?: string;
  onTrigger?: () => void;
};

const SETTINGS_SEARCH_KEYWORDS: Record<SettingsSection, string> = {
  general: "语言 时区 language locale time zone timezone",
  memory: "长期记忆 助手记忆 long-term memory",
  notifications: "提醒 消息 reminder alert",
  appearance: "主题 深色 浅色 theme dark light",
  "ai-services": "模型 账号 连接 登录 API Key token provider connection model account",
  "ai-assignments": "模型分配 业务模型 model assignment task model",
  subscription: "充值 额度 用量 billing credits quota usage",
  shortcuts: "键位 热键 hotkey keybinding keyboard",
  audio: "麦克风 声音 microphone sound speaker",
  input: "语音输入 听写 transcription dictation input",
  dictionary: "词典 批量编辑 dictionary bulk editor",
  "data-privacy": "备份 导入 导出 恢复 backup import export restore",
  "archive-data": "归档 恢复归档 archive unarchive",
  about: "版本 更新日志 更新 version changelog update",
};

function shortcutMatches(entry: QuickShortcutItem, terms: string[]) {
  const searchable = [
    entry.keywords,
    entry.id,
    ...[entry.labelKey, ...(entry.pathKeys ?? [])].flatMap((key) => [
      translate("zh-CN", key),
      translate("en", key),
    ]),
  ].join(" ").normalize("NFKC").toLowerCase();
  return terms.every((term) => searchable.includes(term));
}

export default function JourneySection({
  jobsAbRead,
}: {
  jobsAbRead: boolean;
}) {
  const { t } = useI18n();
  const [search, setSearch] = useState("");
  const searchInput = useRef<HTMLInputElement>(null);
  const { open, openSkill } = useAgentChat();
  const { jobMutationsEnabled, resumeV1Enabled } = useCareerSurfaces();
  const { enabledIds } = useToolbarSkills();
  const {
    selectedIds,
    isDefault,
    addShortcut,
    removeShortcut,
    moveShortcut,
    resetShortcuts,
  } = useQuickShortcuts();

  const entries = useMemo<QuickShortcutItem[]>(() => [
    {
      available: jobMutationsEnabled,
      id: "addJob",
      labelKey: "dashboard.quickLaunchAddJobTitle",
      descriptionKey: "dashboard.quickLaunchAddJobDesc",
      pathKeys: ["dashboard.quickLaunchJobsTitle", "dashboard.quickLaunchCreateForm"],
      href: "/dashboard/myjobs?add-job=true",
      icon: Plus,
    },
    {
      available: resumeV1Enabled,
      id: "resumes",
      labelKey: "dashboard.quickLaunchResumesTitle",
      descriptionKey: "dashboard.quickLaunchResumesDesc",
      keywords: "我的简历 my resumes",
      href: "/dashboard/profile/resumes",
      icon: Files,
    },
    {
      id: "patrol",
      labelKey: "dashboard.quickLaunchPatrolTitle",
      descriptionKey: "dashboard.quickLaunchPatrolDesc",
      href: "/dashboard/patrol",
      icon: Radar,
    },
    {
      available: jobsAbRead,
      id: "upcoming",
      labelKey: "dashboard.quickLaunchUpcomingTitle",
      descriptionKey: "dashboard.quickLaunchUpcomingDesc",
      pathKeys: ["dashboard.quickLaunchJobsTitle", "dashboard.quickLaunchUpcomingTitle"],
      href: "/dashboard/myjobs?tab=upcoming",
      icon: CalendarClock,
    },
    {
      id: "voca",
      labelKey: "dashboard.quickLaunchVocaTitle",
      descriptionKey: "dashboard.quickLaunchVocaDesc",
      icon: MessageSquare,
      onTrigger: () => open(),
    },
    {
      id: "jobs",
      labelKey: "dashboard.quickLaunchJobsTitle",
      descriptionKey: "dashboard.quickLaunchJobsDesc",
      href: "/dashboard/myjobs",
      icon: BriefcaseBusiness,
    },
    {
      id: "materials",
      labelKey: "dashboard.quickLaunchMaterialsTitle",
      descriptionKey: "dashboard.quickLaunchMaterialsDesc",
      keywords: "网申资料 application profile",
      href: "/dashboard/profile",
      icon: FolderOpen,
    },
    {
      id: "addTask",
      labelKey: "dashboard.quickLaunchAddTaskTitle",
      descriptionKey: "dashboard.quickLaunchAddTaskDesc",
      pathKeys: ["dashboard.quickLaunchTasksTitle", "dashboard.quickLaunchCreateForm"],
      href: "/dashboard/tasks?add-task=true",
      icon: ListTodo,
    },
    {
      id: "tasks",
      labelKey: "dashboard.quickLaunchTasksTitle",
      descriptionKey: "dashboard.quickLaunchTasksDesc",
      href: "/dashboard/tasks",
      icon: SquareCheckBig,
    },
    {
      id: "addQuestion",
      labelKey: "dashboard.quickLaunchAddQuestionTitle",
      descriptionKey: "questions.addQuestionDescription",
      pathKeys: ["dashboard.quickLaunchQuestionsTitle", "dashboard.quickLaunchCreateForm"],
      keywords: "新建面试题 面试题 题库 interview question",
      href: "/dashboard/questions?add-question=true",
      icon: Plus,
    },
    {
      id: "questions",
      keywords: "面试题 interview questions",
      labelKey: "dashboard.quickLaunchQuestionsTitle",
      descriptionKey: "dashboard.quickLaunchQuestionsDesc",
      href: "/dashboard/questions",
      icon: CircleHelp,
    },
    {
      id: "analytics",
      labelKey: "dashboard.quickLaunchAnalyticsTitle",
      descriptionKey: "dashboard.quickLaunchAnalyticsDesc",
      href: "/dashboard/analytics",
      icon: ChartColumn,
    },
    {
      id: "extensions",
      labelKey: "dashboard.quickLaunchExtensionsTitle",
      descriptionKey: "dashboard.quickLaunchExtensionsDesc",
      href: "/dashboard/extensions",
      icon: Puzzle,
    },
    {
      id: "decks",
      labelKey: "decks.title",
      descriptionKey: "decks.description",
      pathKeys: ["extensions.title", "decks.title"],
      keywords: "项目演说 演说 演讲 演示 演示文稿 幻灯片 PPT ppt 流程图 SOP sop 图解 讲稿 presentation deck slides slide deck studio",
      href: "/dashboard/extensions/decks",
      icon: Presentation,
    },
    {
      id: "extensionConnections",
      labelKey: "extensions.tabs.connections",
      pathKeys: ["extensions.title", "extensions.tabs.connections"],
      href: "/dashboard/extensions?tab=connections",
      icon: Puzzle,
    },
    {
      id: "extensionSkills",
      labelKey: "extensions.tabs.skills",
      pathKeys: ["extensions.title", "extensions.tabs.skills"],
      href: "/dashboard/extensions?tab=skills",
      icon: Sparkles,
    },
    {
      id: "extensionCompanion",
      labelKey: "extensions.tabs.companion",
      pathKeys: ["extensions.title", "extensions.tabs.companion"],
      href: "/dashboard/extensions?tab=companion",
      icon: Puzzle,
    },
    {
      id: "extensionNotion",
      labelKey: "extensions.notion.name",
      pathKeys: ["extensions.title", "extensions.tabs.connections"],
      href: "/dashboard/extensions/notion",
      icon: Files,
    },
    {
      id: "extensionFeishu",
      labelKey: "extensions.feishu.name",
      pathKeys: ["extensions.title", "extensions.tabs.connections"],
      href: "/dashboard/extensions/feishu",
      icon: Files,
    },
    {
      id: "extensionEmail",
      labelKey: "extensions.email.cardTitle",
      pathKeys: ["extensions.title", "extensions.tabs.connections"],
      keywords: "招聘邮件 recruiting email",
      href: "/dashboard/extensions/email",
      icon: Puzzle,
    },
    {
      id: "extensionAutoApply",
      labelKey: "extensions.autoApply.name",
      pathKeys: ["extensions.title", "extensions.tabs.companion"],
      href: "/dashboard/extensions/auto-apply",
      icon: ListTodo,
    },
    {
      id: "consultingNotes",
      labelKey: "consultingNotes.title",
      descriptionKey: "consultingNotes.description",
      pathKeys: ["extensions.title", "extensions.tabs.companion"],
      keywords: "职业咨询 咨询笔记 前辈 师兄 coffee chat mentor consulting notes highlight",
      href: "/dashboard/extensions/consulting-notes",
      icon: NotebookPen,
    },
    {
      id: "interview",
      labelKey: "interview.title",
      href: "/dashboard/interview",
      icon: MessageSquare,
    },
    {
      id: "startInterview",
      labelKey: "interview.startInterview",
      pathKeys: ["interview.title", "dashboard.quickLaunchCreateForm"],
      href: "/dashboard/interview/new",
      icon: Plus,
    },
    ...SETTINGS_SECTION_GROUPS.flatMap((group) =>
      group.sections.map((section) => ({
        id: "settings:" + section.id,
        labelKey: section.labelKey,
        pathKeys: ["settings.title", section.labelKey],
        keywords: [
          SETTINGS_SEARCH_KEYWORDS[section.id],
          translate("zh-CN", group.labelKey),
          translate("en", group.labelKey),
        ].join(" "),
        icon: section.icon,
        href: "/dashboard/settings?section=" + section.id,
      })),
    ),
    ...BUILT_IN_SKILLS.map((skill) => {
      const base = `extensions.skills.items.${skill.i18nKey}`;
      return {
        id: skillQuickShortcutId(skill.id),
        available: enabledIds.has(skill.id),
        labelKey: `${base}.name`,
        descriptionKey: `${base}.description`,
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
  ], [
    enabledIds,
    jobMutationsEnabled,
    jobsAbRead,
    open,
    openSkill,
    resumeV1Enabled,
  ]);

  const entryById = new Map(entries.map((entry) => [entry.id, entry]));
  const availableEntries = entries.filter((entry) => entry.available !== false);
  const availableIds = new Set(availableEntries.map((entry) => entry.id));
  const selectedIdSet = new Set(selectedIds);
  const pinnedEntries = selectedIds
    .map((id) => entryById.get(id))
    .filter((entry): entry is QuickShortcutItem => entry !== undefined);
  const visibleEntries = pinnedEntries.filter((entry) => availableIds.has(entry.id));
  // Add to-do is available even when the saved destinations are all gated.
  const fallbackEntry = entryById.get("addTask");
  const tiles = !visibleEntries.length && fallbackEntry ? [fallbackEntry] : visibleEntries;
  const terms = search.normalize("NFKC").toLowerCase().trim().split(/\s+/).filter(Boolean);
  const searchResults = terms.length
    ? availableEntries.filter((entry) => shortcutMatches(entry, terms))
    : [];
  const atMax = selectedIds.length >= MAX_QUICK_SHORTCUTS;
  const entryPath = (entry: QuickShortcutItem) =>
    entry.pathKeys?.map((key) => t(key)).join(" › ") ?? t(entry.descriptionKey ?? entry.labelKey);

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
        <Popover onOpenChange={(isOpen) => { if (!isOpen) setSearch(""); }}>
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
          <PopoverContent
            align="end"
            className="w-[min(24rem,calc(100vw_-_2rem))] p-3"
            onOpenAutoFocus={(event) => {
              event.preventDefault();
              searchInput.current?.focus();
            }}
          >
            <div className="flex flex-col gap-3">
              <div className="flex items-center justify-between gap-2 border-b pb-2">
                <span className="text-xs font-medium text-foreground">
                  {t("dashboard.quickLaunchSelectedCount", {
                    count: selectedIds.length,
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
              <div className="relative">
                <Search className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" aria-hidden="true" />
                <Input
                  ref={searchInput}
                  type="search"
                  aria-label={t("dashboard.quickLaunchSearchLabel")}
                  placeholder={t("dashboard.quickLaunchSearchPlaceholder")}
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.nativeEvent.isComposing) event.stopPropagation();
                  }}
                  className="h-9 pl-8 text-xs"
                />
              </div>
              {terms.length === 0 ? (
                <div className="flex flex-wrap gap-1.5">
                  {["Voca", t("settings.sections.aiServices"), t("dashboard.quickLaunchBackupExample")].map((example) => (
                    <Button key={example} type="button" variant="outline" size="sm" className="h-6 px-2 text-xs" onClick={() => {
                      setSearch(example);
                      searchInput.current?.focus();
                    }}>
                      {example}
                    </Button>
                  ))}
                </div>
              ) : (
                <div className="space-y-1">
                  {atMax && <p className="text-xs text-muted-foreground">{t("dashboard.quickLaunchFull")}</p>}
                  {!searchResults.length && <p role="status" className="text-xs text-muted-foreground">{t("dashboard.quickLaunchNoResults")}</p>}
                  <div role="group" aria-label={t("dashboard.quickLaunchResults")} className="max-h-[min(13rem,24vh)] space-y-1 overflow-y-auto">
                    {searchResults.map((entry) => (
                      <div key={entry.id} className="flex items-center gap-2 rounded-md border px-2 py-1.5">
                        <entry.icon className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                        <div className="min-w-0 flex-1 text-xs">
                          <div className="font-medium">{t(entry.labelKey)}</div>
                          <div className="text-muted-foreground">{entryPath(entry)}</div>
                        </div>
                        {selectedIdSet.has(entry.id) ? (
                          <span className="shrink-0 text-xs text-muted-foreground">{t("dashboard.quickLaunchAdded")}</span>
                        ) : (
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            data-testid={`quick-shortcut-add-${entry.id}`}
                            aria-label={t("dashboard.quickLaunchAddItem", { name: t(entry.labelKey) })}
                            disabled={atMax}
                            onClick={() => {
                              addShortcut(entry.id);
                              searchInput.current?.focus();
                            }}
                            className="size-7 shrink-0"
                          >
                            <Plus aria-hidden="true" />
                          </Button>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}
              <div className="max-h-[min(20rem,30vh)] overflow-y-auto pr-1">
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
                      <span className="min-w-0 flex-1 text-xs font-medium text-foreground">
                        <span className="block truncate">{t(entry.labelKey)}</span>
                        {!availableIds.has(entry.id) && (
                          <span className="block text-muted-foreground">{t("dashboard.quickLaunchUnavailable")}</span>
                        )}
                      </span>
                      <button
                        type="button"
                        data-testid={`quick-shortcut-move-up-${entry.id}`}
                        aria-label={t("dashboard.quickLaunchMoveUp", {
                          name: t(entry.labelKey),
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
                          name: t(entry.labelKey),
                        })}
                        disabled={index === pinnedEntries.length - 1}
                        onClick={() => moveShortcut(entry.id, "down")}
                        className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-30"
                      >
                        <ArrowDown className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        data-testid={`quick-shortcut-remove-${entry.id}`}
                        aria-label={t("dashboard.quickLaunchRemoveItem", {
                          name: t(entry.labelKey),
                        })}
                        disabled={!canRemoveQuickShortcut(entry.id, selectedIds, availableIds)}
                        onClick={() => removeShortcut(entry.id, availableIds)}
                        className="inline-flex h-6 w-6 items-center justify-center rounded bg-primary/10 text-primary hover:bg-primary/20 disabled:opacity-30"
                      >
                        <X className="h-3.5 w-3.5" aria-hidden="true" />
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </PopoverContent>
        </Popover>
      </div>
      <div className="grid min-w-0 grid-cols-[repeat(auto-fit,minmax(max(min(100%,12rem),calc((100%_-_2.5rem)/5)),1fr))] gap-2.5">
        {tiles.map((entry) => {
          const content = (
            <>
              <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-muted/70 text-foreground transition-colors group-hover:bg-background">
                <entry.icon className="h-4 w-4" aria-hidden="true" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-medium text-foreground">
                  {t(entry.labelKey)}
                </span>
                <span className="block truncate text-xs text-muted-foreground">
                  {entry.descriptionKey ? t(entry.descriptionKey) : entryPath(entry)}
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
