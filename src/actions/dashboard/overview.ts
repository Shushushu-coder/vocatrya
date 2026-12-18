import prisma from "@/lib/db";
import {
  addDaysToDateOnly,
  businessTimeAttentionIso,
  businessTimeFromColumns,
  dateOnlyUtcWindow,
  isDeadlineOverdue,
  todayDateOnly,
} from "@/lib/datetime";
import { getUserTimeZone } from "@/lib/userSettings/timeZone.server";
import { ATTEMPT_OUTCOME, PROCESS_STEP_CATEGORY, PROCESS_STEP_STATUS } from "@/lib/career/identities";
import {
  loadJobsBoardTotals,
  loadJobsExistence,
  loadUpcomingJobDeadlines,
  resolveJobsReadFamily,
} from "@/lib/career/jobsReadDispatch";
import { countFirstAppliedInWindowDays } from "@/lib/career/careerInsightsReadModel";
import { resolveResumeReadFamily } from "@/lib/career/resumeReadDispatch";
import {
  isUpcomingOverdue,
  listUpcomingApplicationEvents as queryUpcomingApplicationEvents,
  UPCOMING_EVENT_KIND,
} from "@/lib/career/upcomingReadModel";
import { requireUser } from "../shared";
import { jobsReadOrBlocked } from "./shared";

// The headline numbers on the overview page. Jobs-family metrics are
// mode-aware through jobsReadOrBlocked: a blocked family reports absent
// fields rather than fabricated zeros, matching the rest of the dashboard.
export type OverviewStats = {
  openTasks: number;
} & (
  | { jobsBlocked: true; inProgress?: never; applied7d?: never }
  | { jobsBlocked: false; inProgress: number; applied7d: number }
);

const OPEN_TASK_STATUSES = ["complete", "cancelled"];

export const getOverviewStats = async (): Promise<OverviewStats> => {
  const user = await requireUser();
  // Applied-in-window is an account-zone fact (G1/D4): the insights read
  // model owns the bucketing — never the host-zone getLocalDayRange.
  const timeZone = await getUserTimeZone(user.id);

  const [jobsResult, openTasks] = await Promise.all([
    jobsReadOrBlocked(async () => {
      const { family } = await resolveJobsReadFamily(prisma);
      const [totals, applied7d] = await Promise.all([
        // A blocked family rejects inside loadJobsBoardTotals before the
        // applied count resolves, so the placeholder is never surfaced.
        loadJobsBoardTotals(prisma, user.id),
        family === "blocked"
          ? Promise.resolve(0)
          : countFirstAppliedInWindowDays(
              prisma,
              user.id,
              family,
              timeZone,
              7,
            ),
      ]);
      return { inProgress: totals.inProgress, applied7d };
    }),
    prisma.task.count({
      where: { userId: user.id, status: { notIn: OPEN_TASK_STATUSES } },
    }),
  ]);

  if (jobsResult.blocked) {
    return { jobsBlocked: true, openTasks };
  }
  return {
    jobsBlocked: false,
    inProgress: jobsResult.data.inProgress,
    applied7d: jobsResult.data.applied7d,
    openTasks,
  };
};

// Adaptive overview state. "empty" is TRUE_EMPTY — the user provably holds
// no personal business records in any tracked domain, so the page offers
// the four starting points instead of an empty feed. "nonempty" is NORMAL.
// "unknown" means emptiness could not be proven (the jobs read family is
// blocked) and the page must degrade to the normal workbench rather than
// guess. Loading and query failures never reach a value here: reads are
// awaited before the page renders and errors propagate to the boundary, so
// neither can masquerade as a fresh user.
export type OverviewDataState = "empty" | "nonempty" | "unknown";

// Existence checks mirror the overview's tracked domains (positions, tasks,
// interview questions and sessions) — not the four metrics.
// History counts: an archived position, a completed task or a practice
// session all mean the user has started, even when every headline metric
// reads 0. Question rows installed from preset banks carry presetBankKey
// and are not the user's own records; soft-deleted questions are no longer
// records either.
export const getOverviewDataState = async (): Promise<OverviewDataState> => {
  const user = await requireUser();
  const [jobsResult, resumeFamily, tasks, questions, sessions] =
    await Promise.all([
      jobsReadOrBlocked(() => loadJobsExistence(prisma, user.id)),
      resolveResumeReadFamily(prisma),
      prisma.task.count({ where: { userId: user.id } }),
      prisma.question.count({
        where: { createdBy: user.id, presetBankKey: null, deletedAt: null },
      }),
      prisma.interviewSession.count({ where: { userId: user.id } }),
    ]);

  // Resume-side records join the "has started" evidence set so a user who
  // only built career materials or resume variants is not offered the
  // fresh-user starting points. A blocked resume family contributes no
  // evidence rather than fabricating it — the jobs family still owns the
  // unknown verdict below.
  let resumeRecords = 0;
  if (resumeFamily.family === "ab") {
    const [materials, variants] = await Promise.all([
      prisma.careerMaterialItem.count({
        where: { userId: user.id, archivedAt: null },
      }),
      prisma.resumeVariant.count({
        where: { userId: user.id, archivedAt: null },
      }),
    ]);
    resumeRecords = materials + variants;
  } else if (resumeFamily.family === "legacy") {
    resumeRecords = await prisma.resume.count({
      where: { profile: { userId: user.id } },
    });
  }

  if (tasks > 0 || questions > 0 || sessions > 0 || resumeRecords > 0) {
    return "nonempty";
  }
  if (jobsResult.blocked) {
    return "unknown";
  }
  return jobsResult.data > 0 ? "nonempty" : "empty";
};

// A single lightweight reminder row. `kind` drives the icon/link target;
// `at` is the attention instant (a DateOnly fact carries its day-start ISO
// for sorting) and `dateOn` marks a calendar-day fact the client renders
// with formatDateOnly — never as an instant.
export type OverviewReminder = {
  id: string;
  kind: "task" | "deadline" | "step";
  title: string;
  detail?: string;
  at: string;
  dateOn: string | null;
  href: string;
  overdue: boolean;
  completed?: boolean;
  interview?: boolean;
  taskDate?: "planned" | "due";
};

export type OverviewRemindersData = {
  reminders: OverviewReminder[];
  timeZone: string;
};

const REMINDER_LIMIT = 6;

/** Exclusive end of the account-zone "next 7 days" window as an ISO. */
function next7EndIso(now: Date, timeZone: string): string {
  return dateOnlyUtcWindow(
    addDaysToDateOnly(todayDateOnly(timeZone, now), 7),
    timeZone,
  ).endIsoExclusive;
}

// Conditional strip shown only when something concrete is due: soon-due
// tasks in every mode, plus application deadlines (legacy Job.dueDate) or
// upcoming process steps (A+B) inside the same window. DateOnly facts join
// by intersection with [now, next7End) — a due date still inside today is
// due, and yesterday's stays visible as overdue.
export const getOverviewReminders =
  async (): Promise<OverviewRemindersData> => {
    const user = await requireUser();
    const now = new Date();
    const timeZone = await getUserTimeZone(user.id);
    const endOn = addDaysToDateOnly(todayDateOnly(timeZone, now), 7);
    const reminders = await loadReminderFeed(user.id, timeZone, now, {
      endIso: next7EndIso(now, timeZone),
      endOn,
    });
    return { reminders: reminders.slice(0, REMINDER_LIMIT), timeZone };
  };

/** Exclusive end of the account-zone "today" window. */
function todayEndIso(now: Date, timeZone: string): string {
  return dateOnlyUtcWindow(todayDateOnly(timeZone, now), timeZone)
    .endIsoExclusive;
}

// Homepage mini agenda: everything due today plus still-open overdue items,
// unlimited so a busy day is never silently truncated.
export const getTodayAgenda = async (): Promise<OverviewRemindersData> => {
  const user = await requireUser();
  const now = new Date();
  const timeZone = await getUserTimeZone(user.id);
  const reminders = await loadReminderFeed(user.id, timeZone, now, {
    endIso: todayEndIso(now, timeZone),
    endOn: todayDateOnly(timeZone, now),
  });
  return { reminders, timeZone };
};

// The calendar includes dated history. Reminder consumers keep their open-only windows.
export const getCalendarEvents = async (): Promise<OverviewRemindersData> => {
  const user = await requireUser();
  const now = new Date();
  const timeZone = await getUserTimeZone(user.id);
  const reminders = await loadReminderFeed(user.id, timeZone, now, null);
  return { reminders, timeZone };
};

const LEGACY_UNBOUNDED_DAYS = 3650;

async function calendarInterviews(userId: string, timeZone: string, now: Date) {
  const steps = await prisma.applicationProcessStep.findMany({
    where: {
      category: PROCESS_STEP_CATEGORY.INTERVIEW,
      status: { not: PROCESS_STEP_STATUS.CANCELLED },
      applicationAttempt: { userId, archivedAt: null, jobOpportunity: { userId, archivedAt: null } },
    },
    select: {
      id: true, label: true, status: true, scheduledAt: true, completedAt: true,
      deadlineOn: true, deadlineAt: true, deadlinePrecision: true,
      applicationAttempt: { select: {
        outcome: true,
        jobOpportunity: { select: { id: true, title: true, company: { select: { label: true } } } },
      } },
    },
  });
  return steps.flatMap((step): OverviewReminder[] => {
    const { jobOpportunity: job, outcome } = step.applicationAttempt;
    const completed = step.status === PROCESS_STEP_STATUS.COMPLETED || step.completedAt !== null;
    const active = outcome === ATTEMPT_OUTCOME.ACTIVE || outcome === ATTEMPT_OUTCOME.OFFER;
    // Calendar placement follows the interview itself, even if a preparation deadline was earlier.
    const instant = step.scheduledAt ?? step.completedAt;
    const deadline = businessTimeFromColumns({
      dateOnly: step.deadlineOn, instant: step.deadlineAt, precision: step.deadlinePrecision,
    });
    const at = instant?.toISOString() ?? businessTimeAttentionIso(deadline, timeZone);
    if (!at) return [];
    return [{
      id: `event:${step.id}`, kind: "step", interview: true, completed,
      title: [job.company?.label, step.label].filter(Boolean).join(" · ") || job.title,
      detail: job.title, at,
      dateOn: !instant && deadline?.kind === "dateOnly" ? deadline.date : null,
      href: `/dashboard/myjobs/${job.id}`,
      overdue: active && !completed && (instant ? instant < now : isDeadlineOverdue(deadline, now, timeZone)),
    }];
  });
}

async function loadReminderFeed(
  userId: string,
  timeZone: string,
  now: Date,
  horizon: { endIso: string; endOn: string } | null,
): Promise<OverviewReminder[]> {
  const horizonEndIso = horizon?.endIso ?? null;
  // Legacy deadlines need a bounded window; "unbounded" means ten years.
  const horizonEnd = horizon
    ? new Date(horizon.endIso)
    : new Date(now.getTime() + LEGACY_UNBOUNDED_DAYS * 86_400_000);

    const [dueTasks, familyResult] = await Promise.all([
      prisma.task.findMany({
        where: {
          userId,
          status: horizon ? { notIn: OPEN_TASK_STATUSES } : { not: "cancelled" },
          OR: horizon
            ? [
                { dueDate: { not: null, lte: horizonEnd } },
                { dueOn: { not: null, lte: horizon.endOn } },
              ]
            : [{ dueDate: { not: null } }, { dueOn: { not: null } }, { todayPlanItems: { some: { userId } } }],
        },
        select: {
          id: true,
          title: true,
          dueDate: true,
          dueOn: true,
          duePrecision: true,
          status: true,
          todayPlanItems: horizon ? false : { where: { userId }, select: { plannedOn: true } },
        },
        // Both DateOnly and instant tasks must participate before the shared
        // attention sort and limit below; dueDate alone puts every DateOnly
        // ahead of timed tasks regardless of their actual due day.
      }),
      resolveJobsReadFamily(prisma),
    ]);

    const reminders: OverviewReminder[] = dueTasks.flatMap((task) => {
      const value = businessTimeFromColumns({
        dateOnly: task.dueOn,
        instant: task.dueDate,
        precision: task.duePrecision,
      });
      const attention = businessTimeAttentionIso(value, timeZone);
      const completed = task.status === "complete";
      const days = new Set(task.todayPlanItems?.map((item) => item.plannedOn));
      const entries: OverviewReminder[] = [];
      if (value && attention) {
        days.delete(value.kind === "dateOnly" ? value.date : todayDateOnly(timeZone, new Date(attention)));
        entries.push({
          id: `task:${task.id}`,
          kind: "task" as const,
          title: task.title,
          at: attention,
          dateOn: value.kind === "dateOnly" ? value.date : null,
          href: "/dashboard/tasks",
          overdue: !completed && isDeadlineOverdue(value, now, timeZone),
          ...(!horizon && { completed, taskDate: "due" as const }),
        });
      }
      for (const day of days) {
        entries.push({
          id: `plan:${task.id}:${day}`, kind: "task", title: task.title,
          taskDate: "planned", at: dateOnlyUtcWindow(day, timeZone).startIso, dateOn: day,
          href: "/dashboard/tasks", completed, overdue: false,
        });
      }
      return entries;
    });

    if (familyResult.family === "ab") {
      if (!horizon) reminders.push(...await calendarInterviews(userId, timeZone, now));
      const { events } = await queryUpcomingApplicationEvents(
        prisma,
        userId,
        timeZone,
      );
      for (const event of events) {
        if (!horizon && event.category === PROCESS_STEP_CATEGORY.INTERVIEW) continue;
        if (horizonEndIso !== null && event.attentionAt >= horizonEndIso) {
          continue;
        }
        reminders.push({
          id: `event:${event.processStepId ?? event.jobOpportunityId}`,
          kind:
            event.kind === UPCOMING_EVENT_KIND.APPLICATION_DEADLINE
              ? "deadline"
              : "step",
          title: event.roleTitle,
          detail: event.companyName ?? undefined,
          at: event.attentionAt,
          // A step can have both a scheduled instant and a DateOnly deadline.
          // Label the same carrier that supplied attentionAt, not a later date.
          dateOn:
            event.deadlineOn &&
            dateOnlyUtcWindow(event.deadlineOn, timeZone).startIso ===
              event.attentionAt
              ? event.deadlineOn
              : null,
          href: `/dashboard/myjobs/${event.jobOpportunityId}`,
          overdue: isUpcomingOverdue(event, now, timeZone),
        });
      }
    } else if (familyResult.family === "legacy") {
      const deadlines = await loadUpcomingJobDeadlines(prisma, userId, {
        start: now,
        end: horizonEnd,
      });
      for (const job of deadlines) {
        reminders.push({
          id: `deadline:${job.id}`,
          kind: "deadline",
          title: job.title,
          detail: job.company ?? undefined,
          at: job.dueDate.toISOString(),
          dateOn: null,
          href: `/dashboard/myjobs/${job.id}`,
          overdue: job.dueDate < now,
        });
      }
    }

    reminders.sort((a, b) => a.at.localeCompare(b.at));
    return reminders;
}
