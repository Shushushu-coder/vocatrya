import {
  addDaysToDateOnly,
  dateOnlyParts,
  dateOnlyToEpochDay,
  todayDateOnly,
} from "@/lib/datetime";
import { formatUtcParts } from "@/lib/datetime/dateOnly";
import { wallPartsInZone } from "@/lib/datetime/zoneMath";
import type { OverviewReminder } from "@/actions/dashboard.actions";

export const CALENDAR_VIEWS = ["day", "week", "month"] as const;
export type CalendarViewMode = (typeof CALENDAR_VIEWS)[number];

export type PlacedEvent = OverviewReminder & {
  /** Account-zone calendar day the event belongs to. */
  date: string;
  /** Minutes since local midnight; null for all-day (DateOnly) facts. */
  minutes: number | null;
};

/** Visual length of a timed event block (sources carry no end time). */
export const EVENT_BLOCK_MINUTES = 60;

export function placeEvent(
  item: OverviewReminder,
  timeZone: string,
): PlacedEvent {
  if (item.dateOn) return { ...item, date: item.dateOn, minutes: null };
  const parts = wallPartsInZone(new Date(item.at).getTime(), timeZone);
  return {
    ...item,
    date: formatUtcParts(parts.year, parts.month, parts.day),
    minutes: parts.hour * 60 + parts.minute,
  };
}

export function groupByDate(events: PlacedEvent[]): Map<string, PlacedEvent[]> {
  const map = new Map<string, PlacedEvent[]>();
  for (const event of events) {
    const list = map.get(event.date) ?? [];
    list.push(event);
    map.set(event.date, list);
  }
  return map;
}

/** ISO weekday 1 (Mon) … 7 (Sun) for a DateOnly. */
function isoWeekday(date: string): number {
  // Epoch day 0 (1970-01-01) was a Thursday (ISO 4).
  return ((((dateOnlyToEpochDay(date) + 3) % 7) + 7) % 7) + 1;
}

export function startOfWeek(date: string): string {
  return addDaysToDateOnly(date, 1 - isoWeekday(date));
}

export function startOfMonth(date: string): string {
  const { year, month } = dateOnlyParts(date);
  return formatUtcParts(year, month, 1);
}

export function addMonths(date: string, delta: number): string {
  const { year, month } = dateOnlyParts(date);
  const index = year * 12 + (month - 1) + delta;
  return formatUtcParts(Math.floor(index / 12), (index % 12) + 1, 1);
}

export function sameMonth(a: string, b: string): boolean {
  return a.slice(0, 7) === b.slice(0, 7);
}

export function daysFrom(start: string, count: number): string[] {
  return Array.from({ length: count }, (_, i) => addDaysToDateOnly(start, i));
}

/** Six week rows (42 days) covering the month of `anchor`. */
export function monthGrid(anchor: string): string[] {
  return daysFrom(startOfWeek(startOfMonth(anchor)), 42);
}

export function shiftAnchor(
  anchor: string,
  view: CalendarViewMode,
  direction: 1 | -1,
): string {
  if (view === "day") return addDaysToDateOnly(anchor, direction);
  if (view === "week") return addDaysToDateOnly(anchor, 7 * direction);
  return addMonths(anchor, direction);
}

export function nowInZone(timeZone: string, now: Date = new Date()) {
  const parts = wallPartsInZone(now.getTime(), timeZone);
  return {
    today: todayDateOnly(timeZone, now),
    minutes: parts.hour * 60 + parts.minute,
  };
}

export type LaidOutEvent = PlacedEvent & {
  minutes: number;
  column: number;
  columns: number;
};

/**
 * Side-by-side layout for timed events of one day: each overlapping cluster
 * shares its width equally, every event takes the first free column.
 */
export function layoutTimedEvents(events: PlacedEvent[]): LaidOutEvent[] {
  const timed = events
    .filter((e): e is PlacedEvent & { minutes: number } => e.minutes !== null)
    .sort((a, b) => a.minutes - b.minutes || a.id.localeCompare(b.id));
  const result: LaidOutEvent[] = [];
  let cluster: LaidOutEvent[] = [];
  let columnEnds: number[] = [];
  let clusterEnd = -1;

  const flush = () => {
    for (const item of cluster) item.columns = columnEnds.length;
    result.push(...cluster);
    cluster = [];
    columnEnds = [];
  };

  for (const event of timed) {
    if (event.minutes >= clusterEnd) flush();
    const end = event.minutes + EVENT_BLOCK_MINUTES;
    let column = columnEnds.findIndex((columnEnd) => columnEnd <= event.minutes);
    if (column === -1) {
      column = columnEnds.length;
      columnEnds.push(end);
    } else {
      columnEnds[column] = end;
    }
    clusterEnd = Math.max(clusterEnd, end);
    cluster.push({ ...event, column, columns: 1 });
  }
  flush();
  return result;
}

export function formatClock(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

export const KIND_STYLES: Record<OverviewReminder["kind"], string> = {
  step: "border-l-primary bg-primary/10 text-foreground",
  task: "border-l-sky-500 bg-sky-500/10 text-foreground",
  deadline: "border-l-amber-500 bg-amber-500/10 text-foreground",
};

export const KIND_DOTS: Record<OverviewReminder["kind"], string> = {
  step: "bg-primary",
  task: "bg-sky-500",
  deadline: "bg-amber-500",
};
