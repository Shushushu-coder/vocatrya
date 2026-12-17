import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AgentProposalStatus } from "@/components/agent/AgentProposalStatus";
import {
  decideOperationProposalAction,
  getOperationProposalsAction,
  listOperationProposalsAction,
  reproposeOperationAction,
  resolveUncertainProposalAction,
  restoreProposalSourceAction,
  withdrawOperationProposalAction,
} from "@/actions/operationProposal.actions";
import { resetOperationProposalStateForTests } from "@/components/agent/operationProposalState";
import { QUESTIONS_CHANGED_EVENT } from "@/lib/questions/questionsChangedEvent";

vi.mock("@/actions/operationProposal.actions", () => ({
  decideOperationProposalAction: vi.fn(),
  getOperationProposalAction: vi.fn(),
  getOperationProposalsAction: vi.fn(),
  listOperationProposalsAction: vi.fn(),
  reproposeOperationAction: vi.fn(),
  resolveUncertainProposalAction: vi.fn(),
  restoreProposalSourceAction: vi.fn(),
  withdrawOperationProposalAction: vi.fn(),
}));

const getBatch = vi.mocked(getOperationProposalsAction);
const decide = vi.mocked(decideOperationProposalAction);
const repropose = vi.mocked(reproposeOperationAction);
const resolve = vi.mocked(resolveUncertainProposalAction);
const withdraw = vi.mocked(withdrawOperationProposalAction);

const dto = (overrides: Record<string, unknown> = {}) => ({
  id: "p1",
  toolName: "notion_create_page",
  status: "APPROVED",
  derived: "queued",
  input: { title: "Offer log" },
  conversationId: "conv-1",
  sourceArchived: false,
  approvalId: "ap-1",
  toolCallId: "tc-1",
  createdAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  decidedAt: null,
  decisionReason: null,
  dispatched: false,
  taskId: "t-1",
  taskStatus: "QUEUED",
  outcomeStatus: null,
  outcome: null,
  manualResolution: null,
  supersedesId: null,
  ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  resetOperationProposalStateForTests();
  getBatch.mockResolvedValue({ success: true, data: [] } as never);
});

describe("AgentProposalStatus", () => {
  it("restarts polling after a terminal card is re-proposed and stops after settlement", async () => {
    vi.useFakeTimers();
    try {
      const pending = dto({ id: "p2", approvalId: "ap-2", derived: "pending", status: "PROPOSED" });
      const succeeded = dto({ id: "p2", approvalId: "ap-2", derived: "succeeded", outcomeStatus: "SUCCEEDED" });
      let p2Reads = 0;
      getBatch.mockImplementation((async (input: { proposalIds?: string[] }) => {
        if (input.proposalIds?.includes("p2")) {
          p2Reads += 1;
          return { success: true, data: [p2Reads === 1 ? pending : succeeded] };
        }
        return { success: true, data: [dto({ derived: "expired" })] };
      }) as never);
      repropose.mockResolvedValue({ success: true, data: { proposal: pending } } as never);
      const view = render(<AgentProposalStatus approvalId="ap-1" proposalId="p1" />);
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Propose again" }));
        await Promise.resolve();
      });
      expect(screen.getByText("Awaiting your decision")).toBeInTheDocument();
      await act(async () => { await vi.advanceTimersByTimeAsync(2500); });
      expect(screen.getByText("Written to Notion")).toBeInTheDocument();
      const reads = getBatch.mock.calls.length;
      await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
      expect(getBatch).toHaveBeenCalledTimes(reads);
      expect(getBatch).toHaveBeenLastCalledWith({ proposalIds: ["p2"], approvalIds: [] });
      view.unmount();
    } finally { vi.useRealTimers(); }
  });
  it("mounts read-only — one fetch, zero write or decide calls", async () => {
    getBatch.mockResolvedValue({ success: true, data: [dto()] } as never);
    render(<AgentProposalStatus proposalId="p1" />);
    expect(await screen.findByText("Queued for background execution")).toBeInTheDocument();
    expect(getBatch).toHaveBeenCalledTimes(1);
    for (const m of [
      decide,
      repropose,
      resolve,
      withdraw,
      vi.mocked(restoreProposalSourceAction),
      vi.mocked(listOperationProposalsAction),
    ]) {
      expect(m).not.toHaveBeenCalled();
    }
  });

  it("stops polling on a terminal state — no second fetch is scheduled", async () => {
    vi.useFakeTimers();
    try {
      getBatch.mockResolvedValue({
        success: true,
        data: [dto({ derived: "succeeded", outcomeStatus: "SUCCEEDED" })],
      } as never);
      render(<AgentProposalStatus proposalId="p1" />);
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(screen.getByText("Written to Notion")).toBeInTheDocument();
      const reads = getBatch.mock.calls.length;
      await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
      expect(getBatch).toHaveBeenCalledTimes(reads);
    } finally { vi.useRealTimers(); }
  });

  it("republishes a succeeded durable question write into the same-window questions-changed event", async () => {
    getBatch.mockResolvedValue({
      success: true,
      data: [dto({
        toolName: "questions_write",
        derived: "succeeded",
        outcomeStatus: "SUCCEEDED",
        outcome: {
          action: "update",
          status: "ok",
          saved: true,
          questionId: "q-durable-1",
          question: "Durable question",
          noChanges: false,
          changedFields: ["answer"],
        },
      })],
    } as never);
    const events: CustomEvent[] = [];
    const listener = (event: Event) => events.push(event as CustomEvent);
    window.addEventListener(QUESTIONS_CHANGED_EVENT, listener);
    try {
      render(<AgentProposalStatus proposalId="p1" />);
      expect(await screen.findByText(/Durable question/)).toBeInTheDocument();
      await waitFor(() => expect(events).toHaveLength(1));
      expect(events[0]?.detail).toEqual({
        updatedQuestionIds: ["q-durable-1"],
        createdQuestionIds: [],
      });
    } finally {
      window.removeEventListener(QUESTIONS_CHANGED_EVENT, listener);
    }
  });

  it("renders durable question conflicts with keys, current visible values, and a target link", async () => {
    getBatch.mockResolvedValue({
      success: true,
      data: [dto({
        toolName: "questions_write",
        derived: "failed",
        outcomeStatus: "FAILED",
        outcome: {
          action: "update",
          status: "failed",
          saved: false,
          questionId: "q-conflict-1",
          validationError: "The answer of this question changed after the proposal was made, so nothing was written.",
          conflictFields: ["answer"],
          latestSnapshot: {
            answer: { value: "<p>current <strong>visible</strong> answer</p>" },
          },
        },
      })],
    } as never);
    render(<AgentProposalStatus proposalId="p1" />);
    expect(await screen.findByText("Conflict keys: answer")).toBeInTheDocument();
    expect(screen.getByText(/Current values: answer: current visible answer/)).toBeInTheDocument();
    expect(screen.queryByText(/<strong>/)).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open the question" })).toHaveAttribute(
      "href",
      "/dashboard/questions?question=q-conflict-1",
    );
  });

  it("renders durable create batch rows, duplicate links, and partial-failure details", async () => {
    getBatch.mockResolvedValue({
      success: true,
      data: [dto({
        toolName: "questions_write",
        derived: "failed",
        outcomeStatus: "FAILED",
        outcome: {
          action: "create",
          status: "partial",
          saved: true,
          createdCount: 1,
          duplicateCount: 1,
          failedCount: 1,
          items: [
            { index: 0, question: "Created durable question", status: "created", questionId: "q-created" },
            { index: 1, question: "Duplicate durable question", status: "duplicate", existingQuestionId: "q-existing" },
            { index: 2, question: "Failed durable question", status: "failed", detail: "database rejected row" },
          ],
        },
      })],
    } as never);
    const events: CustomEvent[] = [];
    const listener = (event: Event) => events.push(event as CustomEvent);
    window.addEventListener(QUESTIONS_CHANGED_EVENT, listener);
    try {
      render(<AgentProposalStatus proposalId="p1" />);
      expect(await screen.findByText("Created durable question")).toBeInTheDocument();
      expect(screen.getByText("Duplicate durable question")).toBeInTheDocument();
      expect(screen.getByText("Failed durable question")).toBeInTheDocument();
      expect(screen.getByText("database rejected row")).toBeInTheDocument();
      expect(screen.getAllByRole("link", { name: "Open the question" })).toHaveLength(2);
      // Even though the batch-level proposal is failed, its created row is a
      // real persisted write and must reach same-window question views.
      expect(events).toHaveLength(1);
      expect(events[0]?.detail).toEqual({ updatedQuestionIds: [], createdQuestionIds: ["q-created"] });
    } finally {
      window.removeEventListener(QUESTIONS_CHANGED_EVENT, listener);
    }
  });

  it("shows the action's failure message instead of silently refreshing", async () => {
    getBatch.mockResolvedValue({
      success: true,
      data: [dto({ derived: "pending", status: "PROPOSED" })],
    } as never);
    decide.mockResolvedValue({
      success: false,
      message: "Proposal expired",
      code: "PROPOSAL_EXPIRED",
    } as never);
    render(<AgentProposalStatus proposalId="p1" />);
    await userEvent.click(
      await screen.findByRole("button", { name: "Approve" }),
    );
    expect(await screen.findByText("Proposal expired")).toBeInTheDocument();
  });

  it("a re-proposal swaps the card onto the returned new proposal without the old approval alias", async () => {
    const pending = dto({
      id: "p2",
      approvalId: "ap-2",
      derived: "pending",
      status: "PROPOSED",
      supersedesId: "p1",
    });
    getBatch.mockImplementation((async (input: { proposalIds?: string[] }) =>
      input.proposalIds?.includes("p2")
        ? { success: true, data: [pending] }
        : {
            success: true,
            data: [dto({
              derived: "uncertain",
              outcomeStatus: "UNCERTAIN",
              manualResolution: "NOT_HAPPENED",
            })],
          }) as never);
    repropose.mockResolvedValue({
      success: true,
      data: {
        proposalId: "p2",
        proposal: pending,
      },
    } as never);
    render(<AgentProposalStatus approvalId="ap-1" proposalId="p1" />);
    await userEvent.click(
      await screen.findByRole("button", { name: "Propose again" }),
    );
    await waitFor(() =>
      expect(screen.getByText("Awaiting your decision")).toBeInTheDocument(),
    );
    await waitFor(() =>
      expect(getBatch).toHaveBeenLastCalledWith({ proposalIds: ["p2"], approvalIds: [] }),
    );
  });

  it("gates re-proposal on attestation for unverified rows", async () => {
    getBatch.mockResolvedValue({
      success: true,
      data: [dto({
        derived: "unverified",
        taskId: null,
        taskStatus: null,
      })],
    } as never);
    render(<AgentProposalStatus proposalId="p1" />);
    expect(
      await screen.findByRole("button", { name: "Confirmed not happened" }),
    ).toBeInTheDocument();
    // No re-proposal button until the user attests what Notion shows.
    expect(
      screen.queryByRole("button", { name: "Propose again" }),
    ).not.toBeInTheDocument();
  });
});
