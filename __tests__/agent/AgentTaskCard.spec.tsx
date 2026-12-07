import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const listAgentTaskCards = vi.fn();
const resumeAgentTask = vi.fn();
const abandonAgentTask = vi.fn();
const openTaskSession = vi.fn();
let chat: Record<string, unknown>;

vi.mock("@/actions/agentTask.actions", () => ({
  listAgentTaskCards: (...a: unknown[]) => listAgentTaskCards(...a),
  resumeAgentTask: (...a: unknown[]) => resumeAgentTask(...a),
  abandonAgentTask: (...a: unknown[]) => abandonAgentTask(...a),
}));
vi.mock("@/components/agent/AgentChatProvider", () => ({
  useAgentChat: () => chat,
}));
vi.mock("@/lib/toast", () => ({ toastError: vi.fn(), toastSuccess: vi.fn() }));

import { AgentTaskCard } from "@/components/agent/AgentTaskCard";
import { toastError, toastSuccess } from "@/lib/toast";

function card(id: string, over: Record<string, unknown> = {}, nextAction: string | null = null) {
  return {
    task: {
      id,
      title: `Sprint ${id}`,
      milestone: "PRACTICING",
      status: "ACTIVE",
      blockedReason: null,
      acceptanceItems: [
        { key: "a", label: "Goal set", passes: true, evidenceRef: "g1" },
        { key: "b", label: "Mock round", passes: false },
      ],
      ...over,
    },
    nextAction,
  };
}

describe("AgentTaskCard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    openTaskSession.mockResolvedValue(true);
    chat = {
      isOpen: true,
      conversationId: "c1",
      activeTaskId: "t1",
      status: "ready",
      openTaskSession,
    };
  });

  it("renders nothing and skips fetching when the conversation has no bound task", () => {
    chat.activeTaskId = null;
    chat.conversationId = null;
    listAgentTaskCards.mockResolvedValue({ success: true, data: [card("t1")] });
    const { container } = render(<AgentTaskCard />);
    expect(container).toBeEmptyDOMElement();
    expect(listAgentTaskCards).not.toHaveBeenCalled();
  });

  it("renders nothing when the bound task is no longer live", async () => {
    listAgentTaskCards.mockResolvedValue({ success: true, data: [card("t2")] });
    const { container } = render(<AgentTaskCard />);
    await waitFor(() => expect(listAgentTaskCards).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
  });

  it("shows only the bound task collapsed and details on expand", async () => {
    listAgentTaskCards.mockResolvedValue({
      success: true,
      data: [
        card("t2"),
        card("t1", { status: "BLOCKED", blockedReason: "MISSING_FACTS" }, "Answer question 2"),
      ],
    });
    render(<AgentTaskCard />);
    expect(await screen.findByText("Sprint t1")).toBeInTheDocument();
    expect(screen.queryByTestId("agent-task-switch")).toBeNull();
    expect(screen.getByTestId("agent-task-stage")).toHaveTextContent("Practicing");
    expect(screen.getByTestId("agent-task-count")).toHaveTextContent("1/2");
    expect(screen.queryByTestId("agent-task-details")).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: /task details/i }));
    expect(screen.getByText("Goal set")).toBeInTheDocument();
    expect(screen.getByText("Mock round")).toBeInTheDocument();
    expect(screen.getByTestId("agent-task-blocked")).toHaveTextContent("Missing information");
    expect(screen.getByTestId("agent-task-next")).toHaveTextContent("Answer question 2");
  });

  it("reusing a bound session does not resend kickoff; HELD reports an error", async () => {
    listAgentTaskCards.mockResolvedValue({ success: true, data: [card("t1")] });
    resumeAgentTask.mockResolvedValueOnce({
      success: true,
      data: { conversationId: "c1", created: false, kickoffText: "Continue this task." },
    });
    render(<AgentTaskCard />);
    await screen.findByText("Sprint t1");
    await userEvent.click(screen.getByRole("button", { name: /task details/i }));
    await userEvent.click(screen.getByTestId("agent-task-continue"));
    await waitFor(() =>
      expect(openTaskSession).toHaveBeenCalledWith({ conversationId: "c1", kickoffText: undefined }),
    );
    expect(resumeAgentTask).toHaveBeenCalledWith("t1", { conversationId: "c1" });

    resumeAgentTask.mockResolvedValueOnce({ success: false, message: "HELD", code: "HELD" });
    await userEvent.click(screen.getByTestId("agent-task-continue"));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith(expect.stringContaining("Another session")));
  });

  it("abandons the bound task after inline confirmation and hides the card", async () => {
    listAgentTaskCards.mockResolvedValue({ success: true, data: [card("t1")] });
    abandonAgentTask.mockResolvedValueOnce({ success: true, data: { id: "t1", status: "ABANDONED" } });
    render(<AgentTaskCard />);
    await screen.findByText("Sprint t1");
    await userEvent.click(screen.getByRole("button", { name: /task details/i }));

    await userEvent.click(screen.getByTestId("agent-task-abandon"));
    expect(screen.getByTestId("agent-task-abandon-confirm")).toBeInTheDocument();
    await userEvent.click(screen.getByTestId("agent-task-abandon-cancel"));
    expect(screen.queryByTestId("agent-task-abandon-confirm")).toBeNull();
    expect(abandonAgentTask).not.toHaveBeenCalled();

    await userEvent.click(screen.getByTestId("agent-task-abandon"));
    await userEvent.click(screen.getByTestId("agent-task-abandon-yes"));
    await waitFor(() => expect(abandonAgentTask).toHaveBeenCalledWith("t1"));
    await waitFor(() => expect(screen.queryByTestId("agent-task-card")).toBeNull());
    expect(toastSuccess).toHaveBeenCalled();
  });

  it("keeps the card and reports an error when abandon fails", async () => {
    listAgentTaskCards.mockResolvedValue({ success: true, data: [card("t1")] });
    abandonAgentTask.mockResolvedValueOnce({ success: false, message: "boom" });
    render(<AgentTaskCard />);
    await screen.findByText("Sprint t1");
    await userEvent.click(screen.getByRole("button", { name: /task details/i }));
    await userEvent.click(screen.getByTestId("agent-task-abandon"));
    await userEvent.click(screen.getByTestId("agent-task-abandon-yes"));
    await waitFor(() => expect(toastError).toHaveBeenCalled());
    expect(screen.getByTestId("agent-task-card")).toBeInTheDocument();
  });

  it("clears the card immediately when switching to an unbound new conversation", async () => {
    listAgentTaskCards.mockResolvedValue({ success: true, data: [card("t1")] });
    const { rerender } = render(<AgentTaskCard />);
    await screen.findByText("Sprint t1");
    chat = { ...chat, conversationId: null, activeTaskId: null };
    rerender(<AgentTaskCard />);
    expect(screen.queryByTestId("agent-task-card")).toBeNull();
  });
});
