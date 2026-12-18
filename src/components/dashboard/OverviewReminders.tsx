"use client";

import Link from "next/link";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { useI18n } from "@/i18n";
import { formatDateOnly, todayDateOnly } from "@/lib/datetime";
import type { OverviewReminder } from "@/actions/dashboard.actions";

export default function OverviewReminders({
  reminders,
  timeZone,
}: {
  reminders: OverviewReminder[];
  timeZone: string;
}) {
  const { t, locale } = useI18n();
  if (reminders.length === 0) return null;

  // The feed is ordered by attention time. Keep date-only deadlines on their
  // original calendar day even when their attention instant falls elsewhere.
  const days = new Map<string, OverviewReminder[]>();
  for (const item of reminders) {
    const date = item.dateOn ?? todayDateOnly(timeZone, new Date(item.at));
    const items = days.get(date) ?? [];
    items.push(item);
    days.set(date, items);
  }
  const clock = new Intl.DateTimeFormat(locale, {
    timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  });

  return (
    <Card data-testid="overview-reminders">
      <CardHeader className="pb-2">
        <CardTitle className="text-base text-foreground">
          {t("dashboard.remindersTitle")}
        </CardTitle>
      </CardHeader>
      <CardContent className="divide-y px-4 pb-3">
        {Array.from(days, ([date, items]) => (
          <section key={date} className="flex items-start gap-3 py-2">
            <time
              dateTime={date}
              title={formatDateOnly(date, locale)}
              className="grid w-16 shrink-0 overflow-hidden rounded-lg border text-center"
            >
              <span className="bg-muted py-1 text-xs text-muted-foreground">
                {formatDateOnly(date, locale, { year: undefined, day: undefined, month: "short" })}
              </span>
              <span className="pt-1 text-xl font-semibold tabular-nums">
                {Number(date.slice(-2))}
              </span>
              <span className="pb-1 text-xs text-muted-foreground">
                {formatDateOnly(date, locale, {
                  year: undefined, month: undefined, day: undefined, weekday: "short",
                })}
              </span>
            </time>
            <div className="min-w-0 flex-1 border-l pl-2">
              {items.map((item) => (
                <Link
                  key={item.id}
                  href={item.href}
                  className="flex items-baseline gap-3 rounded-md px-2 py-2 text-sm hover:bg-muted focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <span className="w-14 shrink-0 text-xs tabular-nums text-muted-foreground">
                    {item.dateOn ? t("dashboard.allDay") : clock.format(new Date(item.at))}
                    {item.overdue && (
                      <span className="block text-destructive">{t("dashboard.overdue")}</span>
                    )}
                  </span>
                  <span className="min-w-0">
                    <span className="block truncate font-medium">{item.title}</span>
                    {item.detail && (
                      <span className="block truncate text-xs text-muted-foreground">
                        {item.detail}
                      </span>
                    )}
                  </span>
                </Link>
              ))}
            </div>
          </section>
        ))}
      </CardContent>
    </Card>
  );
}
