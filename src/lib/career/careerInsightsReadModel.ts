import type { PrismaClient } from "@prisma/client";
import {
  addDaysToDateOnly,
  businessTimeFromColumns,
  compareDateOnly,
  dateOnlyUtcWindow,
  instantToWallTime,
  isDeadlineOverdue,
  todayDateOnly,
  toInstantIso,
  type DateOnlyString,
} from "@/lib/datetime";
import { CareerRuntimeError } from "./errors";
import {
  CAREER_RUNTIME_MODE,
  PROCESS_STEP_CATEGORY,
  PROCESS_STEP_STATUS,
} from "./identities";
import { APPLIED_ATTEMPT_WHERE } from "./applicationFact";
import { isAbJobReadMode } from "./jobsReadCapabilities";
import {
  JOBS_READ_UNAVAILABLE_CODE,
  loadInsightPositions,
  type JobStatusCount,
  type JobsReadFamily,
} from "./jobsReadDispatch";
import { CAREER_DATA_ORIGIN, resolveCareerRuntimeMode } from "./runtimeMode";
import {
  bucketUpcomingApplicationEvents,
  listAwaitingReflectionInterviews,
  listUpcomingApplicationEvents,
  UPCOMING_BUCKET_ID,
} from "./upcomingReadModel";
import { CAREER_JOBS_UNAVAILABLE_MESSAGE } from "./userMessages";

// CAREER-INSIGHTS read model (frozen contract P2_CAREER_INSIGHTS_CONTRACT_PROPOSAL).
// Owns the metric semantics for the /dashboard/analytics board and the
// overview O5 digest slot: counting units, family-specific sources, archive
// scope, account-time-zone windows and per-day bucketing (G1 fix, D4), the
// M4a/M4b interview-round split (D2), M2b attempt-level applications (D1),
// the untruncated M6 follow-up counts (D7) and the migrated-origin footnote
// flag (G7). Blocked jobs families reject with JOBS_READ_UNAVAILABLE — the
// action boundary wraps that into a typed degraded result and still serves
// the jobs-independent parts (M7, the task half of M6).

export type CareerInsightsOptions = {
  /** Account zone, resolved once at the action boundary via getUserTimeZone. */
  timeZone: string;
  /** Injectable clock for deterministic tests. */
  now?: Date;
  env?: NodeJS.ProcessEnv;
};

export type InsightsFamily = Exclude<JobsReadFamily, "blocked">;

export type ApplicationDayCount = {
  /** Account-zone calendar day, "YYYY-MM-DD". */
  date: DateOnlyString;
  count: number;
};

export type FollowUpCounts = {
  total: number;
  overdueCount: number;
};

export type InsightInterviewMetric =
  | {
      // A+B: interview PROCESS STEP counts — a round unit, not a position unit.
      scope: "rounds";
      /** M4a: INTERVIEW steps at status COMPLETED. EVIDENCED migration rows
       *  are not COMPLETED and therefore never counted (D2). */
      completedRounds: number;
      /** Distinct companies with at least one COMPLETED interview round. */
      interviewedCompanies: number;
      /** M4b: INTERVIEW steps at PENDING/IN_PROGRESS — scheduled or in flight. */
      scheduledRounds: number;
    }
  | {
      // Legacy has no round entity: degrade to positions currently at the
      // "interview" status value, labelled as a position unit in the UI (D2).
      scope: "positions";
      interviewingPositions: number;
    };

export type InsightBoard = {
  /** Unarchived positions (ab) / non-dismissed Job rows (legacy). */
  total: number;
  /** M1: positions whose derived/current status is not terminal. */
  inProgress: number;
  /** M2: positions ever applied, active scope (excludes archived). */
  appliedPositions: number;
  /** M2b: attempt-level application count — A+B only, null for legacy. */
  appliedAttempts: number | null;
  /** M4: interview rounds (ab) or degraded interviewing positions (legacy). */
  interview: InsightInterviewMetric;
  /** M5: positions currently in offer / offer-accepted (snapshot, not cumulative). */
  offersCurrent: number;
};

export type CareerInsightsRead = {
  details: InsightDetails;
  interviewDays: ApplicationDayCount[];
  family: InsightsFamily;
  /** G7 footnote trigger: migrated accounts carry only one synthetic
   *  EVIDENCED step, so M4a systematically under-reads. */
  migratedOrigin: boolean;
  board: InsightBoard;
  /** M8: current snapshot distribution (ab: derived uiStatus; legacy: Status.value). */
  statusDistribution: JobStatusCount[];
  /** All-time first-application day counts in account-zone days, ascending.
   *  Position-level unit: each position contributes its MIN(submittedAt)
   *  (ab) or appliedDate (legacy) once — submissions under an archived
   *  parent still count here (frozen archive contract D2 historical fact). */
  firstAppliedByDay: ApplicationDayCount[];
  /** M3 windows as complete day series (zero-filled) in account-zone days. */
  trendWindow7: ApplicationDayCount[];
  trendWindow30: ApplicationDayCount[];
  /** Sparse day counts inside the last 365 account-zone days for the heatmap. */
  calendarDays365: ApplicationDayCount[];
  /** M6: overdue + today + next-7-days items — jobs events plus due tasks. */
  followUps: FollowUpCounts;
  /** M9 is absent when the debrief domain is unavailable. */
  awaitingReflectionInterviews: number | null;
};

export type InsightRow = {
  title: string;
  jobId?: string;
  company?: string | null;
  label?: string;
  status?: string;
  date?: string | null;
  roundCount?: number;
};

export type InsightDetails = Record<
  | "total"
  | "inProgress"
  | "applied"
  | "offers"
  | "interviews"
  | "interviewedCompanies"
  | "interviewScheduled"
  | "awaitingReflection"
  | "followUps"
  | "openTasks",
  InsightRow[]
>;

const OPEN_TASK_STATUSES = ["complete", "cancelled"] as const;

function rejectBlocked(): never {
  throw new CareerRuntimeError(
    JOBS_READ_UNAVAILABLE_CODE,
    CAREER_JOBS_UNAVAILABLE_MESSAGE,
  );
}

// Family + origin from one runtime resolution — the family mapping mirrors
// resolveJobsReadFamily exactly (blocked mode, A+B read capability, then the
// fresh-origin guard) so origin stays available for the migrated footnote
// without resolving the runtime twice.
async function resolveInsightsFamily(
  db: PrismaClient | object,
  env: NodeJS.ProcessEnv,
): Promise<{ family: JobsReadFamily; migratedOrigin: boolean }> {
  const runtime = await resolveCareerRuntimeMode(db, { env });
  const migratedOrigin = runtime.origin === CAREER_DATA_ORIGIN.migrated;
  if (runtime.mode === CAREER_RUNTIME_MODE.BLOCKED) {
    return { family: "blocked", migratedOrigin };
  }
  if (isAbJobReadMode(runtime.mode, runtime.rolloutScope)) {
    return { family: "ab", migratedOrigin };
  }
  if (runtime.origin === CAREER_DATA_ORIGIN.fresh) {
    return { family: "blocked", migratedOrigin };
  }
  return { family: "legacy", migratedOrigin };
}

/**
 * M7-adjacent half of M6: unfinished tasks due within the next 7 account-zone
 * days including overdue — the untruncated counterpart of the reminder list's
 * task branch. Family-independent, so a blocked jobs family can still serve
 * this part (D7 tasksOnly scope).
 */
export async function loadDueTaskFollowUps(
  db: PrismaClient,
  userId: string,
  options: Pick<CareerInsightsOptions, "timeZone" | "now">,
): Promise<FollowUpCounts> {
  return (await loadInsightTasks(db, userId, options)).counts;
}

export async function loadInsightTasks(
  db: PrismaClient,
  userId: string,
  options: Pick<CareerInsightsOptions, "timeZone" | "now">,
) {
  const now = options.now ?? new Date();
  const { timeZone } = options;
  const endOn = addDaysToDateOnly(todayDateOnly(timeZone, now), 7);
  const end = new Date(dateOnlyUtcWindow(endOn, timeZone).endIsoExclusive);
  const tasks = await db.task.findMany({
    where: { userId, status: { notIn: [...OPEN_TASK_STATUSES] } },
    select: { title: true, dueDate: true, dueOn: true, duePrecision: true },
    orderBy: { createdAt: "desc" },
  });
  const openTasks: InsightRow[] = [];
  const followUps: InsightRow[] = [];
  let overdueCount = 0;
  for (const task of tasks) {
    const value = businessTimeFromColumns({
      dateOnly: task.dueOn,
      instant: task.dueDate,
      precision: task.duePrecision,
    });
    const date =
      value?.kind === "instant"
        ? instantToWallTime(value.iso, timeZone).date
        : value?.date;
    const row = { title: task.title, date };
    openTasks.push(row);
    if (!value) continue;
    if (
      value.kind === "dateOnly" ? value.date > endOn : new Date(value.iso) > end
    )
      continue;
    followUps.push(row);
    if (isDeadlineOverdue(value, now, timeZone)) overdueCount++;
  }
  return {
    openTasks,
    followUps,
    counts: { total: followUps.length, overdueCount },
  };
}

async function loadFirstAppliedDayCounts(
  db: PrismaClient,
  userId: string,
  family: InsightsFamily,
  timeZone: string,
): Promise<ApplicationDayCount[]> {
  const firstAts: Date[] = [];
  if (family === "ab") {
    const rows = await db.applicationAttempt.groupBy({
      by: "jobOpportunityId",
      where: {
        userId,
        archivedAt: null,
        submittedAt: { not: null },
        jobOpportunity: { userId },
      },
      _min: { submittedAt: true },
    });
    for (const row of rows) {
      if (row._min.submittedAt) firstAts.push(row._min.submittedAt);
    }
  } else {
    const rows = await db.job.findMany({
      where: { userId, applied: true, appliedDate: { not: null } },
      select: { appliedDate: true },
    });
    for (const row of rows) {
      if (row.appliedDate) firstAts.push(row.appliedDate);
    }
  }

  const counts = new Map<DateOnlyString, number>();
  for (const at of firstAts) {
    const day = instantToWallTime(toInstantIso(at), timeZone).date;
    counts.set(day, (counts.get(day) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([date, count]) => ({ date, count }))
    .sort((a, b) => compareDateOnly(a.date, b.date));
}

/**
 * M3 window member count for the overview O5 card: positions whose
 * first-application day falls in the last `days` account-zone days
 * including today. Same facts and account-zone bucketing as the analytics
 * trend (G1/D4) — callers must not substitute the host-zone
 * getLocalDayRange window.
 */
export async function countFirstAppliedInWindowDays(
  db: PrismaClient,
  userId: string,
  family: InsightsFamily,
  timeZone: string,
  days: number,
  now?: Date,
): Promise<number> {
  const today = todayDateOnly(timeZone, now ?? new Date());
  const start = addDaysToDateOnly(today, -(days - 1));
  const byDay = await loadFirstAppliedDayCounts(db, userId, family, timeZone);
  let total = 0;
  for (const row of byDay) {
    if (compareDateOnly(row.date, start) >= 0) total += row.count;
  }
  return total;
}

function windowDaySeries(
  byDay: ApplicationDayCount[],
  today: DateOnlyString,
  days: number,
): ApplicationDayCount[] {
  const start = addDaysToDateOnly(today, -(days - 1));
  const byDate = new Map(byDay.map((row) => [row.date, row.count]));
  const series: ApplicationDayCount[] = [];
  for (let i = 0; i < days; i += 1) {
    const date = addDaysToDateOnly(start, i);
    series.push({ date, count: byDate.get(date) ?? 0 });
  }
  return series;
}

/**
 * The full insights read for one account. Throws JOBS_READ_UNAVAILABLE for a
 * blocked jobs family — callers needing the task-only degradation catch via
 * jobsReadOrBlocked and fall back to loadDueTaskFollowUps.
 */
export async function loadCareerInsights(
  db: PrismaClient,
  userId: string,
  options: CareerInsightsOptions,
): Promise<CareerInsightsRead> {
  const env = options.env ?? process.env;
  const now = options.now ?? new Date();
  const timeZone = options.timeZone;

  const { family, migratedOrigin } = await resolveInsightsFamily(db, env);
  if (family === "blocked") rejectBlocked();

  const [positions, firstAppliedByDay, tasks] = await Promise.all([
    loadInsightPositions(db, userId, family),
    loadFirstAppliedDayCounts(db, userId, family, timeZone),
    loadInsightTasks(db, userId, { timeZone, now }),
  ]);
  const details: InsightDetails = {
    total: [],
    inProgress: [],
    applied: [],
    offers: [],
    interviews: [],
    interviewedCompanies: [],
    interviewScheduled: [],
    awaitingReflection: [],
    followUps: tasks.followUps,
    openTasks: tasks.openTasks,
  };
  const statusCounts = new Map<string, number>();
  for (const position of positions) {
    const { jobId, title, company, status } = position;
    const row = { jobId, title, company, status };
    details.total.push(row);
    if (position.inProgress) details.inProgress.push(row);
    if (position.applied) details.applied.push(row);
    if (position.offers) details.offers.push(row);
    if (family === "legacy" && status === "interview")
      details.interviews.push(row);
    statusCounts.set(status, (statusCounts.get(status) ?? 0) + 1);
  }
  const statusDistribution = Array.from(statusCounts, ([status, count]) => ({
    status,
    count,
  })).sort((a, b) => b.count - a.count);
  const dayOf = (at: Date | string) =>
    instantToWallTime(toInstantIso(new Date(at)), timeZone).date;
  const rounds = new Map<DateOnlyString, number>();
  let interview: InsightInterviewMetric;
  let appliedAttempts: number | null = null;
  let overdueCount = tasks.counts.overdueCount;
  let awaitingReflectionInterviews: number | null = null;

  if (family === "ab") {
    const [attemptCount, steps, upcoming, awaiting] = await Promise.all([
      db.applicationAttempt.count({
        where: {
          userId,
          ...APPLIED_ATTEMPT_WHERE,
          jobOpportunity: { userId, archivedAt: null },
        },
      }),
      db.applicationProcessStep.findMany({
        where: {
          category: PROCESS_STEP_CATEGORY.INTERVIEW,
          status: {
            in: [
              PROCESS_STEP_STATUS.COMPLETED,
              PROCESS_STEP_STATUS.PENDING,
              PROCESS_STEP_STATUS.IN_PROGRESS,
            ],
          },
          applicationAttempt: {
            userId,
            archivedAt: null,
            jobOpportunity: { userId, archivedAt: null },
          },
        },
        select: {
          label: true,
          status: true,
          scheduledAt: true,
          completedAt: true,
          applicationAttempt: { select: { jobOpportunityId: true } },
        },
      }),
      listUpcomingApplicationEvents(db, userId, timeZone),
      listAwaitingReflectionInterviews(db, userId).catch(() => null),
    ]);
    appliedAttempts = attemptCount;
    const jobs = new Map(positions.map((row) => [row.jobId, row]));
    const companyMap = new Map<
      string,
      {
        company: string;
        jobId: string;
        titles: Set<string>;
        status: string;
        date: string | null;
        roundCount: number;
      }
    >();
    for (const step of steps) {
      const job = jobs.get(step.applicationAttempt.jobOpportunityId);
      if (!job) continue;
      const done = step.status === PROCESS_STEP_STATUS.COMPLETED;
      const at = step.scheduledAt ?? (done ? step.completedAt : null);
      const date = at ? dayOf(at) : null;
      const row = {
        jobId: job.jobId,
        title: job.title,
        company: job.company,
        label: step.label,
        date,
      };
      if (done && date) rounds.set(date, (rounds.get(date) ?? 0) + 1);
      if (done) {
        const key = job.company.trim().toLowerCase() || job.companyId;
        const existing = companyMap.get(key);
        if (!existing) {
          companyMap.set(key, {
            company: job.company,
            jobId: job.jobId,
            titles: new Set([job.title]),
            status: job.status,
            date,
            roundCount: 1,
          });
        } else {
          existing.roundCount += 1;
          existing.titles.add(job.title);
          if (date && (!existing.date || date > existing.date)) {
            existing.date = date;
            existing.jobId = job.jobId;
            existing.status = job.status;
          }
        }
      }
      (done ? details.interviews : details.interviewScheduled).push(row);
    }
    for (const entry of companyMap.values()) {
      details.interviewedCompanies.push({
        jobId: entry.jobId,
        company: entry.company,
        title: entry.titles.size === 1 ? [...entry.titles][0] : "",
        status: entry.status,
        date: entry.date,
        roundCount: entry.roundCount,
      });
    }
    interview = {
      scope: "rounds",
      completedRounds: details.interviews.length,
      interviewedCompanies: details.interviewedCompanies.length,
      scheduledRounds: details.interviewScheduled.length,
    };
    if (awaiting) {
      details.awaitingReflection = awaiting.items.map((item) => {
        const at = item.scheduledAt ?? item.completedAt;
        return {
          jobId: item.jobOpportunityId,
          title: item.jobTitle,
          company: item.companyName,
          label: item.roundLabel || item.stepTitle,
          date: at && dayOf(at),
        };
      });
      awaitingReflectionInterviews = awaiting.totalCount;
    }
    for (const bucket of bucketUpcomingApplicationEvents(
      upcoming.events,
      now,
      timeZone,
    )) {
      if (bucket.id === UPCOMING_BUCKET_ID.later) continue;
      if (bucket.id === UPCOMING_BUCKET_ID.overdue)
        overdueCount += bucket.events.length;
      for (const event of bucket.events) {
        details.followUps.push({
          jobId: event.jobOpportunityId,
          title: event.roleTitle,
          company: event.companyName,
          label: event.label,
          date: dayOf(event.attentionAt),
        });
      }
    }
  } else {
    interview = {
      scope: "positions",
      interviewingPositions: details.interviews.length,
    };
    const next7End = new Date(
      dateOnlyUtcWindow(
        addDaysToDateOnly(todayDateOnly(timeZone, now), 7),
        timeZone,
      ).endIsoExclusive,
    );
    for (const job of positions) {
      if (!job.inProgress || !job.dueDate || job.dueDate > next7End) continue;
      details.followUps.push({
        jobId: job.jobId,
        title: job.title,
        company: job.company,
        status: job.status,
        date: dayOf(job.dueDate),
      });
      if (job.dueDate < now) overdueCount++;
    }
  }
  const byDate = (a: InsightRow, b: InsightRow) =>
    (a.date ?? "9999").localeCompare(b.date ?? "9999");
  details.followUps.sort(byDate);
  details.interviewScheduled.sort(byDate);
  details.interviews.sort((a, b) => (b.date ?? "").localeCompare(a.date ?? ""));
  details.interviewedCompanies.sort(
    (a, b) =>
      (b.date ?? "").localeCompare(a.date ?? "") ||
      (b.roundCount ?? 0) - (a.roundCount ?? 0),
  );
  details.awaitingReflection.sort((a, b) =>
    (b.date ?? "").localeCompare(a.date ?? ""),
  );

  const today = todayDateOnly(timeZone, now);
  const yearAgoStart = addDaysToDateOnly(today, -364);

  return {
    details,
    interviewDays: windowDaySeries(
      Array.from(rounds, ([date, count]) => ({ date, count })),
      today,
      30,
    ),
    family,
    migratedOrigin,
    board: {
      total: details.total.length,
      inProgress: details.inProgress.length,
      appliedPositions: details.applied.length,
      appliedAttempts,
      interview,
      offersCurrent: details.offers.length,
    },
    statusDistribution,
    firstAppliedByDay,
    trendWindow7: windowDaySeries(firstAppliedByDay, today, 7),
    trendWindow30: windowDaySeries(firstAppliedByDay, today, 30),
    calendarDays365: firstAppliedByDay.filter(
      (row) => compareDateOnly(row.date, yearAgoStart) >= 0,
    ),
    followUps: {
      total: details.followUps.length,
      overdueCount,
    },
    awaitingReflectionInterviews,
  };
}
