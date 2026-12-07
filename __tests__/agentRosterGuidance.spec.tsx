import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import JourneySection from "@/components/dashboard/JourneySection";
import { AgentChatEmptyState } from "@/components/agent/AgentChatEmptyState";
import { AGENT_ROLE_TOOL_ALLOWLIST, AGENT_ROLES } from "@/lib/agent/agentRoles";
import {
  buildAgentChatSystemPrompt,
  buildNotionPromptSection,
} from "@/lib/agent/prompt";
import { AGENT_ROSTER, copyFor, rosterFallback } from "@/lib/agent/roleCopy";

const open = vi.hoisted(() => vi.fn());

vi.mock("@/components/brand/motion", () => ({
  mountVocatryaMotion: () => ({ dispose: vi.fn(), setState: vi.fn(), twist: vi.fn() }),
}));

vi.mock("@/components/agent/AgentChatProvider", () => ({
  useAgentChat: () => ({
    open,
    fillComposer: vi.fn(),
    focusComposer: vi.fn(),
    sendMessage: vi.fn(),
    activeRole: "insight" as const,
    context: { version: 1, items: [] },
    requestAddContext: vi.fn(),
  }),
}));

vi.mock("@/context/CareerSurfacesContext", () => ({
  useCareerSurfaces: () => ({
    freshNativeFull: false,
    jobMutationsEnabled: true,
    resumeV1Enabled: true,
  }),
}));

describe("historical role roster copy", () => {
  it("remains available for historical signatures without extension-specific claims", () => {
    const copy = copyFor((key) => key, "en");
    for (const role of AGENT_ROLES) {
      const entry = AGENT_ROSTER[role];
      expect(copy(entry.nameKey)).toBeTruthy();
      for (const key of [entry.dutyKey, entry.selfLeadKey, entry.selfHandoffKey]) {
        expect(copy(key)).not.toMatch(/notion/i);
        expect(rosterFallback(key, "zh-CN")).not.toMatch(/notion/i);
      }
    }
  });
});

describe("VOCA-S3 role-boundary retirement", () => {
  it("does not expose suggest_role on any active role allowlist", () => {
    for (const role of AGENT_ROLES) {
      expect(AGENT_ROLE_TOOL_ALLOWLIST[role]).not.toContain("suggest_role");
    }
  });

  it("keeps legacy role prompts free of sibling roster and handoff instructions", () => {
    for (const role of AGENT_ROLES) {
      const prompt = buildAgentChatSystemPrompt("en", {
        agentRole: role,
        notionTools: [],
      });
      expect(prompt).not.toContain("sibling assistants");
      expect(prompt).not.toContain("suggest_role");
      expect(prompt).not.toContain("compass icon");
      expect(prompt).not.toContain("telescope icon");
    }
  });

  it("describes read-only Notion access honestly without routing the user to another role", () => {
    const section = buildNotionPromptSection(["notion_search", "notion_read"], {
      agentRole: "insight",
    });
    expect(section).toContain("read-only");
    expect(section).toContain("notion_search finds");
    expect(section).toContain("notion_read reads");
    expect(section).not.toContain("notion_create_page");
    expect(section).not.toContain("suggest_role");
    expect(section).not.toContain("compass icon");
    expect(section).toContain("Do not say Notion is disconnected");
  });

  it("names only the write tool that was actually registered", () => {
    const section = buildNotionPromptSection(["notion_create_page"], {
      agentRole: "pilot",
    });
    expect(section).toContain("notion_create_page creates a page");
    expect(section).not.toContain("notion_append_content");
    expect(section).not.toContain("notion_update_record");
    expect(section).not.toContain("notion_update_content");
    expect(section).not.toContain("notion_delete_pages");
  });
});

describe("homepage and empty state use the global Voca entry", () => {
  it("opens Voca with the stage skill pre-mounted", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    open.mockClear();
    render(<JourneySection jobsAbRead />);

    await user.click(screen.getByTestId("journey-agent-prepare"));
    await user.click(screen.getByTestId("journey-agent-act"));
    await user.click(screen.getByTestId("journey-agent-review"));

    expect(open).toHaveBeenNthCalledWith(1, { skill: "career-advisor" });
    expect(open).toHaveBeenNthCalledWith(2, { skill: "action-pilot" });
    expect(open).toHaveBeenNthCalledWith(3, { skill: "interview-coach" });
    expect(fetchMock).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it("renders the Voca empty state without the retired role roster", () => {
    render(<AgentChatEmptyState />);
    expect(screen.getByTestId("agent-avatar-voca")).toBeInTheDocument();
    expect(screen.getByText("Voca")).toBeInTheDocument();
    expect(screen.queryByTestId("agent-empty-self")).not.toBeInTheDocument();
    expect(screen.queryByTestId("agent-roster-legend")).not.toBeInTheDocument();
    expect(screen.queryByTestId("agent-avatar-pilot")).not.toBeInTheDocument();
    expect(screen.queryByTestId("agent-avatar-insight")).not.toBeInTheDocument();
    expect(screen.queryByTestId("agent-avatar-reflect")).not.toBeInTheDocument();
  });
});
