import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
const motionControls = vi.hoisted(() => ({
  dispose: vi.fn(),
  setState: vi.fn(),
  twist: vi.fn(),
}));
vi.mock("@/components/brand/motion", () => ({
  mountVocatryaMotion: () => motionControls,
}));

const sendMessage = vi.fn();
const fillComposer = vi.fn();
const focusComposer = vi.fn();
const requestAddContext = vi.fn();
let activeRole: "insight" | "pilot" | "reflect" = "pilot";
let preflight = { checked: true, ok: true };
let context = { version: 1, items: [] as Array<Record<string, string>> };

const listApplicationMaterials = vi.fn();
vi.mock("@/actions/applicationProfile.actions", () => ({
  listApplicationMaterials: (...args: unknown[]) => listApplicationMaterials(...args),
}));

vi.mock("@/components/agent/AgentChatProvider", () => ({
  useAgentChat: () => ({
    sendMessage,
    fillComposer,
    focusComposer,
    activeRole,
    preflight,
    context,
    requestAddContext,
  }),
}));

import { AgentChatEmptyState } from "@/components/agent/AgentChatEmptyState";
import { ResumeEvidenceStartDialog } from "@/components/agent/ResumeEvidenceStartDialog";

describe("AgentChatEmptyState", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    activeRole = "pilot";
    preflight = { checked: true, ok: true };
    context = { version: 1, items: [] };
  });

  it("renders the 72px idle Voca presence as a composer focus entry", async () => {
    render(<AgentChatEmptyState />);
    const avatar = screen.getByTestId("agent-avatar-voca");
    const button = screen.getByRole("button", { name: "Focus the composer" });
    expect(button).toContainElement(avatar);
    expect(avatar).toHaveAttribute("data-avatar-motion", "idle");
    expect(avatar).toHaveAttribute("data-avatar-color", "emerald");
    expect(avatar).toHaveAttribute("data-avatar-shape", "gumdrop");
    expect(avatar.querySelector("svg")).toHaveAttribute("width", "72");
    await userEvent.click(button);
    expect(focusComposer).toHaveBeenCalledTimes(1);
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("shows the concise Voca heading without the retired role roster or verbose intro text", () => {
    render(<AgentChatEmptyState />);
    expect(
      screen.getByText("Start a job-search conversation with Voca"),
    ).toBeInTheDocument();
    expect(screen.getByText("Voca")).toBeInTheDocument();
    expect(screen.queryByTestId("agent-empty-self")).not.toBeInTheDocument();
    expect(screen.queryByTestId("agent-roster-legend")).not.toBeInTheDocument();
    expect(screen.queryByTestId("agent-avatar-pilot")).not.toBeInTheDocument();
    expect(screen.queryByTestId("agent-avatar-insight")).not.toBeInTheDocument();
    expect(screen.queryByTestId("agent-avatar-reflect")).not.toBeInTheDocument();
    expect(screen.getByTestId("agent-empty-state").textContent).not.toMatch(
      /notion/i,
    );
  });

  it("shows four cross-capability suggestions that only fill the composer", async () => {
    render(<AgentChatEmptyState />);
    // Logo entry + 3 inline-skill quick entries + 4 suggestions.
    expect(screen.getAllByRole("button")).toHaveLength(8);
    await userEvent.click(screen.getByText("Add a job"));
    expect(fillComposer).toHaveBeenCalledWith(
      "Add this job posting to my jobs: ",
    );
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it.each([
    ["insight", "Check my match for this job"],
    ["reflect", "Talk through how that interview went"],
  ] as const)("keeps the %s-originated capability suggestion", (role, label) => {
    activeRole = role;
    render(<AgentChatEmptyState />);
    expect(screen.getByText(label)).toBeInTheDocument();
  });

  // D8: with no AI configured the send path is dead, but a suggestion still
  // fills the composer — the click itself never calls the model.
  it("keeps suggestions clickable when preflight failed", async () => {
    preflight = { checked: true, ok: false };
    render(<AgentChatEmptyState />);
    await userEvent.click(screen.getByText("Review my resume"));
    expect(fillComposer).toHaveBeenCalledWith("Review my resume");
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("does not duplicate context or skill pickers in the empty state", () => {
    render(<AgentChatEmptyState />);
    expect(screen.queryByRole("button", { name: "Choose a job" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Choose a resume" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Add context" })).not.toBeInTheDocument();
    expect(screen.queryByTestId("resume-evidence-entry")).not.toBeInTheDocument();
  });

  it("names the context job when one is selected", () => {
    context = {
      version: 1,
      items: [
        {
          kind: "job",
          entityId: "job-1",
          labelSnapshot: "AI Product Analyst",
          source: "AUTO",
        },
      ],
    };
    render(<AgentChatEmptyState />);
    expect(screen.getByText("AI Product Analyst")).toBeInTheDocument();
  });

  it("starts a Resume Evidence run by sending the single-experience pack, read-only", async () => {
    // Radix Select needs these in jsdom.
    Element.prototype.hasPointerCapture ??= () => false;
    Element.prototype.releasePointerCapture ??= () => {};
    Element.prototype.scrollIntoView ??= () => {};
    listApplicationMaterials.mockResolvedValue({
      success: true,
      data: [
        { id: "m1", type: "PROJECT", title: "Payments rewrite", evidence: [] },
        { id: "m2", type: "AWARD", title: "Other thing", evidence: [] },
      ],
    });
    const onOpenChange = vi.fn();
    const user = userEvent.setup();
    render(<ResumeEvidenceStartDialog open onOpenChange={onOpenChange} />);
    expect(await screen.findByTestId("resume-evidence-start-dialog")).toBeInTheDocument();
    await user.click(await screen.findByRole("combobox"));
    await user.click(await screen.findByRole("option", { name: "Payments rewrite" }));
    await user.type(
      screen.getByRole("textbox", { name: "Target job description (optional)" }),
      "Backend engineer",
    );
    await user.click(screen.getByRole("button", { name: "Start" }));
    expect(sendMessage).toHaveBeenCalledTimes(1);
    const text = sendMessage.mock.calls[0][0].parts[0].text as string;
    expect(text.startsWith("【本次授权包：仅限这一段经历】")).toBe(true);
    expect(text).toContain('"id": "m1"');
    expect(text).not.toContain("m2");
    expect(text).toContain("Backend engineer");
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("with nothing picked still starts the single-question path", async () => {
    listApplicationMaterials.mockResolvedValue({ success: true, data: [] });
    const onOpenChange = vi.fn();
    const user = userEvent.setup();
    render(<ResumeEvidenceStartDialog open onOpenChange={onOpenChange} />);
    await screen.findByTestId("resume-evidence-start-dialog");
    await user.click(screen.getByRole("button", { name: "Start" }));
    const text = sendMessage.mock.calls[0][0].parts[0].text as string;
    expect(text).toContain("experienceText:\n(空)");
  });
});
