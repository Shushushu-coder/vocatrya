import prisma from "@/lib/db";
import { formatDateOnly } from "@/lib/datetime";
import {
  loadCareerInsights,
  loadInsightTasks,
  type ApplicationDayCount,
  type InsightBoard,
  type InsightDetails,
  type InsightsFamily,
} from "@/lib/career/careerInsightsReadModel";
import type { JobStatusCount } from "@/lib/career/jobsReadDispatch";
import { JOBS_READ_UNAVAILABLE_CODE } from "@/lib/career/jobsReadDispatch";
import { getUserTimeZone } from "@/lib/userSettings/timeZone.server";
import { DEFAULT_LOCALE, type Locale } from "@/i18n/config";
import { requireUser } from "../shared";
import { jobsReadOrBlocked } from "./shared";

// CAREER-INSIGHTS dashboard payload (frozen contract §6.1): one action call
// supplies every analytics surface — board totals, trend windows, heatmap and
// status distribution — plus the family-independent M6/M7 partials that a
// blocked jobs family still serves. The account zone is resolved once here
// and passed into the read model (DateTime contract D4).

export type InsightTrendDatum = { day: string; value: number };

export type InsightTrendWindow = {
  days: InsightTrendDatum[];
  /** M3 window total: positions whose first-application day fell inside. */
  total: number;
};

export type InsightFollowUps = {
  total: number;
  overdueCount: number;
  /** D7: blocked families only serve the task half — the UI labels it. */
  tasksOnly: boolean;
};

export type CareerInsightsData = {
  family: InsightsFamily;
  migratedOrigin: boolean;
  awaitingReflectionInterviews: number | null;
  board: InsightBoard;
  statusDistribution: JobStatusCount[];
  interviewTrend?: InsightTrendWindow;
  trend7: InsightTrendWindow;
  trend30: InsightTrendWindow;
  calendarByYear: Record<string, { day: string; value: number }[]>;
};

export type CareerInsightsPayload =
  | {
      blocked: false;
      code?: never;
      message?: never;
      details?: Partial<InsightDetails>;
      openTasks: number;
      followUps: InsightFollowUps;
      data: CareerInsightsData;
    }
  | {
      blocked: true;
      code: typeof JOBS_READ_UNAVAILABLE_CODE;
      message: string;
      details?: Partial<InsightDetails>;
      openTasks: number;
      followUps: InsightFollowUps;
      data?: never;
    };

function trendWindow(
  days: ApplicationDayCount[],
  locale: Locale,
): InsightTrendWindow {
  return {
    days: days.map((row) => ({
      // Day labels are calendar facts: formatDateOnly anchors the DateOnly
      // through UTC so the label can never drift off the account-zone day.
      day: formatDateOnly(row.date, locale, {
        year: undefined,
        month: "short",
        day: "numeric",
        weekday: "short",
      }),
      value: row.count,
    })),
    total: days.reduce((sum, row) => sum + row.count, 0),
  };
}

export const getCareerInsights = async (
  locale: Locale = DEFAULT_LOCALE,
): Promise<CareerInsightsPayload> => {
  const user = await requireUser();
  const timeZone = await getUserTimeZone(user.id);
  const now = new Date();

  const jobsResult = await jobsReadOrBlocked(() =>
    loadCareerInsights(prisma, user.id, { timeZone, now }),
  );

  if (jobsResult.blocked) {
    // D7: the task half of M6 is still real data under a blocked family.
    const tasks = await loadInsightTasks(prisma, user.id, {
      timeZone,
      now,
    });
    return {
      blocked: true,
      code: jobsResult.code,
      message: jobsResult.message,
      openTasks: tasks.openTasks.length,
      details: { openTasks: tasks.openTasks, followUps: tasks.followUps },
      followUps: { ...tasks.counts, tasksOnly: true },
    };
  }

  const data = jobsResult.data;
  const calendarByYear: CareerInsightsData["calendarByYear"] = {};
  for (const row of data.calendarDays365) {
    const year = row.date.slice(0, 4);
    (calendarByYear[year] ??= []).push({ day: row.date, value: row.count });
  }

  return {
    blocked: false,
    openTasks: data.details.openTasks.length,
    details: data.details,
    followUps: {
      total: data.followUps.total,
      overdueCount: data.followUps.overdueCount,
      tasksOnly: false,
    },
    data: {
      family: data.family,
      migratedOrigin: data.migratedOrigin,
      awaitingReflectionInterviews: data.awaitingReflectionInterviews,
      board: data.board,
      statusDistribution: data.statusDistribution,
      interviewTrend:
        data.family === "ab"
          ? trendWindow(data.interviewDays, locale)
          : undefined,
      trend7: trendWindow(data.trendWindow7, locale),
      trend30: trendWindow(data.trendWindow30, locale),
      calendarByYear,
    },
  };
};
