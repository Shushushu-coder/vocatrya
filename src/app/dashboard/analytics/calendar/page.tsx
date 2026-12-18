import { getCalendarEvents } from "@/actions/dashboard.actions";
import AnalyticsTabs from "@/components/dashboard/AnalyticsTabs";
import CalendarView from "@/components/dashboard/calendar/CalendarView";
import { getServerI18n } from "@/i18n/server";

export async function generateMetadata() {
  const { t } = await getServerI18n();
  return { title: `${t("calendar.tabCalendar")} · ${t("nav.analytics")}` };
}

export default async function AnalyticsCalendarPage() {
  const { reminders, timeZone } = await getCalendarEvents();
  return (
    <div className="col-span-3 grid min-w-0 auto-rows-max gap-4">
      <AnalyticsTabs active="calendar" />
      <CalendarView events={reminders} timeZone={timeZone} />
    </div>
  );
}
