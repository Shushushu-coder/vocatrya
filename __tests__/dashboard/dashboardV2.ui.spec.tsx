import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import OverviewMetrics from "@/components/dashboard/OverviewMetrics";
import OverviewReminders from "@/components/dashboard/OverviewReminders";
import RecentUpdates from "@/components/dashboard/RecentUpdates";
import BoardTotals from "@/components/dashboard/BoardTotals";
import AnalyticsPanel from "@/components/dashboard/AnalyticsPanel";
import type {
  OverviewStats,
  OverviewReminder,
} from "@/actions/dashboard.actions";
import type {
  CareerInsightsData,
  CareerInsightsPayload,
} from "@/actions/dashboard/insights";

vi.mock("next-themes", () => ({
  useTheme: () => ({ resolvedTheme: "light" }),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => "/dashboard",
  useSearchParams: () => new URLSearchParams(""),
}));

vi.mock("@nivo/bar", () => ({
  ResponsiveBar: (props: any) => (
    <div
      data-testid="trend-chart"
      data-count={props.data.length}
      data-total={props.data.reduce(
        (sum: number, row: { value: number }) => sum + row.value,
        0,
      )}
    />
  ),
}));

vi.mock("@nivo/pie", () => ({
  ResponsivePie: (props: any) => (
    <div data-testid="pie-chart" data-slices={props.data.length} />
  ),
}));

window.matchMedia = vi.fn().mockImplementation((query: string) => ({
  matches: false,
  media: query,
  addEventListener: vi.fn(),
  removeEventListener: vi.fn(),
})) as unknown as typeof window.matchMedia;

// AnalyticsPanel persists its tab + window selection in localStorage; tests
// each expect to start on the default view.
beforeEach(() => window.localStorage.clear());

const ok = <T,>(data: T) => ({ blocked: false as const, data });
const blocked = {
  blocked: true as const,
  code: "JOBS_READ_UNAVAILABLE" as const,
  message: "blocked",
};

const stats: OverviewStats = {
  jobsBlocked: false,
  inProgress: 4,
  applied7d: 2,
  openTasks: 3,
};

describe("OverviewMetrics", () => {
  it("renders the three headline metrics", () => {
    render(<OverviewMetrics stats={stats} />);
    expect(screen.getByText("Active positions")).toBeInTheDocument();
    expect(screen.getByText("Applied (7d)")).toBeInTheDocument();
    expect(screen.getByText("Open tasks")).toBeInTheDocument();
    expect(screen.getByTestId("overview-metric-inProgress")).toHaveTextContent(
      "4",
    );
  });

  it("renders an em-dash and the notice for a blocked jobs family", () => {
    render(<OverviewMetrics stats={{ jobsBlocked: true, openTasks: 2 }} />);
    expect(screen.getByTestId("overview-metric-inProgress")).toHaveTextContent(
      "—",
    );
    expect(screen.getByTestId("overview-metric-openTasks")).toHaveTextContent(
      "2",
    );
    expect(screen.getByTestId("jobs-unavailable-notice")).toBeInTheDocument();
  });
});

describe("OverviewReminders", () => {
  const reminder: OverviewReminder = {
    id: "task:1",
    kind: "task",
    title: "Follow up",
    at: new Date(Date.now() - 86_400_000).toISOString(),
    dateOn: null,
    href: "/dashboard/tasks",
    overdue: true,
  };

  it("renders nothing when there is nothing due", () => {
    const { container } = render(
      <OverviewReminders reminders={[]} timeZone="Asia/Shanghai" />,
    );
    expect(container.firstChild).toBeNull();
  });

  it("groups timed and date-only entries by account day", () => {
    const { container } = render(
      <OverviewReminders
        timeZone="Asia/Shanghai"
        reminders={[
          { ...reminder, at: "2026-12-17T16:30:00.000Z", overdue: false },
          { ...reminder, id: "task:2", dateOn: "2026-12-18", overdue: false },
        ]}
      />,
    );
    expect(container.querySelectorAll("time")).toHaveLength(1);
    expect(container.querySelector("time")).toHaveAttribute("datetime", "2026-12-18");
    expect(screen.getByText("00:30")).toBeInTheDocument();
    expect(screen.getByText("All day")).toBeInTheDocument();
  });

  it("lists due items and flags overdue ones", () => {
    render(
      <OverviewReminders reminders={[reminder]} timeZone="Asia/Shanghai" />,
    );
    expect(screen.getByTestId("overview-reminders")).toBeInTheDocument();
    expect(screen.getByText("Follow up")).toBeInTheDocument();
    expect(screen.getByText(/Overdue/)).toBeInTheDocument();
  });
});

describe("RecentUpdates", () => {
  const jobs = ok([
    {
      id: "j1",
      appliedDate: "2026-10-20T00:00:00Z",
      JobTitle: { label: "Engineer" },
      Company: { label: "Acme" },
      Status: { label: "Applied", value: "applied" },
    },
  ]);
  it("lists recent applications newest first", () => {
    render(<RecentUpdates jobs={jobs} />);
    const links = screen.getAllByRole("link");
    expect(links[0]).toHaveTextContent("Engineer");
    expect(links[0]).toHaveAttribute("href", "/dashboard/myjobs/j1");
  });

  it("shows a compact empty state instead of a large blank card", () => {
    render(<RecentUpdates jobs={ok([])} />);
    expect(screen.getByText("No recent updates")).toBeInTheDocument();
  });

  it("degrades job rows to the notice", () => {
    render(<RecentUpdates jobs={blocked as any} />);
    expect(screen.getByTestId("jobs-unavailable-notice")).toBeInTheDocument();
  });
});

describe("BoardTotals", () => {
  const abInsights = (
    data?: CareerInsightsData,
  ): CareerInsightsPayload => ({
    blocked: false,
    openTasks: 3,
    followUps: { total: 4, overdueCount: 1, tasksOnly: false },
    data: data ?? {
      family: "ab",
      migratedOrigin: false,
      awaitingReflectionInterviews: null,
      board: {
        total: 9,
        inProgress: 6,
        appliedPositions: 5,
        appliedAttempts: 7,
        interview: { scope: "rounds", completedRounds: 2, scheduledRounds: 1 },
        offersCurrent: 1,
      },
      statusDistribution: [],
      trend7: { days: [], total: 0 },
      trend30: { days: [], total: 0 },
      calendarByYear: {},
    },
  });

  it("renders the insight metrics including round and task cards", () => {
    render(<BoardTotals insights={abInsights()} />);
    expect(screen.getByTestId("board-total-total")).toHaveTextContent("9");
    expect(screen.getByTestId("board-total-inProgress")).toHaveTextContent("6");
    expect(screen.getByTestId("board-total-applied")).toHaveTextContent("5");
    expect(screen.getByTestId("board-total-interviews")).toHaveTextContent("2");
    expect(
      screen.getByTestId("board-total-interviewScheduled"),
    ).toHaveTextContent("1");
    expect(screen.getByTestId("board-total-offers")).toHaveTextContent("1");
    expect(screen.getByTestId("board-total-followUps")).toHaveTextContent("4");
    expect(screen.getByTestId("board-total-openTasks")).toHaveTextContent("3");
  });

  it("opens only the selected round list and links to its job", async () => {
    const user = userEvent.setup();
    const payload = abInsights();
    payload.details = {
      interviews: [
        { jobId: "j1", title: "Engineer", label: "Round one" },
        { jobId: "j1", title: "Engineer", label: "Round two" },
      ],
      interviewScheduled: [{ jobId: "j2", title: "Designer" }],
    };
    render(<BoardTotals insights={payload} />);
    await user.click(within(screen.getByTestId("board-total-interviews")).getByRole("button"));
    const dialog = within(screen.getByRole("dialog"));
    expect(dialog.getAllByRole("link")).toHaveLength(2);
    expect(dialog.getAllByRole("link")[0]).toHaveAttribute("href", "/dashboard/myjobs/j1");
    expect(dialog.queryByText("Designer")).toBeNull();
    await user.keyboard("{Escape}");
    await user.click(within(screen.getByTestId("board-total-interviewScheduled")).getByRole("button"));
    expect(within(screen.getByRole("dialog")).getByText("Designer")).toBeInTheDocument();
  });

  it("renders the M9 awaiting-debrief card only when the metric is present", () => {
    const insights = abInsights();
    render(<BoardTotals insights={insights} />);
    expect(
      screen.queryByTestId("board-total-awaitingReflection"),
    ).not.toBeInTheDocument();
    const withM9 = abInsights({
      ...insights.data!,
      awaitingReflectionInterviews: 2,
    });
    render(<BoardTotals insights={withM9} />);
    expect(
      screen.getByTestId("board-total-awaitingReflection"),
    ).toHaveTextContent("2");
  });

  it("labels the legacy interview card as a position count", () => {
    render(
      <BoardTotals
        insights={abInsights({
          family: "legacy",
          migratedOrigin: false,
          awaitingReflectionInterviews: null,
          board: {
            total: 9,
            inProgress: 6,
            appliedPositions: 5,
            appliedAttempts: null,
            interview: { scope: "positions", interviewingPositions: 3 },
            offersCurrent: 1,
          },
          statusDistribution: [],
          trend7: { days: [], total: 0 },
          trend30: { days: [], total: 0 },
          calendarByYear: {},
        })}
      />,
    );
    expect(screen.getByTestId("board-total-interviews")).toHaveTextContent("3");
    expect(
      screen.queryByTestId("board-total-interviewScheduled"),
    ).not.toBeInTheDocument();
  });

  it("renders the notice and em-dashes when blocked, keeping task metrics", () => {
    render(
      <BoardTotals
        insights={{
          blocked: true,
          code: "JOBS_READ_UNAVAILABLE",
          message: "blocked",
          openTasks: 2,
          followUps: { total: 1, overdueCount: 0, tasksOnly: true },
        }}
      />,
    );
    expect(screen.getByTestId("jobs-unavailable-notice")).toBeInTheDocument();
    expect(screen.getByTestId("board-total-total")).toHaveTextContent("—");
    expect(screen.getByTestId("board-total-applied")).toHaveTextContent("—");
    // Family-independent metrics stay real even when the jobs read is down.
    expect(screen.getByTestId("board-total-followUps")).toHaveTextContent("1");
    expect(screen.getByTestId("board-total-openTasks")).toHaveTextContent("2");
  });
});

describe("AnalyticsPanel", () => {
  const trend = ok({
    days: [
      { day: "Mon", value: 0 },
      { day: "Tue", value: 2 },
      { day: "Wed", value: 1 },
    ],
    total: 3,
  });
  const statusDist = ok([
    { status: "applied", count: 3 },
    { status: "interview", count: 1 },
  ]);
  const renderPanel = (
    overrides: Partial<Parameters<typeof AnalyticsPanel>[0]> = {},
  ) =>
    render(
      <AnalyticsPanel
        trend7={trend}
        trend30={trend}
        statusDist={statusDist}
        {...overrides}
      />,
    );

  it("shows the application trend by default", () => {
    renderPanel();
    expect(screen.getByTestId("trend-chart")).toHaveAttribute(
      "data-total",
      "3",
    );
  });

  it("shows tied peak interview dates and recomputes them across windows", async () => {
    const user = userEvent.setup();
    const days = Array.from({ length: 30 }, (_, i) => ({
      day: "D" + i, value: i === 0 ? 5 : i >= 28 ? 2 : 0,
    }));
    renderPanel({ interviewTrend: { days, total: 9 } });
    await user.click(screen.getByRole("tab", { name: "Interview trend" }));
    expect(screen.getByTestId("trend-chart")).toHaveAttribute("data-total", "4");
    expect(screen.getByText("Peak of 2 on D28 / D29")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "30 days" }));
    expect(screen.getByTestId("trend-chart")).toHaveAttribute("data-total", "9");
    expect(screen.getByText("Peak of 5 on D0")).toBeInTheDocument();
  });

  it("switches to the status breakdown", async () => {
    const user = userEvent.setup();
    renderPanel();
    await user.click(screen.getByRole("tab", { name: "Status breakdown" }));
    expect(screen.getByTestId("pie-chart")).toHaveAttribute("data-slices", "2");
    const legend = screen.getByTestId("status-legend");
    expect(within(legend).getByText("Applied")).toBeInTheDocument();
    expect(within(legend).getByText("3")).toBeInTheDocument();
  });

  it("shows a compact note instead of an empty chart", () => {
    renderPanel({
      trend7: ok({ days: [{ day: "Mon", value: 0 }], total: 0 }),
    });
    expect(screen.getByTestId("analytics-empty-note")).toHaveTextContent(
      "No applications in this window",
    );
    expect(screen.queryByTestId("trend-chart")).not.toBeInTheDocument();
  });

  it("degrades a blocked jobs family inside the affected tab", async () => {
    const user = userEvent.setup();
    renderPanel({ trend7: blocked as any, trend30: blocked as any });
    expect(screen.getByTestId("jobs-unavailable-notice")).toBeInTheDocument();
    await user.click(screen.getByRole("tab", { name: "Status breakdown" }));
    expect(
      screen.queryByTestId("jobs-unavailable-notice"),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("status-legend")).toBeInTheDocument();
  });
});
