// JOURNEY-OVERVIEW stage cards + NEXT-ACTIONS strip rendering contract
// (frozen §2.1–§2.4, §4.5): real routes only, capability-gated entries
// hidden rather than disabled, the agent slot only calls open() — passing
// the stage's role now that multi-agent landed — and the suggestions block
// disappears entirely on a clean read.
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import JourneySection from "@/components/dashboard/JourneySection";
import { translate } from "@/i18n/translate";
import { readQuickShortcutIds, resetQuickShortcutsPreference, writeQuickShortcutIds } from "@/lib/dashboard/quickShortcuts";
import { resetToolbarSkillsPreference } from "@/lib/agent/skills/preferences";
import NextActions from "@/components/dashboard/NextActions";
import {
  NEXT_ACTION_RULE,
  type NextActionItem,
} from "@/lib/career/nextActionsContract";
import type { NextActionsData } from "@/actions/dashboard/nextActions";
import enMessages from "../../src/i18n/messages/en.json";

const mocks = vi.hoisted(() => ({
  open: vi.fn(),
  surfaces: {
    freshNativeFull: false,
    jobMutationsEnabled: true,
    resumeV1Enabled: true,
    legacyResumeMutationsEnabled: true,
  },
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => "/dashboard",
  useSearchParams: () => new URLSearchParams(""),
}));

vi.mock("@/components/agent/AgentChatProvider", () => ({
  useAgentChat: () => ({ open: mocks.open }),
}));

vi.mock("@/context/CareerSurfacesContext", () => ({
  useCareerSurfaces: () => mocks.surfaces,
}));

const dict: Record<string, string> = {};
const collect = (node: Record<string, unknown>, prefix = ""): void => {
  for (const [key, value] of Object.entries(node)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (typeof value === "string") dict[path] = value;
    else if (value && typeof value === "object") {
      collect(value as Record<string, unknown>, path);
    }
  }
};
collect(enMessages);

vi.mock("@/i18n", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@/i18n")>();
  return {
    ...mod,
    useI18n: () => ({
      locale: "en",
      setLocale: () => {},
      t: (key: string, params?: Record<string, string | number>) =>
        (dict[key] ?? key).replace(/\{(\w+)\}/g, (_match, name: string) =>
          String(params?.[name] ?? `{${name}}`),
        ),
      formatDate: () => "",
      formatMonthYear: () => "",
      formatDateTime: () => "",
      formatNumber: () => "",
    }),
  };
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.surfaces = {
    freshNativeFull: false,
    jobMutationsEnabled: true,
    resumeV1Enabled: true,
    legacyResumeMutationsEnabled: true,
  };
});

describe("JourneySection", () => {
  beforeEach(() => {
    resetQuickShortcutsPreference();
    resetToolbarSkillsPreference();
  });

  it("renders the three default create and subpage shortcuts", () => {
    render(<JourneySection jobsAbRead />);
    expect(screen.getByTestId("journey-overview")).toBeInTheDocument();
    expect(screen.getByText("Quick launch")).toBeInTheDocument();
    for (const [testid, href] of [
      ["quick-shortcut-addJob", "/dashboard/myjobs?add-job=true"],
      ["quick-shortcut-upcoming", "/dashboard/myjobs?tab=upcoming"],
      ["quick-shortcut-addTask", "/dashboard/tasks?add-task=true"],
    ] as const) {
      const link = screen.getByTestId(testid);
      expect(link).toHaveAttribute("href", href);
      expect(link.querySelectorAll("svg")).toHaveLength(2);
    }
    expect(screen.queryByTestId("quick-shortcut-voca")).not.toBeInTheDocument();
  });

  it("serves aligned zh-CN quick-launch copy from the integrated dictionary", () => {
    expect(translate("zh-CN", "dashboard.quickLaunchTitle")).toBe("快捷入口");
    expect(translate("zh-CN", "dashboard.quickLaunchCustomize")).toBe("自定义");
    expect(translate("zh-CN", "dashboard.quickLaunchVocaTitle")).toBe("唤起 Voca");
  });

  it("preserves gated preferences and shows a temporary fallback when all saved items are unavailable", async () => {
    const user = userEvent.setup();
    localStorage.setItem("vocatrya:dashboard-quick-shortcuts:v1", JSON.stringify({
      items: ["resumes", "addJob", "upcoming"],
    }));
    mocks.surfaces.jobMutationsEnabled = false;
    mocks.surfaces.resumeV1Enabled = false;
    const { rerender } = render(<JourneySection jobsAbRead={false} />);

    expect(screen.queryByTestId("quick-shortcut-addJob")).not.toBeInTheDocument();
    expect(screen.queryByTestId("quick-shortcut-resumes")).not.toBeInTheDocument();
    expect(screen.queryByTestId("quick-shortcut-upcoming")).not.toBeInTheDocument();
    expect(screen.getByTestId("quick-shortcut-addTask")).toBeInTheDocument();

    await user.click(screen.getByTestId("quick-shortcuts-customize"));
    expect(screen.getAllByText("Currently unavailable")).toHaveLength(3);
    const search = screen.getByRole("searchbox");
    await user.type(search, "resume variants");
    expect(screen.queryByTestId("quick-shortcut-add-resumes")).not.toBeInTheDocument();
    expect(readQuickShortcutIds()).toEqual(["resumes", "addJob", "upcoming"]);

    mocks.surfaces.resumeV1Enabled = true;
    rerender(<JourneySection jobsAbRead={false} />);
    expect(screen.getByTestId("quick-shortcut-resumes")).toBeInTheDocument();
    expect(screen.queryByTestId("quick-shortcut-addTask")).not.toBeInTheDocument();
    expect(screen.getByTestId("quick-shortcut-remove-resumes")).toBeDisabled();
    await user.click(screen.getByTestId("quick-shortcut-remove-addJob"));
    expect(readQuickShortcutIds()).toEqual(["resumes", "upcoming"]);
  });

  it("searches by bilingual aliases, pins direct destinations, persists order, and resets", async () => {
    const user = userEvent.setup();
    const { unmount } = render(<JourneySection jobsAbRead />);
    await user.click(screen.getByTestId("quick-shortcuts-customize"));
    const search = screen.getByRole("searchbox");
    expect(screen.queryByTestId("quick-shortcut-add-settings:data-privacy")).not.toBeInTheDocument();

    await user.type(search, "备份");
    await user.click(screen.getByTestId("quick-shortcut-add-settings:data-privacy"));
    expect(search).toHaveValue("备份");
    expect(screen.getByText("Added")).toBeInTheDocument();
    expect(screen.getByTestId("quick-shortcut-settings:data-privacy")).toHaveAttribute(
      "href", "/dashboard/settings?section=data-privacy",
    );

    await user.clear(search);
    await user.type(search, "interview question");
    expect(screen.getByTestId("quick-shortcut-add-questions")).toBeInTheDocument();
    await user.click(screen.getByTestId("quick-shortcut-add-addQuestion"));
    expect(screen.getByTestId("quick-shortcut-addQuestion")).toHaveAttribute(
      "href", "/dashboard/questions?add-question=true",
    );
    await user.click(screen.getByTestId("quick-shortcut-move-up-settings:data-privacy"));
    await user.click(screen.getByTestId("quick-shortcut-remove-upcoming"));

    unmount();
    render(<JourneySection jobsAbRead />);
    const overview = within(screen.getByTestId("journey-overview"));
    expect(overview.getAllByRole("link").map((link) => link.dataset.testid)).toEqual([
      "quick-shortcut-addJob",
      "quick-shortcut-settings:data-privacy",
      "quick-shortcut-addTask",
      "quick-shortcut-addQuestion",
    ]);

    await user.click(screen.getByTestId("quick-shortcuts-customize"));
    await user.click(screen.getByTestId("quick-shortcuts-reset"));
    expect(screen.getByTestId("quick-shortcut-upcoming")).toBeInTheDocument();
    expect(screen.queryByTestId("quick-shortcut-settings:data-privacy")).not.toBeInTheDocument();
  });

  it("keeps search available at capacity and counts hidden saved shortcuts", async () => {
    writeQuickShortcutIds(["addJob", "upcoming", "resumes", "addTask", "jobs", "patrol", "questions", "voca"]);
    mocks.surfaces.resumeV1Enabled = false;
    const user = userEvent.setup();
    render(<JourneySection jobsAbRead />);
    await user.click(screen.getByTestId("quick-shortcuts-customize"));
    expect(screen.getByText("Pinned 8 / 8")).toBeInTheDocument();
    await user.type(screen.getByRole("searchbox"), "API KEY");
    const add = screen.getByTestId("quick-shortcut-add-settings:ai-services");
    expect(add).toBeDisabled();
    expect(screen.getByText(/Remove a shortcut to add another/)).toBeVisible();
    await user.click(screen.getByTestId("quick-shortcut-remove-resumes"));
    expect(add).toBeEnabled();
  });

  it.each([
    ["技能", "extensionSkills", "/dashboard/extensions?tab=skills"],
    ["连接与工具", "extensionConnections", "/dashboard/extensions?tab=connections"],
    ["配套工具", "extensionCompanion", "/dashboard/extensions?tab=companion"],
    ["Notion", "extensionNotion", "/dashboard/extensions/notion"],
    ["飞书", "extensionFeishu", "/dashboard/extensions/feishu"],
    ["招聘邮件", "extensionEmail", "/dashboard/extensions/email"],
    ["自动网申", "extensionAutoApply", "/dashboard/extensions/auto-apply"],
    ["项目演说", "decks", "/dashboard/extensions/decks"],
    ["幻灯片", "decks", "/dashboard/extensions/decks"],
    ["SOP 图解", "decks", "/dashboard/extensions/decks"],
    ["slides", "decks", "/dashboard/extensions/decks"],
    ["面试练习", "interview", "/dashboard/interview"],
    ["开始模拟面试", "startInterview", "/dashboard/interview/new"],
    ["我的简历", "resumes", "/dashboard/profile/resumes"],
    ["网申资料", "materials", "/dashboard/profile"],
    ["新建面试题", "addQuestion", "/dashboard/questions?add-question=true"],
  ])("finds and pins the direct destination for %s", async (query, id, href) => {
    const user = userEvent.setup();
    const { unmount } = render(<JourneySection jobsAbRead />);
    await user.click(screen.getByTestId("quick-shortcuts-customize"));
    await user.type(screen.getByRole("searchbox"), query);
    await user.click(screen.getByTestId(`quick-shortcut-add-${id}`));
    expect(readQuickShortcutIds()).toContain(id);

    unmount();
    render(<JourneySection jobsAbRead />);
    expect(screen.getByTestId(`quick-shortcut-${id}`)).toHaveAttribute("href", href);
  });

  it("opens a saved Voca shortcut directly with zero network side effects", async () => {
    writeQuickShortcutIds(["voca"]);
    const user = userEvent.setup();
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    render(<JourneySection jobsAbRead />);
    const vocaBtn = screen.getByTestId("quick-shortcut-voca");
    expect(vocaBtn).toHaveTextContent("Ask Voca");
    await user.click(vocaBtn);
    expect(mocks.open).toHaveBeenCalledTimes(1);
    expect(mocks.open).toHaveBeenNthCalledWith(1);
    expect(fetchMock).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});

describe("NextActions", () => {
  function data(partial: Partial<NextActionsData> = {}): NextActionsData {
    return {
      items: [],
      overflowCount: 0,
      overflowItems: [],
      timeZone: "Asia/Shanghai",
      jobsReadFamily: "ab",
      resumeReadFamily: "ab",
      ...partial,
    };
  }

  function item(
    partial: Omit<NextActionItem, "id" | "entityKey"> & {
      entityKey: string;
    },
  ): NextActionItem {
    return { ...partial, id: `${partial.ruleId}:${partial.entityKey}` };
  }

  it("renders nothing when no rule hits", () => {
    const { container } = render(<NextActions data={data()} />);
    expect(container.firstChild).toBeNull();
    expect(screen.queryByTestId("next-actions")).not.toBeInTheDocument();
  });

  it("links each suggestion to its real surface", () => {
    render(
      <NextActions
        data={data({
          items: [
            item({
              ruleId: NEXT_ACTION_RULE.R1,
              entityKey: "account",
              variant: "default",
              href: "/dashboard/profile",
            }),
            item({
              ruleId: NEXT_ACTION_RULE.R4,
              entityKey: "opp-1",
              variant: "default",
              href: "/dashboard/profile/resumes",
              jobTitle: "Staff Engineer",
            }),
          ],
        })}
      />,
    );
    expect(screen.getByText("Next steps")).toBeInTheDocument();
    expect(
      screen.getByTestId("next-action-R1:account"),
    ).toHaveAttribute("href", "/dashboard/profile");
    expect(
      screen.getByText("Start your career materials"),
    ).toBeInTheDocument();
    expect(
      screen.getByTestId("next-action-R4:opp-1"),
    ).toHaveAttribute("href", "/dashboard/profile/resumes");
    expect(
      screen.getByText(/Staff Engineer/),
    ).toBeInTheDocument();
  });

  it("distinguishes the R5 prepare and confirm-status variants", () => {
    render(
      <NextActions
        data={data({
          items: [
            item({
              ruleId: NEXT_ACTION_RULE.R5,
              entityKey: "step-1",
              variant: "prepare",
              href: "/dashboard/myjobs/opp-1?tab=timeline",
              jobTitle: "Engineer",
              stepLabel: "Phone screen",
              attentionAt: "2026-11-15T01:00:00.000Z",
              overdue: false,
            }),
            item({
              ruleId: NEXT_ACTION_RULE.R5,
              entityKey: "step-2",
              variant: "confirmStatus",
              href: "/dashboard/myjobs/opp-2?tab=timeline",
              jobTitle: "Designer",
              stepLabel: "Onsite",
              attentionAt: "2026-11-05T01:00:00.000Z",
              overdue: true,
            }),
          ],
        })}
      />,
    );
    expect(screen.getByText("Interview prep: Engineer")).toBeInTheDocument();
    expect(
      screen.getByText("Confirm interview status: Designer"),
    ).toBeInTheDocument();
    expect(
      screen.getByTestId("next-action-R5:step-1"),
    ).toHaveAttribute("href", "/dashboard/myjobs/opp-1?tab=timeline");
  });

  it("renders a DateOnly deadline as a calendar day, not an instant", () => {
    render(
      <NextActions
        data={data({
          items: [
            item({
              ruleId: NEXT_ACTION_RULE.R5,
              entityKey: "step-1",
              variant: "prepare",
              href: "/dashboard/myjobs/opp-1?tab=timeline",
              jobTitle: "Engineer",
              stepLabel: "Interview",
              attentionAt: "2026-11-16T16:00:00.000Z",
              dateOn: "2026-11-17",
              overdue: false,
            }),
          ],
        })}
      />,
    );
    expect(screen.getByText(/Nov 17/)).toBeInTheDocument();
  });

  it("summarizes capped candidates as a +N count", () => {
    render(
      <NextActions
        data={data({
          items: [
            item({
              ruleId: NEXT_ACTION_RULE.R3,
              entityKey: "account",
              variant: "noJobs",
              href: "/dashboard/myjobs?add-job=true",
            }),
          ],
          overflowCount: 2,
        })}
      />,
    );
    expect(
      screen.getByTestId("next-actions-overflow"),
    ).toHaveTextContent("+2 more suggestions");
  });

  it("expands the folded candidates and collapses them again", async () => {
    window.localStorage.clear();
    const user = userEvent.setup();
    render(
      <NextActions
        data={data({
          items: [
            item({
              ruleId: NEXT_ACTION_RULE.R1,
              entityKey: "account",
              variant: "default",
              href: "/dashboard/profile",
            }),
          ],
          overflowCount: 1,
          overflowItems: [
            item({
              ruleId: NEXT_ACTION_RULE.R4,
              entityKey: "opp-9",
              variant: "default",
              href: "/dashboard/profile/resumes",
              jobTitle: "Hidden Role",
            }),
          ],
        })}
      />,
    );
    expect(screen.queryByTestId("next-action-R4:opp-9")).not.toBeInTheDocument();
    await user.click(screen.getByTestId("next-actions-overflow"));
    expect(screen.getByTestId("next-action-R4:opp-9")).toBeInTheDocument();
    expect(screen.getByTestId("next-actions-overflow")).toHaveTextContent("Show less");
    await user.click(screen.getByTestId("next-actions-overflow"));
    expect(screen.queryByTestId("next-action-R4:opp-9")).not.toBeInTheDocument();
  });

  it("uses the noJobs and legacy R3 variants distinctly", () => {
    render(
      <NextActions
        data={data({
          items: [
            item({
              ruleId: NEXT_ACTION_RULE.R3,
              entityKey: "account",
              variant: "noJobs",
              href: "/dashboard/myjobs?add-job=true",
            }),
            item({
              ruleId: NEXT_ACTION_RULE.R3,
              entityKey: "account-legacy",
              variant: "unappliedLegacy",
              href: "/dashboard/myjobs",
            }),
          ],
        })}
      />,
    );
    expect(
      screen.getByText("Add your first target position"),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Mark your first application"),
    ).toBeInTheDocument();
  });
});
