"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { CalendarDays } from "lucide-react";
import { useI18n } from "@/i18n";
import { formatDateOnly } from "@/lib/datetime";
import { cn } from "@/lib/utils";
import type { OverviewReminder } from "@/actions/dashboard.actions";
import CollapsibleCard from "./CollapsibleCard";
import {
  formatClock,
  KIND_STYLES,
  nowInZone,
  placeEvent,
  type PlacedEvent,
} from "./calendar/calendarModel";

export const CALENDAR_PAGE_HREF = "/dashboard/analytics/calendar";

// Homepage mini agenda: today's schedule in the account zone plus anything
// still open and overdue. The full day/week/month calendar lives on the
// analytics board.
export default function OverviewReminders({
  reminders,
  timeZone,
}: {
  reminders: OverviewReminder[];
  timeZone: string;
}) {
  const { t, locale } = useI18n();
  const [now, setNow] = useState(() => nowInZone(timeZone));
  useEffect(() => {
    const timer = window.setInterval(() => setNow(nowInZone(timeZone)), 60_000);
    return () => window.clearInterval(timer);
  }, [timeZone]);

  const placed = reminders.map((item) => placeEvent(item, timeZone));
  const overdue = placed.filter((e) => e.date < now.today);
  const today = placed
    .filter((e) => e.date === now.today)
    .sort((a, b) => (a.minutes ?? -1) - (b.minutes ?? -1));
  const next = today.find((e) => e.minutes === null || e.minutes >= now.minutes);

  const summary =
    today.length === 0
      ? overdue.length > 0
        ? t("dashboard.todayAgendaOverdue", { count: overdue.length })
        : t("dashboard.todayAgendaEmpty")
      : next
        ? t("dashboard.todayAgendaSummaryNext", {
            count: today.length,
            time: next.minutes === null ? t("dashboard.allDay") : formatClock(next.minutes),
            title: next.title,
          })
        : t("dashboard.todayAgendaSummary", { count: today.length });

  const renderItem = (item: PlacedEvent, isPast: boolean) => (
    <Link
      key={item.id}
      href={item.href}
      className={cn(
        "flex items-baseline gap-3 rounded-md border-l-2 px-2 py-1.5 text-sm hover:brightness-95 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring",
        KIND_STYLES[item.kind],
        isPast && "opacity-60",
      )}
    >
      <span className="w-12 shrink-0 text-xs tabular-nums text-muted-foreground">
        {item.minutes === null ? t("dashboard.allDay") : formatClock(item.minutes)}
      </span>
      <span className="min-w-0">
        <span className="block truncate font-medium">{item.title}</span>
        {item.detail && (
          <span className="block truncate text-xs text-muted-foreground">{item.detail}</span>
        )}
      </span>
    </Link>
  );

  return (
    <CollapsibleCard
      storageKey="today-agenda"
      testId="overview-reminders"
      title={t("dashboard.todayAgendaTitle")}
      summary={summary}
      action={
        <Link
          href={CALENDAR_PAGE_HREF}
          className="flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
        >
          <CalendarDays className="h-3.5 w-3.5" />
          {t("dashboard.openCalendar")}
        </Link>
      }
      contentClassName="grid gap-2 px-4 pb-3"
    >
      <p className="text-xs text-muted-foreground">
        {formatDateOnly(now.today, locale, { year: undefined, weekday: "short" })}
      </p>
      {overdue.length > 0 && (
        <details className="group rounded-md border border-destructive/30 px-2 py-1">
          <summary className="cursor-pointer text-xs text-destructive">
            {t("dashboard.todayAgendaOverdue", { count: overdue.length })}
          </summary>
          <div className="mt-1 grid gap-1">
            {overdue.map((item) => (
              <Link
                key={item.id}
                href={item.href}
                className="flex items-baseline gap-3 rounded-md px-2 py-1 text-sm hover:bg-muted"
              >
                <span className="w-12 shrink-0 text-xs tabular-nums text-destructive">
                  {formatDateOnly(item.date, locale, { year: undefined })}
                </span>
                <span className="min-w-0 truncate">{item.title}</span>
              </Link>
            ))}
          </div>
        </details>
      )}
      {today.length === 0 ? (
        <p className="py-4 text-center text-sm text-muted-foreground">
          {t("dashboard.todayAgendaEmpty")}
        </p>
      ) : (
        <div className="grid gap-1">
          {today.map((item) =>
            renderItem(item, item.minutes !== null && item.minutes + 60 <= now.minutes),
          )}
        </div>
      )}
    </CollapsibleCard>
  );
}
