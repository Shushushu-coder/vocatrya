import {
  getOverviewDataState,
  getOverviewStats,
  getRecentJobs,
  getTodayAgenda,
} from "@/actions/dashboard.actions";
import { getNextActions } from "@/actions/dashboard/nextActions";
import GettingStarted from "@/components/dashboard/GettingStarted";
import JourneySection from "@/components/dashboard/JourneySection";
import NextActions from "@/components/dashboard/NextActions";
import OverviewMetrics from "@/components/dashboard/OverviewMetrics";
import OverviewReminders from "@/components/dashboard/OverviewReminders";
import RecentUpdates from "@/components/dashboard/RecentUpdates";
import { getServerI18n } from "@/i18n/server";

export async function generateMetadata() {
  const { t } = await getServerI18n();
  return { title: t("nav.dashboard") };
}

// Overview block order (frozen contract §2.1): O1 welcome + O2 journey cards,
// O3 rule-based next steps, O4 reminders, O5 metrics, O6 recent feed or the
// empty-account starting points.
export default async function Dashboard() {
  const [stats, remindersData, recentJobs, dataState, nextActionsData] =
    await Promise.all([
      getOverviewStats(),
      getTodayAgenda(),
      getRecentJobs(),
      getOverviewDataState(),
      getNextActions(),
    ]);
  return (
    <div className="col-span-3 mx-auto grid w-full max-w-[1400px] min-w-0 auto-rows-max gap-4">
      <JourneySection jobsAbRead={nextActionsData.jobsReadFamily === "ab"} />
      {/* O3 next steps + O4 today's mini agenda. The agenda keeps an empty
          state (with the calendar entry) whenever the row is shown. */}
      {(nextActionsData.items.length > 0 || remindersData.reminders.length > 0) && (
        <div className="grid min-w-0 items-start gap-4 xl:grid-cols-2 [&>*:only-child]:col-span-full">
          <NextActions data={nextActionsData} />
          <OverviewReminders
            reminders={remindersData.reminders}
            timeZone={remindersData.timeZone}
          />
        </div>
      )}
      <OverviewMetrics stats={stats} />
      {/* The starter entries replace the empty feed only on a proven-empty
          account; "unknown" keeps the normal workbench (and its degraded
          notices) rather than offering starters on an unverifiable read. */}
      {dataState === "empty" ? (
        <GettingStarted />
      ) : (
        <RecentUpdates jobs={recentJobs} />
      )}
    </div>
  );
}
