"use client";

import Link from "next/link";
import {
  Activity,
  ChevronRight,
  Award,
  BellRing,
  BriefcaseBusiness,
  Building2,
  CalendarClock,
  ListTodo,
  MessagesSquare,
  NotebookPen,
  Send,
  type LucideIcon,
} from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogTrigger,
  DialogDescription,
} from "@/components/ui/dialog";
import type { InsightDetails } from "@/lib/career/careerInsightsReadModel";
import { getLocalizedJobStatus, useI18n } from "@/i18n";
import type { CareerInsightsPayload } from "@/actions/dashboard/insights";
import JobsUnavailableNotice from "./JobsUnavailableNotice";

// Analytics board headline metrics (CAREER-INSIGHTS contract M1–M7). A
// blocked jobs family renders em-dashes plus the explicit notice — never
// fabricated zeros — while the family-independent M6 task half and M7 still
// show real numbers and their task details.
export default function BoardTotals({
  insights,
}: {
  insights: CareerInsightsPayload;
}) {
  const { t, formatNumber } = useI18n();
  const blocked = insights.blocked;
  const board = blocked ? null : insights.data.board;
  const family = blocked ? null : insights.data.family;
  const migratedOrigin = !blocked && insights.data.migratedOrigin;
  const followUps = insights.followUps;

  const followUpSecondary = [
    followUps.overdueCount > 0
      ? t("dashboard.followUpsOverdue", { count: followUps.overdueCount })
      : null,
    followUps.tasksOnly ? t("dashboard.followUpsTasksOnly") : null,
  ]
    .filter(Boolean)
    .join(" · ");

  const items: MetricCard[] = [
    {
      key: "total",
      icon: BriefcaseBusiness,
      label: t("dashboard.statTotal"),
      value: board?.total ?? null,
    },
    {
      key: "inProgress",
      icon: Activity,
      label: t("dashboard.metricInProgress"),
      value: board?.inProgress ?? null,
    },
    {
      key: "applied",
      icon: Send,
      label: t("dashboard.statApplied"),
      value: board?.appliedPositions ?? null,
      secondary:
        board == null
          ? null
          : board.appliedAttempts === null
            ? t("dashboard.statAppliedAttemptsUnavailable")
            : t("dashboard.appliedAttemptsLine", {
                count: board.appliedAttempts,
              }),
    },
  ];

  if (board?.interview.scope === "rounds") {
    items.push(
      {
        // Keep the observable `board-total-interviews` id — the label now
        // names the round unit honestly instead of the metric id.
        key: "interviews",
        icon: MessagesSquare,
        label: t("dashboard.statInterviewRoundsDone"),
        value: board.interview.completedRounds,
      },
      {
        key: "interviewedCompanies",
        icon: Building2,
        label: t("dashboard.statInterviewedCompanies"),
        value: board.interview.interviewedCompanies,
      },
      {
        key: "interviewScheduled",
        icon: CalendarClock,
        label: t("dashboard.statInterviewRoundsScheduled"),
        value: board.interview.scheduledRounds,
      },
    );
  } else {
    // Legacy degrade: a position-unit count, labelled as such (D2). A blocked
    // family shows the same single card as an em-dash placeholder.
    items.push({
      key: "interviews",
      icon: MessagesSquare,
      label:
        board?.interview.scope === "positions"
          ? t("dashboard.statInterviewingPositions")
          : t("dashboard.statInterviews"),
      value:
        board?.interview.scope === "positions"
          ? board.interview.interviewingPositions
          : null,
      secondary:
        board?.interview.scope === "positions"
          ? t("dashboard.statInterviewingPositionsNote")
          : null,
    });
  }

  items.push(
    {
      key: "offers",
      icon: Award,
      label: t("dashboard.statOffersCurrent"),
      value: board?.offersCurrent ?? null,
    },
    // M9 conditional metric (frozen §2.10/D9): present only while the ab
    // read surface serves the debrief domain count — legacy/blocked and
    // read failures leave the block absent, never a placeholder.
    ...(blocked || insights.data.awaitingReflectionInterviews == null
      ? []
      : [
          {
            key: "awaitingReflection" as const,
            icon: NotebookPen,
            label: t("dashboard.statAwaitingReflection"),
            value: insights.data.awaitingReflectionInterviews,
          },
        ]),
    {
      key: "followUps",
      icon: BellRing,
      label: t("dashboard.statFollowUps"),
      value: followUps.total,
      secondary: followUpSecondary || null,
    },
    {
      key: "openTasks",
      icon: ListTodo,
      label: t("dashboard.metricOpenTasks"),
      value: insights.openTasks,
    },
  );

  const cardBody = (item: MetricCard) => (
    <CardContent className="flex min-w-0 items-center gap-3 p-4">
      <item.icon className="h-5 w-5 shrink-0 text-muted-foreground" />
      <div className="min-w-0">
        <p className="truncate text-sm text-muted-foreground">{item.label}</p>
        <p className="text-2xl font-semibold tabular-nums">
          {item.value == null ? "—" : formatNumber(item.value)}
        </p>
        {item.secondary ? (
          <p className="truncate text-xs text-muted-foreground">
            {item.secondary}
          </p>
        ) : null}
      </div>
    </CardContent>
  );

  return (
    <div className="grid min-w-0 gap-4">
      <div className="grid min-w-0 grid-cols-2 gap-4 xl:grid-cols-4">
        {items.map((item) => {
          const rows = insights.details?.[item.key];
          return (
            <Card key={item.key} data-testid={`board-total-${item.key}`}>
              {rows && item.value != null ? (
                <Dialog>
                  <DialogTrigger asChild>
                    <button
                      type="button"
                      className="flex h-full w-full cursor-pointer items-center rounded-xl text-left transition-colors hover:bg-muted/50 focus-visible:outline-2 focus-visible:outline-ring"
                    >
                      {cardBody(item)}
                    </button>
                  </DialogTrigger>
                  <DialogContent className="max-w-[min(36rem,94vw)] rounded-xl">
                    <DialogTitle>
                      {item.label} · {formatNumber(item.value)}
                    </DialogTitle>
                    <DialogDescription>
                      {rows.length === 0
                        ? t("dashboard.noMetricRows")
                        : item.key === "followUps"
                          ? t("dashboard.followUpScope")
                          : item.secondary || t("dashboard.metricDetails")}
                    </DialogDescription>
                    <MetricRows rows={rows} canonical={family === "ab"} />
                  </DialogContent>
                </Dialog>
              ) : (
                cardBody(item)
              )}
            </Card>
          );
        })}
      </div>
      {blocked ? <JobsUnavailableNotice /> : null}
      {family === "ab" ? (
        <div className="space-y-1" data-testid="board-insights-footnotes">
          <p className="text-xs text-muted-foreground">
            {t("dashboard.insightsExcludeArchived")}
          </p>
          {migratedOrigin ? (
            <p className="text-xs text-muted-foreground">
              {t("dashboard.insightsMigratedRounds")}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

type MetricCard = {
  key: keyof InsightDetails;
  icon: LucideIcon;
  label: string;
  value: number | null;
  secondary?: string | null;
};

function MetricRows({
  rows,
  canonical,
}: {
  rows: InsightDetails["total"];
  canonical: boolean;
}) {
  const { t } = useI18n();
  return (
    <>
      {rows.length > 0 && (
        <ul className="max-h-[60vh] min-w-0 divide-y overflow-y-auto">
          {rows.map((row, index) => {
            const status =
              canonical && row.status === "offer-declined"
                ? t("dashboard.statusOfferDeclinedNeutral")
                : row.status && getLocalizedJobStatus(row.status, t);
            const body = (
              <>
                <span className="min-w-0 flex-1 break-words">
                  <span className="block font-medium">
                    {[row.company, row.title].filter(Boolean).join(" · ")}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {row.roundCount != null
                      ? [
                          t("dashboard.interviewedCompanyRounds", {
                            count: row.roundCount,
                          }),
                          status,
                        ]
                          .filter(Boolean)
                          .join(" · ")
                      : row.label || status || (!row.jobId && t("nav.tasks"))}
                  </span>
                </span>
                {row.date && (
                  <span className="text-xs tabular-nums text-muted-foreground">
                    {row.date}
                  </span>
                )}
              </>
            );
            return (
              <li key={index}>
                {row.jobId ? (
                  <Link
                    href={`/dashboard/myjobs/${encodeURIComponent(row.jobId)}`}
                    className="flex items-center gap-2 rounded-md px-2 py-3 text-sm hover:bg-muted"
                  >
                    {body}
                    <ChevronRight className="size-4 shrink-0" />
                  </Link>
                ) : (
                  <div className="flex items-center gap-2 px-2 py-3 text-sm">
                    {body}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {rows.some((row) => !row.jobId) && (
        <Link
          className="text-sm text-primary hover:underline"
          href="/dashboard/tasks"
        >
          {t("dashboard.manageTasks")}
        </Link>
      )}
    </>
  );
}
