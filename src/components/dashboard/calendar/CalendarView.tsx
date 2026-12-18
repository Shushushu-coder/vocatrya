"use client";

import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronLeft, ChevronRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { useI18n } from "@/i18n";
import { formatDateOnly } from "@/lib/datetime";
import { cn } from "@/lib/utils";
import type { OverviewReminder } from "@/actions/dashboard.actions";
import { usePersistentChoice } from "../usePersistentToggle";
import {
  CALENDAR_VIEWS,
  daysFrom,
  EVENT_BLOCK_MINUTES,
  formatClock,
  groupByDate,
  KIND_DOTS,
  KIND_STYLES,
  layoutTimedEvents,
  monthGrid,
  nowInZone,
  placeEvent,
  sameMonth,
  shiftAnchor,
  startOfWeek,
  type CalendarViewMode,
  type PlacedEvent,
} from "./calendarModel";

const HOUR_PX = 48;
const MONTH_CELL_LIMIT = 3;
const DEFAULT_SCROLL_HOUR = 8;

export default function CalendarView({
  events,
  timeZone,
}: {
  events: OverviewReminder[];
  timeZone: string;
}) {
  const { t, locale } = useI18n();
  const [view, setView] = usePersistentChoice<CalendarViewMode>(
    "vocatrya.calendar.view",
    "week",
    CALENDAR_VIEWS,
  );
  const [now, setNow] = useState(() => nowInZone(timeZone));
  const [anchor, setAnchor] = useState(now.today);
  const [filter, setFilter] = useState("all");
  useEffect(() => {
    const timer = window.setInterval(() => setNow(nowInZone(timeZone)), 60_000);
    return () => window.clearInterval(timer);
  }, [timeZone]);

  const byDate = useMemo(
    () => groupByDate(events
      .filter((item) => filter === "all" || filter === (item.interview ? "interview" : item.kind))
      .map((item) => placeEvent(item, timeZone))),
    [events, timeZone, filter],
  );

  const title = (() => {
    if (view === "day") {
      return formatDateOnly(anchor, locale, { weekday: "short" });
    }
    if (view === "week") {
      const start = startOfWeek(anchor);
      const end = daysFrom(start, 7)[6];
      return `${formatDateOnly(start, locale)} – ${formatDateOnly(end, locale, sameMonth(start, end) ? { year: undefined, month: undefined } : { year: undefined })}`;
    }
    return formatDateOnly(anchor, locale, { day: undefined });
  })();

  const openDay = (date: string) => {
    setAnchor(date);
    setView("day");
  };

  return (
    <Card data-testid="calendar-view" className="min-w-0">
      <div className="flex flex-wrap items-center gap-2 border-b px-4 py-3">
        <Button variant="outline" size="sm" onClick={() => setAnchor(now.today)}>
          {t("calendar.today")}
        </Button>
        <div className="flex items-center">
          <Button
            variant="ghost"
            size="icon"
            className="h-8 w-8"
            aria-label={t("calendar.previous")}
            onClick={() => setAnchor(shiftAnchor(anchor, view, -1))}
          >
            <ChevronLeft className="h-4 w-4" />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            className="h-8 w-8"
            aria-label={t("calendar.next")}
            onClick={() => setAnchor(shiftAnchor(anchor, view, 1))}
          >
            <ChevronRight className="h-4 w-4" />
          </Button>
        </div>
        <h2 className="min-w-0 truncate text-base font-semibold" data-testid="calendar-title">
          {title}
        </h2>
        <select
          aria-label={t("calendar.filter")}
          className="ml-auto h-8 rounded-md border bg-background px-2 text-sm"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        >
          {(["all", "interview", "task", "deadline", "step"] as const).map((kind) => (
            <option key={kind} value={kind}>
              {kind === "step" ? t("calendar.otherSteps") : t(`calendar.kind_${kind}`)}
            </option>
          ))}
        </select>
        <div
          role="tablist"
          aria-label={t("calendar.viewSwitch")}
          className="inline-flex rounded-md border p-0.5"
        >
          {CALENDAR_VIEWS.map((mode) => (
            <button
              key={mode}
              type="button"
              role="tab"
              aria-selected={view === mode}
              data-testid={`calendar-view-${mode}`}
              onClick={() => setView(mode)}
              className={cn(
                "rounded px-3 py-1 text-sm transition-colors focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring",
                view === mode
                  ? "bg-primary text-primary-foreground"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              {t(`calendar.view_${mode}`)}
            </button>
          ))}
        </div>
      </div>
      <CardContent className="p-0">
        {view === "month" ? (
          <MonthGrid
            anchor={anchor}
            today={now.today}
            byDate={byDate}
            onOpenDay={openDay}
          />
        ) : (
          <TimeGrid
            days={view === "day" ? [anchor] : daysFrom(startOfWeek(anchor), 7)}
            today={now.today}
            nowMinutes={now.minutes}
            byDate={byDate}
            onOpenDay={openDay}
          />
        )}
      </CardContent>
      <div className="flex flex-wrap gap-4 border-t px-4 py-2 text-xs text-muted-foreground">
        {(["step", "deadline", "task"] as const).map((kind) => (
          <span key={kind} className="flex items-center gap-1.5">
            <span className={cn("h-2 w-2 rounded-full", KIND_DOTS[kind])} />
            {t(`calendar.kind_${kind}`)}
          </span>
        ))}
      </div>
    </Card>
  );
}

function eventStyle(event: PlacedEvent) {
  if (event.completed) return "border-l-muted-foreground bg-muted text-muted-foreground";
  if (event.overdue) return "border-l-destructive bg-destructive/10 text-destructive";
  return KIND_STYLES[event.kind];
}

function EventTitle({ event }: { event: PlacedEvent }) {
  const { t } = useI18n();
  return (
    <>
      {event.completed && <Check className="mr-1 inline size-3" aria-label={t("calendar.completed")} />}
      {event.overdue && <span className="sr-only">{t("calendar.overdue")}</span>}
      {event.taskDate && <span className="mr-1">{t(`calendar.${event.taskDate}`)}</span>}
      {event.title}
    </>
  );
}

function EventChip({ event, compact }: { event: PlacedEvent; compact?: boolean }) {
  const { t } = useI18n();
  const time = event.minutes === null ? t("dashboard.allDay") : formatClock(event.minutes);
  return (
    <Link
      href={event.href}
      title={[time, event.title, event.detail].filter(Boolean).join(" · ")}
      data-testid="calendar-event"
      className={cn(
        "block truncate rounded border-l-2 px-1.5 py-0.5 text-xs hover:brightness-95 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring",
        eventStyle(event),
      )}
    >
      {!compact && event.minutes !== null && (
        <span className="mr-1 tabular-nums text-muted-foreground">{time}</span>
      )}
      <EventTitle event={event} />
    </Link>
  );
}

function DayHeader({
  date,
  today,
  onOpenDay,
}: {
  date: string;
  today: string;
  onOpenDay: (date: string) => void;
}) {
  const { locale } = useI18n();
  const isToday = date === today;
  return (
    <button
      type="button"
      onClick={() => onOpenDay(date)}
      className="flex flex-col items-center gap-0.5 py-1.5 text-xs text-muted-foreground hover:text-foreground"
    >
      <span>
        {formatDateOnly(date, locale, {
          year: undefined, month: undefined, day: undefined, weekday: "short",
        })}
      </span>
      <span
        className={cn(
          "flex h-7 w-7 items-center justify-center rounded-full text-base font-semibold tabular-nums text-foreground",
          isToday && "bg-primary text-primary-foreground",
        )}
      >
        {Number(date.slice(-2))}
      </span>
    </button>
  );
}

function TimeGrid({
  days,
  today,
  nowMinutes,
  byDate,
  onOpenDay,
}: {
  days: string[];
  today: string;
  nowMinutes: number;
  byDate: Map<string, PlacedEvent[]>;
  onOpenDay: (date: string) => void;
}) {
  const { t } = useI18n();
  const scrollRef = useRef<HTMLDivElement>(null);
  const columns = `3.5rem repeat(${days.length}, minmax(0, 1fr))`;
  const hasAllDay = days.some((d) => (byDate.get(d) ?? []).some((e) => e.minutes === null));

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const timed = days.flatMap((d) => (byDate.get(d) ?? []).filter((e) => e.minutes !== null));
    const earliest = Math.min(
      DEFAULT_SCROLL_HOUR * 60,
      ...timed.map((e) => e.minutes as number),
    );
    el.scrollTop = Math.max(0, (earliest / 60 - 0.5) * HOUR_PX);
    // Re-anchor only when the visible range changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [days.join(",")]);

  return (
    <div ref={scrollRef} className="max-h-[640px] min-w-0 overflow-y-auto">
      <div className="sticky top-0 z-20 bg-card">
        <div className="grid border-b" style={{ gridTemplateColumns: columns }}>
          <div />
          {days.map((date) => (
            <div key={date} className="border-l">
              <DayHeader date={date} today={today} onOpenDay={onOpenDay} />
            </div>
          ))}
        </div>
        {hasAllDay && (
          <div className="grid border-b" style={{ gridTemplateColumns: columns }}>
            <div className="px-1 py-1 text-right text-[11px] text-muted-foreground">
              {t("dashboard.allDay")}
            </div>
            {days.map((date) => (
              <div key={date} className="grid gap-0.5 border-l p-0.5">
                {(byDate.get(date) ?? [])
                  .filter((e) => e.minutes === null)
                  .map((event) => (
                    <EventChip key={event.id} event={event} compact />
                  ))}
              </div>
            ))}
          </div>
        )}
      </div>
      <div className="relative grid" style={{ gridTemplateColumns: columns, height: 24 * HOUR_PX }}>
          <div className="relative">
            {Array.from({ length: 24 }, (_, hour) => (
              <span
                key={hour}
                className="absolute right-1 -translate-y-1/2 text-[11px] tabular-nums text-muted-foreground"
                style={{ top: hour * HOUR_PX }}
              >
                {hour === 0 ? "" : formatClock(hour * 60)}
              </span>
            ))}
          </div>
          {days.map((date) => (
            <div
              key={date}
              className={cn(
                "relative border-l",
                days.length > 1 && date === today && "bg-primary/[0.03]",
              )}
            >
              {Array.from({ length: 24 }, (_, hour) => (
                <div
                  key={hour}
                  className="absolute inset-x-0 border-t border-border/60"
                  style={{ top: hour * HOUR_PX }}
                />
              ))}
              {layoutTimedEvents(byDate.get(date) ?? []).map((event) => {
                const duration = Math.min(EVENT_BLOCK_MINUTES, 24 * 60 - event.minutes);
                return (
                <div
                  key={event.id}
                  className="absolute px-0.5"
                  style={{
                    top: (event.minutes / 60) * HOUR_PX,
                    height: Math.max(20, (duration / 60) * HOUR_PX - 2),
                    left: `${(event.column / event.columns) * 100}%`,
                    width: `${100 / event.columns}%`,
                  }}
                >
                  <Link
                    href={event.href}
                    data-testid="calendar-event"
                    title={[formatClock(event.minutes), event.title, event.detail].filter(Boolean).join(" · ")}
                    className={cn(
                      "flex h-full flex-col overflow-hidden rounded border-l-2 px-1.5 py-0.5 text-xs hover:brightness-95 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring",
                      eventStyle(event),
                    )}
                  >
                    <span className="truncate font-medium"><EventTitle event={event} /></span>
                    <span className="truncate text-muted-foreground">
                      {formatClock(event.minutes)}
                      {event.detail ? ` · ${event.detail}` : ""}
                    </span>
                  </Link>
                </div>
                );
              })}
              {date === today && (
                <div
                  data-testid="calendar-now-line"
                  className="pointer-events-none absolute inset-x-0 z-10 border-t-2 border-destructive"
                  style={{ top: (nowMinutes / 60) * HOUR_PX }}
                >
                  <span className="absolute -left-1 -top-[5px] h-2 w-2 rounded-full bg-destructive" />
                </div>
              )}
            </div>
          ))}
      </div>
    </div>
  );
}

function MonthGrid({
  anchor,
  today,
  byDate,
  onOpenDay,
}: {
  anchor: string;
  today: string;
  byDate: Map<string, PlacedEvent[]>;
  onOpenDay: (date: string) => void;
}) {
  const { t, locale } = useI18n();
  const days = monthGrid(anchor);
  return (
    <div className="min-w-0">
      <div className="grid grid-cols-7 border-b">
        {days.slice(0, 7).map((date) => (
          <div key={date} className="py-1.5 text-center text-xs text-muted-foreground">
            {formatDateOnly(date, locale, {
              year: undefined, month: undefined, day: undefined, weekday: "short",
            })}
          </div>
        ))}
      </div>
      <div className="grid grid-cols-7 grid-rows-6">
        {days.map((date, index) => {
          const items = (byDate.get(date) ?? []).slice().sort(
            (a, b) => (a.minutes ?? -1) - (b.minutes ?? -1),
          );
          const hidden = items.length - MONTH_CELL_LIMIT;
          const inMonth = sameMonth(date, anchor);
          return (
            <div
              key={date}
              data-testid="calendar-month-cell"
              className={cn(
                "flex min-h-[104px] min-w-0 flex-col gap-0.5 border-b p-1",
                index % 7 !== 0 && "border-l",
                !inMonth && "bg-muted/40",
              )}
            >
              <button
                type="button"
                onClick={() => onOpenDay(date)}
                className={cn(
                  "flex h-6 w-6 items-center justify-center self-end rounded-full text-xs tabular-nums hover:bg-muted",
                  !inMonth && "text-muted-foreground",
                  date === today && "bg-primary text-primary-foreground hover:bg-primary",
                )}
              >
                {Number(date.slice(-2))}
              </button>
              {items.slice(0, MONTH_CELL_LIMIT).map((event) => (
                <EventChip key={event.id} event={event} />
              ))}
              {hidden > 0 && (
                <button
                  type="button"
                  onClick={() => onOpenDay(date)}
                  className="rounded px-1.5 text-left text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
                >
                  {t("calendar.more", { count: hidden })}
                </button>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
