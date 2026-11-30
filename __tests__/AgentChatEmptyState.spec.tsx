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

describe("AgentChatEmptyState", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    activeRole = "pilot";
    preflight = { checked: true, ok: true };
    context = { version: 1, items: [] };
  });

  it("renders the 72px idle presence as a composer focus entry", async () => {
    const { container } = render(<AgentChatEmptyState />);
    const mark = container.querySelector<SVGSVGElement>("svg[data-vocatrya-mark]");
    const button = screen.getByRole("button", { name: "Focus the composer" });
    expect(button).toContainElement(mark);
    expect(mark).toHaveAttribute("width", "72");
    expect(mark).toHaveAttribute("data-state", "idle");
    expect(mark).toHaveAttribute("data-animated", "true");
    expect(mark).toHaveAttribute("aria-hidden", "true");
    expect(mark).toHaveAttribute("focusable", "false");
    await userEvent.click(button);
    expect(focusComposer).toHaveBeenCalledTimes(1);
    expect(motionControls.twist).toHaveBeenCalledTimes(1);
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("shows the unified intro and legend without naming extensions", () => {
    render(<AgentChatEmptyState />);
    expect(screen.getByTestId("agent-empty-self")).toHaveTextContent(
      "Tell me what you need",
    );
    expect(screen.getByTestId("agent-empty-self")).toHaveTextContent(
      "confirmation before any write",
    );
    expect(screen.getByTestId("agent-roster-legend")).toHaveTextContent(
      "routed automatically",
    );
    expect(screen.getByTestId("agent-empty-state").textContent).not.toMatch(
      /notion/i,
    );
  });

  it("shows four role suggestions that only fill the composer", async () => {
    render(<AgentChatEmptyState />);
    const buttons = screen
      .getAllByRole("button")
      .filter((b) => b.closest("[data-testid='agent-empty-state']"));
    // Exactly four suggestions per role.
    expect(screen.getAllByRole("button")).toHaveLength(9); // logo entry + 4 suggestions + 3 context picks + Resume Evidence entry (Pilot)
    await userEvent.click(screen.getByText("Add a job"));
    expect(fillComposer).toHaveBeenCalledWith(
      "Add this job posting to my jobs: ",
    );
    expect(sendMessage).not.toHaveBeenCalled();
    void buttons;
  });

  it.each([
    ["insight", "Check my match for this job"],
    ["reflect", "Talk through how that interview went"],
  ] as const)("offers %s its own first suggestion", (role, label) => {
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

  it("keeps the context entries wired to the existing picker", async () => {
    render(<AgentChatEmptyState />);
    const user = userEvent.setup();
    for (const name of ["Choose a job", "Choose a resume", "Add context"]) {
      await user.click(screen.getByRole("button", { name }));
    }
    expect(requestAddContext).toHaveBeenCalledTimes(3);
    expect(fillComposer).not.toHaveBeenCalled();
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

  it("offers the Resume Evidence entry directly in the unified empty state", () => {
    const { unmount } = render(<AgentChatEmptyState />);
    expect(screen.getByTestId("resume-evidence-entry")).toHaveTextContent(
      "Dig into one experience",
    );
    unmount();
    activeRole = "insight";
    render(<AgentChatEmptyState />);
    expect(screen.getByTestId("resume-evidence-entry")).toHaveTextContent(
      "Dig into one experience",
    );
  });

  it("starts a run by sending the single-experience pack, read-only", async () => {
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
    const user = userEvent.setup();
    render(<AgentChatEmptyState />);
    await user.click(screen.getByTestId("resume-evidence-entry"));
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
  });

  it("with nothing picked still starts the single-question path", async () => {
    listApplicationMaterials.mockResolvedValue({ success: true, data: [] });
    const user = userEvent.setup();
    render(<AgentChatEmptyState />);
    await user.click(screen.getByTestId("resume-evidence-entry"));
    await screen.findByTestId("resume-evidence-start-dialog");
    await user.click(screen.getByRole("button", { name: "Start" }));
    const text = sendMessage.mock.calls[0][0].parts[0].text as string;
    expect(text).toContain("experienceText:\n(空)");
  });
});
