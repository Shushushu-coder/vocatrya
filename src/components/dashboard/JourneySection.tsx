"use client";

import Link from "next/link";
import {
  BriefcaseBusiness,
  CalendarClock,
  ChevronRight,
  CircleHelp,
  Files,
  FileText,
  FolderOpen,
  GraduationCap,
  History,
  ListTodo,
  MessageSquare,
  NotebookPen,
  Plus,
  type LucideIcon,
} from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { useAgentChat } from "@/components/agent/AgentChatProvider";
import { useCareerSurfaces } from "@/context/CareerSurfacesContext";
import { useCompanionAppearance } from "@/context/CompanionAppearanceContext";
import { useI18n } from "@/i18n";
import {
  COMPANION_COLORS,
  JOURNEY_STAGE_TO_ROLE,
} from "@/lib/appearance/companions";
import { cn } from "@/lib/utils";
import { journeyText, type JourneyCopySlot } from "./journeyCopy";

type JourneyEntry = {
  key: string;
  labelKey: string;
  href: string;
  icon: LucideIcon;
  // Retired inside the desktop shell via the data-desktop CSS gate; the
  // web build keeps showing the entry.
  desktopHidden?: boolean;
};

type JourneyStage = {
  key: "prepare" | "act" | "review";
  icon: LucideIcon;
  titleKey: string;
  descSlot: JourneyCopySlot;
  entries: JourneyEntry[];
};

// The Agent slot stays a single open() entry (frozen §9 D7). VOCA-S3 opens
// the global Voca assistant with the stage skill pre-mounted: prepare →
// career-advisor, act → action-pilot, review → interview-coach. Still no
// send, no conversation.
// Stage colors are driven by the shared companion appearance palette
// (defaults match the original Blue / Green / Purple stage tints).
const STAGE_AGENT_ROLE = JOURNEY_STAGE_TO_ROLE;
const STAGE_AGENT_SKILL = {
  prepare: "career-advisor",
  act: "action-pilot",
  review: "interview-coach",
} as const;

// O1 welcome + O2 journey cards (frozen contract §2.1/§2.2, UI-RC-OVERVIEW
// D2). The three stages map to real routes; gated entries follow the same
// capability policy as GettingStarted/CreateMenu — hidden, never disabled.
// The Agent slot is a single open() entry (frozen §9 D7): it only unfolds
// the existing panel — no conversation, message, or prefilled context. With
// multi-agent landed it passes the stage's role through the same entry
// (MULTI-AGENT contract §6.2).
export default function JourneySection({
  jobsAbRead,
}: {
  jobsAbRead: boolean;
}) {
  const { t } = useI18n();
  const { open } = useAgentChat();
  const { jobMutationsEnabled, resumeV1Enabled } = useCareerSurfaces();
  const { getRoleStyle } = useCompanionAppearance();

  const stages: JourneyStage[] = [
    {
      key: "prepare",
      icon: FileText,
      titleKey: "dashboard.journeyPrepareTitle",
      descSlot: "prepareDesc",
      entries: [
        {
          key: "materials",
          labelKey: "dashboard.journeyEntryMaterials",
          href: "/dashboard/profile",
          icon: FolderOpen,
        },
        ...(resumeV1Enabled
          ? [
              {
                key: "resumes",
                labelKey: "dashboard.journeyEntryResumes",
                href: "/dashboard/profile/resumes",
                icon: Files,
              },
            ]
          : []),
        {
          key: "questions",
          labelKey: "dashboard.journeyEntryQuestions",
          href: "/dashboard/questions",
          icon: CircleHelp,
        },
      ],
    },
    {
      key: "act",
      icon: BriefcaseBusiness,
      titleKey: "dashboard.journeyActTitle",
      descSlot: "actDesc",
      entries: [
        {
          key: "jobs",
          labelKey: "dashboard.journeyEntryJobs",
          href: "/dashboard/myjobs",
          icon: BriefcaseBusiness,
        },
        ...(jobMutationsEnabled
          ? [
              {
                key: "addJob",
                labelKey: "dashboard.journeyEntryAddJob",
                href: "/dashboard/myjobs?add-job=true",
                icon: Plus,
              },
            ]
          : []),
        ...(jobsAbRead
          ? [
              {
                key: "upcoming",
                labelKey: "dashboard.journeyEntryUpcoming",
                href: "/dashboard/myjobs?tab=upcoming",
                icon: CalendarClock,
              },
            ]
          : []),
        {
          key: "tasks",
          labelKey: "dashboard.journeyEntryTasks",
          href: "/dashboard/tasks",
          icon: ListTodo,
        },
        {
          key: "addTask",
          labelKey: "dashboard.journeyEntryAddTask",
          href: "/dashboard/tasks?add-task=true",
          icon: Plus,
        },
      ],
    },
    {
      key: "review",
      icon: History,
      titleKey: "dashboard.journeyReviewTitle",
      descSlot: "reviewDesc",
      entries: [
        {
          key: "reflection",
          labelKey: "dashboard.journeyEntryReflection",
          // Explanatory entry: real debriefs live on each position's detail
          // page (timeline tab under the ab read family); the R6 suggestion
          // carries the concrete deep link once its read model lands.
          href: "/dashboard/myjobs",
          icon: NotebookPen,
        },
        {
          key: "practice",
          labelKey: "dashboard.journeyEntryInterview",
          href: "/dashboard/interview",
          icon: GraduationCap,
          desktopHidden: true,
        },
      ],
    },
  ];

  return (
    <section data-testid="journey-overview" className="grid min-w-0 gap-3">
      <div className="min-w-0">
        <h2 className="text-base font-semibold text-foreground">
          {t("dashboard.journeyTitle")}
        </h2>
        <p className="mt-0.5 text-sm text-muted-foreground">
          {journeyText(t, "intro")}
        </p>
      </div>
      <div className="grid min-w-0 grid-cols-1 items-start gap-4 @md/main:grid-cols-2 @3xl/main:grid-cols-3">
        {stages.map((stage) => {
          const agentRole = STAGE_AGENT_ROLE[stage.key];
          const roleStyle = getRoleStyle(agentRole);
          const tone = COMPANION_COLORS[roleStyle.color].stageTone;
          const agentLabel = t("dashboard.journeyAskAgent");
          return (
            <Card
              key={stage.key}
              data-testid={`journey-stage-${stage.key}`}
              data-stage-color={roleStyle.color}
              className={tone.card}
            >
              <CardContent className="flex flex-col gap-3 px-4 py-4">
                <div className="flex items-center gap-2">
                  <stage.icon
                    className={cn("h-4 w-4 shrink-0", tone.icon)}
                  />
                  <h3 className={cn("text-sm font-semibold", tone.title)}>
                    {t(stage.titleKey)}
                  </h3>
                </div>
                <p className={cn("text-xs", tone.desc)}>
                  {journeyText(t, stage.descSlot)}
                </p>
                <div className="grid gap-1">
                  {stage.entries.map((entry) => (
                    <Link
                      key={entry.key}
                      href={entry.href}
                      data-testid={`journey-entry-${stage.key}-${entry.key}`}
                      className={cn(
                        "flex min-w-0 items-center gap-2 rounded-md px-2.5 py-2 text-sm font-medium transition-colors focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring",
                        tone.entry,
                        entry.desktopHidden && "desktop-hidden",
                      )}
                    >
                      <entry.icon
                        className={cn("h-4 w-4 shrink-0", tone.entryIcon)}
                        aria-hidden
                      />
                      <span className="truncate">{t(entry.labelKey)}</span>
                      <ChevronRight
                        className={cn(
                          "ml-auto h-4 w-4 shrink-0",
                          tone.chevron,
                        )}
                        aria-hidden
                      />
                    </Link>
                  ))}
                </div>
                <button
                  type="button"
                  data-testid={`journey-agent-${stage.key}`}
                  title={agentLabel}
                  onClick={() => open({ skill: STAGE_AGENT_SKILL[stage.key] })}
                  className={cn(
                    "flex w-full min-w-0 items-center gap-1.5 rounded-md px-2 py-1.5 text-left text-sm focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring",
                    tone.agent,
                  )}
                >
                  <MessageSquare className="h-3.5 w-3.5 shrink-0" />
                  <span className="min-w-0 truncate">{agentLabel}</span>
                </button>
              </CardContent>
            </Card>
          );
        })}
      </div>
    </section>
  );
}
