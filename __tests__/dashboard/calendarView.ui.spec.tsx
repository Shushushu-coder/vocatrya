import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import CalendarView from "@/components/dashboard/calendar/CalendarView";
import {
  layoutTimedEvents,
  monthGrid,
  placeEvent,
  shiftAnchor,
  startOfWeek,
} from "@/components/dashboard/calendar/calendarModel";
import type { OverviewReminder } from "@/actions/dashboard.actions";

const base: OverviewReminder = {
  id: "event:1",
  kind: "step",
  title: "Salesforce PM intern",
  detail: "Xiaosu Tech",
  at: "2026-12-18T03:00:00.000Z",
  dateOn: null,
  href: "/dashboard/myjobs/opp-1",
  overdue: false,
};

describe("calendarModel", () => {
  it("places instants on the account-zone day and DateOnly as all-day", () => {
    expect(placeEvent({ ...base, at: "2026-12-17T16:30:00.000Z" }, "Asia/Shanghai")).toMatchObject({
      date: "2026-12-18",
      minutes: 30,
    });
    expect(placeEvent({ ...base, dateOn: "2026-12-20" }, "Asia/Shanghai")).toMatchObject({
      date: "2026-12-20",
      minutes: null,
    });
  });

  it("starts weeks on Monday and builds a 6-week month grid", () => {
    expect(startOfWeek("2026-12-18")).toBe("2026-12-14");
    expect(startOfWeek("2026-12-20")).toBe("2026-12-14");
    const grid = monthGrid("2026-12-18");
    expect(grid).toHaveLength(42);
    expect(grid[0]).toBe("2026-11-30");
  });

  it("shifts the anchor by day, week and month", () => {
    expect(shiftAnchor("2026-12-31", "day", 1)).toBe("2027-01-01");
    expect(shiftAnchor("2026-12-18", "week", -1)).toBe("2026-12-11");
    expect(shiftAnchor("2026-12-18", "month", 1)).toBe("2027-01-01");
  });

  it("lays overlapping timed events side by side", () => {
    const placed = [
      placeEvent(base, "Asia/Shanghai"),
      placeEvent({ ...base, id: "event:2", at: "2026-12-18T03:30:00.000Z" }, "Asia/Shanghai"),
      placeEvent({ ...base, id: "event:3", at: "2026-12-18T06:00:00.000Z" }, "Asia/Shanghai"),
    ];
    const laid = layoutTimedEvents(placed);
    expect(laid.map((e) => [e.id, e.column, e.columns])).toEqual([
      ["event:1", 0, 2],
      ["event:2", 1, 2],
      ["event:3", 0, 1],
    ]);
  });
});

describe("CalendarView", () => {
  beforeEach(() => {
    window.localStorage.clear();
    vi.useFakeTimers({ now: new Date("2026-12-18T02:00:00.000Z"), toFake: ["Date"] });
  });
  afterEach(() => vi.useRealTimers());

  it("switches between day, week and month views and remembers the choice", async () => {
    const user = userEvent.setup();
    render(
      <CalendarView
        timeZone="Asia/Shanghai"
        events={[
          base,
          { ...base, id: "task:1", kind: "task", title: "Send thank-you", dateOn: "2026-12-16" },
        ]}
      />,
    );
    // Default week view shows both events of the week.
    expect(screen.getByTestId("calendar-view-week")).toHaveAttribute("aria-selected", "true");
    expect(screen.getAllByTestId("calendar-event")).toHaveLength(2);
    expect(screen.getByTestId("calendar-now-line")).toBeInTheDocument();

    await user.click(screen.getByTestId("calendar-view-day"));
    expect(screen.getAllByTestId("calendar-event")).toHaveLength(1);
    expect(window.localStorage.getItem("vocatrya.calendar.view")).toBe("day");

    await user.click(screen.getByTestId("calendar-view-month"));
    expect(screen.getAllByTestId("calendar-month-cell")).toHaveLength(42);
    expect(screen.getAllByTestId("calendar-event")).toHaveLength(2);
  });

  it("filters history across views and distinguishes completed from overdue events", async () => {
    const user = userEvent.setup();
    render(<CalendarView timeZone="Asia/Shanghai" events={[
      { ...base, interview: true, completed: true },
      { ...base, id: "task:2", kind: "task", title: "Prepare", dateOn: "2026-12-18", overdue: true },
      { ...base, id: "deadline:3", kind: "deadline", title: "Apply" },
      { ...base, id: "step:4", title: "Assessment" },
    ]} />);
    const filter = screen.getByRole("combobox", { name: "Filter by event type" });
    await user.selectOptions(filter, "interview");
    expect(screen.getByTestId("calendar-event")).toHaveClass("bg-muted");
    expect(screen.getByLabelText("Completed")).toBeInTheDocument();
    await user.click(screen.getByTestId("calendar-view-month"));
    expect(screen.getByLabelText("Completed")).toBeInTheDocument();
    await user.selectOptions(filter, "task");
    expect(screen.getByTestId("calendar-event")).toHaveClass("text-destructive");
    await user.selectOptions(filter, "deadline");
    expect(screen.getByTestId("calendar-event")).toHaveTextContent("Apply");
    await user.selectOptions(filter, "step");
    expect(screen.getByTestId("calendar-event")).toHaveTextContent("Assessment");
  });

  it("pages forward and back to today", async () => {
    const user = userEvent.setup();
    render(<CalendarView timeZone="Asia/Shanghai" events={[base]} />);
    await user.click(screen.getByRole("button", { name: "Next" }));
    expect(screen.queryAllByTestId("calendar-event")).toHaveLength(0);
    await user.click(screen.getByRole("button", { name: "Today" }));
    const event = screen.getByTestId("calendar-event");
    expect(event).toHaveAttribute("href", "/dashboard/myjobs/opp-1");
    expect(within(event).getByText("Salesforce PM intern")).toBeInTheDocument();
  });
});
