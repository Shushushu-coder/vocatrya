import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AGENT_NATIVE_SEARCH_PART_TYPE, AGENT_NATIVE_TOOL_PART_TYPE, AGENT_PASTE_PART_TYPE } from "@/models/agent.model";
import { AGENT_ENTITY_CHANGED_EVENT } from "@/lib/agent/agentEntityChangedEvent";
import { TODAY_PLAN_CHANGED_EVENT } from "@/lib/todayPlan/types";

const chat = {
  messages: [] as any[],
  status: "ready" as string,
  regenerate: vi.fn(),
  resumeStream: vi.fn(),
  addToolApprovalResponse: vi.fn(),
  toolStreams: {} as Record<string, string>,
  contextUsage: null as any,
  approvalPending: false,
  conversationId: "conv-1" as string | null,
};
vi.mock("@/components/agent/AgentChatProvider", () => ({
  useAgentChat: () => chat,
}));
const proposalMocks = vi.hoisted(() => ({
  getOperationProposalAction: vi.fn(),
  getOperationProposalsAction: vi.fn(),
  decideOperationProposalAction: vi.fn(),
  listOperationProposalsAction: vi.fn(),
  reproposeOperationAction: vi.fn(),
  resolveUncertainProposalAction: vi.fn(),
  restoreProposalSourceAction: vi.fn(),
  withdrawOperationProposalAction: vi.fn(),
}));
vi.mock("@/actions/operationProposal.actions", () => proposalMocks);
vi.mock("@/components/TipTapContentViewer", () => ({
  TipTapContentViewer: ({ content }: { content: string }) => (
    <div data-testid="tiptap-content" dangerouslySetInnerHTML={{ __html: content }} />
  ),
}));

import { AgentChatMessages } from "@/components/agent/AgentChatMessages";
import {
  resetOperationProposalStateForTests,
  scanOperationProposalRefs,
  upsertOperationProposal,
} from "@/components/agent/operationProposalState";

const toolPart = (state: string, extra: Record<string, unknown> = {}) => ({
  type: "tool-add_job",
  toolCallId: "c1",
  state,
  input: { company: "Acme", jobTitle: "Platform Engineer" },
  ...extra,
});

const assistant = (parts: any[], extra: Record<string, unknown> = {}) => ({
  id: "a1",
  role: "assistant",
  parts,
  ...extra,
});
const user = (parts: any[]) => ({ id: "u1", role: "user", parts });
const durableProposalDto = (overrides: Record<string, unknown> = {}) => ({
  id: "prop-1",
  toolName: "add_job",
  status: "PROPOSED",
  derived: "pending",
  revision: 1,
  input: { company: "Acme Corp", jobTitle: "Platform Engineer" },
  target: "Acme Corp · Platform Engineer",
  conversationId: "conv-1",
  sourceArchived: false,
  approvalId: "ap-1",
  toolCallId: "native-1",
  createdAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  decidedAt: null,
  decisionReason: null,
  dispatched: false,
  taskId: null,
  taskStatus: null,
  outcomeStatus: null,
  outcome: null,
  manualResolution: null,
  supersedesId: null,
  ...overrides,
});
const nativeProposalPart = (dto: { id: string; approvalId: string }, tool = "add_job") => ({
  type: AGENT_NATIVE_TOOL_PART_TYPE,
  id: `native-tool-${dto.id}`,
  data: {
    version: 1,
    kind: "tool",
    itemId: `item-${dto.id}`,
    tool,
    status: "approval_required",
    proposalId: dto.id,
    approvalId: dto.approvalId,
  },
});
const expandTrace = async () => {
  const trace = await screen.findByTestId("agent-tool-trace");
  await userEvent.click(within(trace).getByRole("button"));
};

const posting = "Senior Platform Engineer at Acme. We run payments reliability.";

describe("AgentChatMessages", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetOperationProposalStateForTests();
    proposalMocks.getOperationProposalsAction.mockResolvedValue({ success: true, data: [] });
    chat.messages = [];
    chat.status = "ready";
    chat.toolStreams = {};
    chat.contextUsage = null;
  });

  it("scans detached-write approval identities without polling unrelated static approvals", () => {
    const refs = scanOperationProposalRefs([
      assistant([
        {
          type: "tool-notion_create_page",
          toolCallId: "notion-call-1",
          state: "approval-requested",
          input: { parentId: "page-1" },
          approval: { id: "notion-approval-1" },
        },
        {
          type: "tool-feishu_create_doc",
          toolCallId: "feishu-call-1",
          state: "approval-requested",
          input: { title: "Doc" },
          approval: { id: "feishu-approval-1" },
        },
        {
          type: "tool-add_job",
          toolCallId: "local-call-1",
          state: "approval-requested",
          input: { company: "Acme" },
          approval: { id: "local-approval-1" },
        },
      ]),
    ] as never[]);
    expect(refs).toEqual([
      { approvalId: "notion-approval-1" },
      { approvalId: "feishu-approval-1" },
    ]);
  });

  it("keeps a static detached-write approval title, trace and detail on the same durable terminal state", async () => {
    const dto = durableProposalDto({
      id: "prop-static-notion",
      approvalId: "notion-approval-static",
      toolName: "notion_create_page",
      status: "APPROVED",
      derived: "succeeded",
      revision: 2,
      outcomeStatus: "SUCCEEDED",
      outcome: { saved: true, pageId: "page-1", title: "Offer notes" },
    });
    proposalMocks.getOperationProposalsAction.mockResolvedValue({ success: true, data: [dto] });
    chat.messages = [
      assistant([
        {
          type: "tool-notion_create_page",
          toolCallId: "notion-static-call",
          state: "approval-requested",
          input: { title: "Offer notes" },
          approval: { id: "notion-approval-static" },
        },
      ]),
    ];
    render(<AgentChatMessages />);
    await waitFor(() => expect(screen.getByTestId("agent-tool-trace")).toHaveAttribute("data-state", "completed"));
    await expandTrace();
    await waitFor(() => expect(screen.getAllByText("Written to Notion").length).toBeGreaterThanOrEqual(3));
    expect(screen.queryByRole("button", { name: "Confirm" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Approve" })).not.toBeInTheDocument();
    expect(screen.getByTestId("agent-proposal-status")).toHaveAttribute("data-derived", "succeeded");
  });

  it("does not strand a live detached approval as missing before finishConversationRequest creates its row", async () => {
    vi.useFakeTimers();
    try {
      const dto = durableProposalDto({
        id: "prop-static-notion-late",
        approvalId: "notion-approval-late",
        toolName: "notion_create_page",
        status: "APPROVED",
        derived: "succeeded",
        revision: 2,
        outcomeStatus: "SUCCEEDED",
        outcome: { saved: true, pageId: "page-late", title: "Late row" },
      });
      let rows: unknown[] = [];
      proposalMocks.getOperationProposalsAction.mockImplementation(async () => ({ success: true, data: rows }));
      chat.messages = [
        assistant([
          {
            type: "tool-notion_create_page",
            toolCallId: "notion-static-late-call",
            state: "approval-requested",
            input: { title: "Late row" },
            approval: { id: "notion-approval-late" },
          },
        ]),
      ];
      render(<AgentChatMessages />);
      // Two empty reads can race the end-of-turn transaction that creates the
      // durable row. The grace window must keep syncing instead of freezing
      // this approval as permanently missing.
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      await act(async () => { await vi.advanceTimersByTimeAsync(2500); });
      rows = [dto];
      await act(async () => { await vi.advanceTimersByTimeAsync(2500); });
      fireEvent.click(within(screen.getByTestId("agent-tool-trace")).getByRole("button"));
      expect(screen.getByTestId("agent-proposal-status")).toHaveAttribute("data-derived", "succeeded");
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders the running card while the tool input is still arriving", () => {
    chat.messages = [assistant([toolPart("input-available")])];
    render(<AgentChatMessages />);
    expect(screen.getByText(/preparing to add a job/i)).toBeInTheDocument();
  });

  it("renders the approval card for approval-requested", () => {
    chat.messages = [
      assistant([toolPart("approval-requested", { approval: { id: "ap1" } })]),
    ];
    render(<AgentChatMessages />);
    expect(screen.getByText("Needs approval")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Confirm" })).toBeInTheDocument();
  });

  it("collapses a finished tool into a trace and expands its result card", async () => {
    chat.messages = [
      assistant([
        toolPart("output-available", {
          output: { created: true, jobId: "j1", resolutions: [] },
        }),
      ]),
    ];
    render(<AgentChatMessages />);
    expect(screen.getByTestId("agent-tool-trace")).toHaveAttribute("data-state", "completed");
    expect(screen.queryByText("Needs approval")).not.toBeInTheDocument();
    await expandTrace();
    expect(screen.getAllByText(/added/i).length).toBeGreaterThan(0);
  });

  // AWU-APPROVAL: an approval-gated tool's settled states stay on the
  // approval card — executed/denied/failed — beside the outcome card.
  it("settles an approved call into Executed beside the result card", async () => {
    chat.messages = [
      assistant([
        toolPart("output-available", {
          approval: { id: "ap1", approved: true },
          output: { created: true, jobId: "j1", resolutions: [] },
        }),
      ]),
    ];
    render(<AgentChatMessages />);
    await expandTrace();
    expect(screen.getByText("Executed")).toBeInTheDocument();
    expect(screen.getAllByText(/added/i).length).toBeGreaterThan(0);
  });

  it("shows a denied call as Declined without a result card", async () => {
    chat.messages = [
      assistant([
        toolPart("output-denied", {
          approval: { id: "ap1", approved: false, reason: "wrong company" },
        }),
      ]),
    ];
    render(<AgentChatMessages />);
    await expandTrace();
    expect(screen.getByText("Declined")).toBeInTheDocument();
    expect(screen.getByText(/wrong company/)).toBeInTheDocument();
  });

  it("shows a failed call as Failed beside the retry card", async () => {
    chat.messages = [
      assistant([
        toolPart("output-error", {
          approval: { id: "ap1", approved: true },
          errorText: "provider unreachable",
        }),
      ]),
    ];
    render(<AgentChatMessages />);
    await expandTrace();
    expect(screen.getAllByText("Failed").length).toBeGreaterThan(0);
    expect(screen.getByText(/not added/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /retry/i })).toBeInTheDocument();
  });

  it("notes the dropped history above the transcript", () => {
    chat.contextUsage = { droppedTurnCount: 3 };
    chat.messages = [
      user([{ type: "text", text: "add a job" }]),
      assistant([{ type: "text", text: "Done." }]),
    ];
    render(<AgentChatMessages />);
    expect(screen.getByText(/left out of the last send/i)).toBeInTheDocument();
  });

  it("feeds the approval card the pasted text from the same thread", () => {
    chat.messages = [
      user([
        { type: "text", text: "add this" },
        {
          type: AGENT_PASTE_PART_TYPE,
          id: "p1",
          data: {
            id: "p1",
            text: posting,
            chars: posting.length,
            truncated: false,
          },
        },
      ]),
      assistant([toolPart("approval-requested", { approval: { id: "ap1" } })]),
    ];
    render(<AgentChatMessages />);
    expect(screen.getByText(/pasted verbatim/i)).toBeInTheDocument();
    expect(screen.getByText(new RegExp(posting.slice(0, 30)))).toBeInTheDocument();
  });

  it("offers Continue on a dead turn and calls regenerate only on click", async () => {
    chat.messages = [user([{ type: "text", text: "add a job" }])];
    render(<AgentChatMessages />);

    expect(chat.regenerate).not.toHaveBeenCalled();
    expect(chat.resumeStream).not.toHaveBeenCalled();

    // Exact name: the answer row under a reply carries a "Regenerate answer"
    // action — the banner's button is just "Regenerate".
    await userEvent.click(screen.getByRole("button", { name: "Regenerate" }));
    expect(chat.regenerate).toHaveBeenCalled();
    expect(chat.resumeStream).not.toHaveBeenCalled();
  });

  it("lets the continue notice be dismissed", async () => {
    chat.messages = [user([{ type: "text", text: "add a job" }])];
    render(<AgentChatMessages />);
    await userEvent.click(screen.getByRole("button", { name: /dismiss/i }));
    expect(
      screen.queryByRole("button", { name: "Regenerate" }),
    ).not.toBeInTheDocument();
  });

  it("offers Continue when a seeded transcript ends with a user message", () => {
    chat.messages = [user([{ type: "text", text: "add a job" }])];
    render(<AgentChatMessages />);
    expect(screen.getByRole("button", { name: /regenerate/i })).toBeInTheDocument();
  });

  it("does not offer Continue while the reply is still in flight", () => {
    chat.status = "submitted";
    chat.messages = [user([{ type: "text", text: "add a job" }])];
    render(<AgentChatMessages />);
    expect(
      screen.queryByRole("button", { name: /regenerate/i }),
    ).not.toBeInTheDocument();
  });

  it("does not offer Continue after a completed assistant turn", () => {
    chat.messages = [
      user([{ type: "text", text: "add a job" }]),
      assistant([{ type: "text", text: "Done." }]),
    ];
    render(<AgentChatMessages />);
    // No interrupted banner; the answer row's "Regenerate answer" is a
    // different control and stays.
    expect(
      screen.queryByRole("button", { name: "Regenerate" }),
    ).not.toBeInTheDocument();
  });

  it("shows the thinking row while the first assistant part is still pending", () => {
    chat.status = "submitted";
    chat.messages = [user([{ type: "text", text: "add a job" }])];
    render(<AgentChatMessages />);
    expect(screen.getByText(/connecting/i)).toBeInTheDocument();
  });

  it("shows the thinking row after a tool result while the reply is composed", () => {
    chat.status = "streaming";
    chat.messages = [
      assistant([
        toolPart("output-available", {
          output: { created: true, jobId: "j1", resolutions: [] },
        }),
      ]),
    ];
    render(<AgentChatMessages />);
    expect(screen.getByText(/thinking/i)).toBeInTheDocument();
  });

  it("does not double up on the running card, which spins already", () => {
    chat.status = "streaming";
    chat.messages = [assistant([toolPart("input-available")])];
    render(<AgentChatMessages />);
    expect(screen.getByText(/preparing to add a job/i)).toBeInTheDocument();
    expect(screen.queryByText(/thinking/i)).not.toBeInTheDocument();
  });

  it("does not show the thinking row while an approval is on screen", () => {
    chat.status = "streaming";
    chat.messages = [
      assistant([toolPart("approval-requested", { approval: { id: "ap1" } })]),
    ];
    render(<AgentChatMessages />);
    expect(screen.queryByText(/thinking/i)).not.toBeInTheDocument();
  });

  it("does not show the thinking row once text is arriving", () => {
    chat.status = "streaming";
    chat.messages = [assistant([{ type: "text", text: "I found the" }])];
    render(<AgentChatMessages />);
    expect(screen.queryByText(/thinking/i)).not.toBeInTheDocument();
  });

  it("does not show the thinking row on a settled transcript", () => {
    chat.messages = [
      user([{ type: "text", text: "add a job" }]),
      assistant([{ type: "text", text: "Done." }]),
    ];
    render(<AgentChatMessages />);
    expect(screen.queryByText(/thinking/i)).not.toBeInTheDocument();
  });

  it("renders assistant text as plain text, never as markdown media", () => {
    chat.messages = [
      assistant([{ type: "text", text: "![x](http://evil/a.png)" }]),
    ];
    const { container } = render(<AgentChatMessages />);
    expect(container.innerHTML).not.toContain("<img");
    expect(screen.getByTestId("tiptap-content")).toHaveTextContent(
      "![x](http://evil/a.png)",
    );
  });

  it("renders assistant markdown as formatted HTML", () => {
    chat.messages = [
      assistant([{ type: "text", text: "## Summary\n\n- one\n- two" }]),
    ];
    render(<AgentChatMessages />);
    const rendered = screen.getByTestId("tiptap-content");
    expect(rendered.innerHTML).toContain("<h2>Summary</h2>");
    expect(rendered.innerHTML).toContain("<li>one</li>");
  });

  it("leaves user text unformatted", () => {
    chat.messages = [user([{ type: "text", text: "## not a heading" }])];
    render(<AgentChatMessages />);
    expect(screen.queryByTestId("tiptap-content")).not.toBeInTheDocument();
    expect(screen.getByText("## not a heading")).toBeInTheDocument();
  });

  it("constrains long user bubbles while retaining line breaks and wrapping long tokens", () => {
    const text = `岗位职责\n${"https://example.test/" + "a".repeat(500)}\n任职要求`;
    chat.messages = [user([{ type: "text", text }])];
    render(<AgentChatMessages />);
    const bubble = screen.getByText((_, element) => element?.tagName === "P" && element.textContent === text);
    expect(bubble).toHaveClass("max-w-[85%]", "min-w-0", "whitespace-pre-wrap", "[overflow-wrap:anywhere]");
    expect(bubble.parentElement).toHaveClass("items-end");
  });

  it("does not render a link the model emitted", () => {
    chat.messages = [
      assistant([{ type: "text", text: "[click](https://evil.example/?d=x)" }]),
    ];
    render(<AgentChatMessages />);
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
  });

  // Reasoning parts produce only a controlled activity capsule. Their raw
  // scratchpad text must never render as prose, even when the capsule expands.
  it("renders reasoning as a privacy-preserving capsule in ordered position", async () => {
    chat.messages = [
      assistant([
        {
          type: "reasoning",
          text: "The user pasted a posting, so I omit jobDescription.",
          state: "done",
          providerMetadata: { vocatrya: { durationMs: 2300 } },
        },
        { type: "text", text: "Added." },
      ]),
    ];
    render(<AgentChatMessages />);
    const reasoning = screen.getByTestId("agent-reasoning-card");
    expect(reasoning).toHaveTextContent(/thought for 2\.3 seconds/i);
    expect(reasoning.compareDocumentPosition(screen.getByText("Added.")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByText(/omit jobDescription/)).not.toBeInTheDocument();
    await userEvent.click(within(reasoning).getByRole("button"));
    expect(screen.getByText(/internal reasoning is hidden/i)).toBeInTheDocument();
    expect(screen.queryByText(/omit jobDescription/)).not.toBeInTheDocument();
  });

  // The transcript no longer parses assistant prose for a SCORES line at all
  // — the card comes from the tool part. A model that emits one anyway is
  // rendered as the plain text it is.
  it("renders no score card for a scores line in assistant prose", () => {
    chat.messages = [
      assistant([
        {
          type: "text",
          text: "SCORES: overall=78 impact=72 clarity=81 ats=69\n\nSolid resume.",
        },
      ]),
    ];
    render(<AgentChatMessages />);
    expect(screen.queryByText("Impact")).not.toBeInTheDocument();
  });

  it("renders a follow-up answer with no score card", () => {
    chat.messages = [
      assistant([
        { type: "text", text: "Your ATS score is held back by the tables." },
      ]),
    ];
    render(<AgentChatMessages />);
    expect(screen.queryByText("Impact")).not.toBeInTheDocument();
  });

  const reviewRunning = {
    type: "tool-review_resume",
    toolCallId: "rv1",
    state: "input-available",
    input: {},
  } as any;

  it("renders the review as it streams, before the tool result exists", () => {
    chat.status = "streaming";
    chat.toolStreams = {
      rv1: "SCORES: overall=78 impact=72 clarity=81 ats=69\n\n## Summary\n\nSolid.",
    };
    chat.messages = [assistant([reviewRunning])];
    render(<AgentChatMessages />);
    expect(screen.getByText("Impact")).toBeInTheDocument();
    expect(screen.queryByText(/SCORES:/)).not.toBeInTheDocument();
    expect(screen.getByTestId("tiptap-content").innerHTML).toContain(
      "<h2>Summary</h2>",
    );
  });

  it("shows the running card until the first review token arrives", () => {
    chat.status = "streaming";
    chat.toolStreams = {};
    chat.messages = [assistant([reviewRunning])];
    render(<AgentChatMessages />);
    expect(screen.getByText(/reviewing your resume/i)).toBeInTheDocument();
  });

  it("renders a running match_job from its streamed text", () => {
    chat.toolStreams = {
      m1: "SCORES: match=72 recommendation=good\n\n## Summary\n\nStreaming.",
    };
    chat.messages = [
      {
        id: "a1",
        role: "assistant",
        parts: [
          {
            type: "tool-match_job",
            toolCallId: "m1",
            state: "input-available",
            input: {},
          },
        ],
      },
    ] as any;
    render(<AgentChatMessages />);
    expect(screen.getByText(/Streaming\./i)).toBeInTheDocument();
    expect(screen.queryByText(/SCORES:/)).not.toBeInTheDocument();
  });

  it("renders a running generate_cover_letter from its streamed text", () => {
    chat.toolStreams = {
      c1: "<think>planning</think>Dear Hiring Manager,\n\nI am writing.",
    };
    chat.messages = [
      {
        id: "a1",
        role: "assistant",
        parts: [
          {
            type: "tool-generate_cover_letter",
            toolCallId: "c1",
            state: "input-available",
            input: {},
          },
        ],
      },
    ] as any;
    render(<AgentChatMessages />);
    expect(screen.getByText(/Dear Hiring Manager/i)).toBeInTheDocument();
    expect(screen.queryByText(/planning/)).not.toBeInTheDocument();
  });

  it("renders a native search part in started state without duplicating the thinking indicator", () => {
    chat.status = "streaming";
    chat.messages = [
      assistant([
        {
          type: AGENT_NATIVE_SEARCH_PART_TYPE,
          id: "native-search-ws1",
          data: {
            version: 1,
            kind: "search",
            itemId: "ws1",
            status: "started",
            actionType: "search",
            query: "vocatrya careers",
            queries: ["vocatrya careers"],
            sources: [],
          },
        },
      ]),
    ];
    render(<AgentChatMessages />);
    const card = screen.getByTestId("agent-native-search-card");
    expect(card).toHaveAttribute("data-status", "started");
    expect(card).toHaveTextContent("vocatrya careers");
    expect(screen.queryByText(/thinking/i)).not.toBeInTheDocument();
  });

  it("renders completed native search records with clickable http/https sources only", () => {
    chat.messages = [
      assistant([
        {
          type: AGENT_NATIVE_SEARCH_PART_TYPE,
          id: "native-search-ws1",
          data: {
            version: 1,
            kind: "search",
            itemId: "ws1",
            status: "completed",
            actionType: "search",
            query: "platform engineer openings",
            queries: ["platform engineer openings"],
            sources: [
              { url: "https://example.com/jobs/1", host: "example.com", title: "Platform Engineer" },
              { url: "javascript:alert(1)", title: "Unsafe" },
            ],
          },
        },
        { type: "text", text: "Here are the verified results." },
      ]),
    ];
    render(<AgentChatMessages />);
    const link = screen.getByRole("link", { name: /Platform Engineer/i });
    expect(link).toHaveAttribute("href", "https://example.com/jobs/1");
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noopener noreferrer nofollow");
    expect(screen.queryByRole("link", { name: /Unsafe/i })).not.toBeInTheDocument();
    expect(screen.getByText("Here are the verified results.")).toBeInTheDocument();
  });

  it("does not fabricate search cards or clickable links when prose alone claims to have searched", () => {
    chat.messages = [
      assistant([
        { type: "text", text: "我已搜索 [虚假来源](https://fake.example/news)" },
      ]),
    ];
    render(<AgentChatMessages />);
    expect(screen.queryByTestId("agent-native-search-card")).not.toBeInTheDocument();
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
  });

  it("renders a running native business tool card without duplicating the thinking indicator", () => {
    chat.status = "streaming";
    chat.messages = [
      assistant([
        {
          type: AGENT_NATIVE_TOOL_PART_TYPE,
          id: "native-tool-t1",
          data: {
            version: 1,
            kind: "tool",
            itemId: "t1",
            tool: "list_jobs",
            status: "running",
          },
        },
      ]),
    ];
    render(<AgentChatMessages />);
    const card = screen.getByTestId("agent-native-tool-card");
    expect(card).toHaveAttribute("data-status", "running");
    expect(card).toHaveAttribute("data-tool", "list_jobs");
    expect(screen.queryByText(/thinking/i)).not.toBeInTheDocument();
  });

  it("renders a completed native business tool card with its bounded summaries", async () => {
    chat.messages = [
      assistant([
        {
          type: AGENT_NATIVE_TOOL_PART_TYPE,
          id: "native-tool-t2",
          data: {
            version: 1,
            kind: "tool",
            itemId: "t2",
            tool: "get_job",
            status: "completed",
            argumentsSummary: '{"jobId":"j1"}',
            resultSummary: "Platform Engineer at Acme",
          },
        },
        { type: "text", text: "Done." },
      ]),
    ];
    render(<AgentChatMessages />);
    await expandTrace();
    const card = screen.getByTestId("agent-native-tool-card");
    expect(card).toHaveAttribute("data-status", "completed");
    expect(card).toHaveTextContent("Platform Engineer at Acme");
    expect(screen.getByText("Done.")).toBeInTheDocument();
  });

  it("renders a failed native business tool card", async () => {
    chat.messages = [
      assistant([
        {
          type: AGENT_NATIVE_TOOL_PART_TYPE,
          id: "native-tool-t3",
          data: {
            version: 1,
            kind: "tool",
            itemId: "t3",
            tool: "today_plan_read",
            status: "failed",
            resultSummary: "denied",
          },
        },
      ]),
    ];
    render(<AgentChatMessages />);
    await expandTrace();
    const card = screen.getByTestId("agent-native-tool-card");
    expect(card).toHaveAttribute("data-status", "failed");
    expect(card).toHaveTextContent("denied");
  });

  it("does not fabricate tool cards for unknown native part shapes", () => {
    chat.messages = [
      assistant([
        {
          type: AGENT_NATIVE_TOOL_PART_TYPE,
          id: "native-tool-bad",
          data: { version: 1, kind: "tool", itemId: "x", tool: "add_job", status: "writing" },
        },
      ]),
    ];
    render(<AgentChatMessages />);
    expect(screen.queryByTestId("agent-native-tool-card")).not.toBeInTheDocument();
  });

  it("renders a native approval_required part as an approval card (never Completed) and updates on approve", async () => {
    const pendingDto = {
      id: "prop-add-1",
      toolName: "add_job",
      status: "PROPOSED",
      derived: "pending",
      revision: 1,
      input: {
        company: "Acme Corp",
        jobTitle: "Platform Engineer",
        location: "Shanghai",
      },
      target: "Acme Corp · Platform Engineer",
      conversationId: "conv-1",
      sourceArchived: false,
      approvalId: "ap-add-1",
      toolCallId: "native-mcp-1",
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      decidedAt: null,
      decisionReason: null,
      dispatched: false,
      taskId: null,
      taskStatus: null,
      outcomeStatus: null,
      outcome: null,
      manualResolution: null,
      supersedesId: null,
    };
    const succeededDto = {
      ...pendingDto,
      status: "APPROVED",
      derived: "succeeded",
      revision: 3,
      taskId: "task-1",
      taskStatus: "SUCCEEDED",
      outcomeStatus: "SUCCEEDED",
      outcome: {
        saved: true,
        created: true,
        company: "Acme Corp",
        title: "Platform Engineer",
      },
    };
    proposalMocks.getOperationProposalsAction.mockResolvedValue({ success: true, data: [pendingDto] });
    proposalMocks.decideOperationProposalAction.mockResolvedValueOnce({
      success: true,
      data: { state: "approved", proposal: { ...pendingDto, status: "APPROVED", derived: "queued", revision: 2, taskId: "task-1" } },
    });

    chat.messages = [
      assistant([
        {
          type: AGENT_NATIVE_TOOL_PART_TYPE,
          id: "native-tool-add1",
          data: {
            version: 1,
            kind: "tool",
            itemId: "add1",
            tool: "add_job",
            status: "approval_required",
            proposalId: "prop-add-1",
            approvalId: "ap-add-1",
          },
        },
      ]),
    ];

    render(<AgentChatMessages />);
    const card = screen.getByTestId("agent-native-tool-card");
    expect(card).toHaveAttribute("data-status", "approval_required");
    expect(card).toHaveAttribute("data-proposal-id", "prop-add-1");
    expect(screen.getByText("Needs approval")).toBeInTheDocument();
    expect(screen.queryByText("Completed")).not.toBeInTheDocument();
    expect((await screen.findAllByText("Awaiting your decision")).length).toBeGreaterThanOrEqual(3);
    expect(screen.getByText("Acme Corp")).toBeInTheDocument();
    expect(screen.getByText("Platform Engineer")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Approve" }));
    expect(proposalMocks.decideOperationProposalAction).toHaveBeenCalledWith({
      proposalId: "prop-add-1",
      decision: "approve",
    });
    // One shared upsert drives the timeline row, outer card and inner detail;
    // no layer remains at the frozen approval_required state.
    expect((await screen.findAllByText("Queued for background execution")).length).toBeGreaterThanOrEqual(3);
    expect(screen.getByTestId("agent-native-tool-card")).toHaveAttribute("data-status", "queued");

    await act(async () => {
      upsertOperationProposal(succeededDto);
    });
    await waitFor(() => expect(screen.getByTestId("agent-tool-trace")).toHaveAttribute("data-state", "completed"));
    await expandTrace();
    expect(screen.getByTestId("agent-tool-trace-items")).toHaveTextContent("Completed");
    expect(screen.getByTestId("agent-native-tool-card")).toHaveAttribute("data-status", "succeeded");
    expect(screen.getByTestId("agent-native-tool-card")).toHaveTextContent("Completed");
    expect(screen.getByTestId("agent-proposal-status")).toHaveAttribute("data-derived", "succeeded");
    expect(screen.getByTestId("agent-proposal-status")).toHaveTextContent("Completed");
  });

  it("renders a native queued write part honestly as Queued (never Completed or Written)", async () => {
    proposalMocks.getOperationProposalsAction.mockResolvedValue({
      success: true,
      data: [{
        id: "prop-q-1",
        toolName: "notion_create_page",
        status: "APPROVED",
        derived: "queued",
        revision: 2,
        input: { title: "Offer Tracker", content: "Offer details" },
        conversationId: "conv-1",
        sourceArchived: false,
        approvalId: "ap-q-1",
        toolCallId: "native-mcp-q1",
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        decidedAt: new Date().toISOString(),
        decisionReason: "FULL_ACCESS_PREAUTHORIZED",
        dispatched: false,
        taskId: "task-q-1",
        taskStatus: "QUEUED",
        outcomeStatus: null,
        outcome: null,
        manualResolution: null,
        supersedesId: null,
      }],
    });
    chat.messages = [
      assistant([
        {
          type: AGENT_NATIVE_TOOL_PART_TYPE,
          id: "native-tool-q1",
          data: {
            version: 1,
            kind: "tool",
            itemId: "q1",
            tool: "notion_create_page",
            status: "queued",
            proposalId: "prop-q-1",
            approvalId: "ap-q-1",
            taskId: "task-q-1",
          },
        },
      ]),
    ];

    render(<AgentChatMessages />);
    const card = screen.getByTestId("agent-native-tool-card");
    expect(card).toHaveAttribute("data-status", "queued");
    expect(screen.getByText("Queued")).toBeInTheDocument();
    expect((await screen.findAllByText("Queued for background execution")).length).toBeGreaterThanOrEqual(3);
    expect(screen.queryByText("Written to Notion")).not.toBeInTheDocument();
    expect(screen.queryByText("Completed")).not.toBeInTheDocument();
  });

  it.each([
    ["pending", "PROPOSED", null, "Awaiting your decision", "active"],
    ["queued", "APPROVED", null, "Queued for background execution", "active"],
    ["running", "APPROVED", null, "Executing…", "active"],
    ["cancelling", "APPROVED", null, "Cancelling…", "active"],
    ["succeeded", "APPROVED", "SUCCEEDED", "Completed", "completed"],
    ["failed", "APPROVED", "FAILED", "Write failed", "failed"],
    ["uncertain", "APPROVED", "UNCERTAIN", "Result needs verification", "attention"],
    ["cancelled", "APPROVED", "CANCELLED", "Cancelled", "stopped"],
    ["rejected", "REJECTED", null, "Rejected", "denied"],
    ["withdrawn", "WITHDRAWN", null, "Withdrawn", "stopped"],
    ["expired", "EXPIRED", null, "Expired — approval no longer valid", "stopped"],
    ["superseded", "SUPERSEDED", null, "Superseded by a newer proposal", "stopped"],
    ["unverified", "APPROVED", null, "Awaiting manual verification", "attention"],
  ] as const)(
    "keeps group, row, outer card and detail consistent for durable derived state %s",
    async (derived, proposalStatus, outcomeStatus, expectedLabel, aggregateState) => {
      const dto = durableProposalDto({
        id: `prop-${derived}`,
        approvalId: `ap-${derived}`,
        status: proposalStatus,
        derived,
        revision: 2,
        outcomeStatus,
        outcome: outcomeStatus === "SUCCEEDED"
          ? { saved: true, created: true, company: "Acme Corp", title: "Platform Engineer" }
          : outcomeStatus === "FAILED"
            ? { saved: false, status: "failed" }
            : null,
      });
      proposalMocks.getOperationProposalsAction.mockResolvedValue({ success: true, data: [dto] });
      chat.messages = [assistant([nativeProposalPart(dto)])];

      render(<AgentChatMessages />);
      const trace = screen.getByTestId("agent-tool-trace");
      await waitFor(() => expect(trace).toHaveAttribute("data-state", aggregateState));
      if (!screen.queryByTestId("agent-tool-trace-items")) await expandTrace();
      await waitFor(() => {
        expect(screen.getByTestId("agent-native-tool-card")).toHaveAttribute("data-status", derived);
      });
      expect(screen.getByTestId("agent-tool-trace-items")).toHaveTextContent(expectedLabel);
      expect(screen.getByTestId("agent-native-tool-card")).toHaveTextContent(expectedLabel);
      expect(screen.getByTestId("agent-proposal-status")).toHaveAttribute("data-derived", derived);
      expect(screen.getByTestId("agent-proposal-status")).toHaveTextContent(expectedLabel);
      if (aggregateState !== "active") expect(trace).toHaveTextContent(expectedLabel);
    },
  );

  it("aggregates a mixed group by the remaining active proposal, then collapses only after every item is terminal", async () => {
    const pending = durableProposalDto({ id: "prop-mixed", approvalId: "ap-mixed" });
    const succeeded = durableProposalDto({
      id: "prop-mixed",
      approvalId: "ap-mixed",
      status: "APPROVED",
      derived: "succeeded",
      revision: 3,
      outcomeStatus: "SUCCEEDED",
      outcome: { saved: true, created: true, company: "Acme Corp", title: "Platform Engineer" },
    });
    proposalMocks.getOperationProposalsAction.mockResolvedValue({ success: true, data: [pending] });
    chat.messages = [
      assistant([
        {
          type: "tool-list_jobs",
          toolCallId: "jobs-complete",
          state: "output-available",
          input: {},
          output: { status: "ok", jobs: [], total: 0, truncated: false },
        },
        nativeProposalPart(pending),
      ]),
    ];
    render(<AgentChatMessages />);
    await waitFor(() => expect(screen.getByTestId("agent-tool-trace")).toHaveAttribute("data-state", "active"));
    expect(screen.getByTestId("agent-tool-trace-items")).toHaveTextContent("List jobs");
    expect(screen.getByTestId("agent-tool-trace-items")).toHaveTextContent("Awaiting your decision");

    await act(async () => {
      upsertOperationProposal(succeeded);
    });
    await waitFor(() => expect(screen.getByTestId("agent-tool-trace")).toHaveAttribute("data-state", "completed"));
    expect(screen.queryByTestId("agent-tool-trace-items")).not.toBeInTheDocument();
    await expandTrace();
    expect(screen.getByTestId("agent-tool-trace-items")).toHaveTextContent("Completed");
    expect(screen.getByTestId("agent-native-tool-card")).toHaveAttribute("data-status", "succeeded");
  });

  it("publishes real question and deck entity changes once across collapse, remount and repeated syncs", async () => {
    const questionDto = durableProposalDto({
      id: "prop-question-notify",
      approvalId: "ap-question-notify",
      toolName: "questions_write",
      status: "APPROVED",
      derived: "failed", // partial batch create: real created rows still refresh once
      revision: 4,
      outcomeStatus: "FAILED",
      outcome: {
        action: "create",
        saved: true,
        items: [{ index: 0, status: "created", questionId: "q-created-1", question: "Tell me about yourself" }],
      },
    });
    const deckDto = durableProposalDto({
      id: "prop-deck-notify",
      approvalId: "ap-deck-notify",
      toolName: "deck_write",
      status: "APPROVED",
      derived: "succeeded",
      revision: 2,
      outcomeStatus: "SUCCEEDED",
      outcome: { action: "update", status: "ok", saved: true, deckId: "deck-1" },
    });
    proposalMocks.getOperationProposalsAction.mockResolvedValue({ success: true, data: [questionDto, deckDto] });
    const questionEvents: unknown[] = [];
    const deckEvents: unknown[] = [];
    const entityEvents: unknown[] = [];
    const questionListener = (event: Event) => questionEvents.push((event as CustomEvent).detail);
    const deckListener = (event: Event) => deckEvents.push((event as CustomEvent).detail);
    const entityListener = (event: Event) => entityEvents.push((event as CustomEvent).detail);
    window.addEventListener("vocatrya:questions-changed", questionListener);
    window.addEventListener("vocatrya:decks-changed", deckListener);
    window.addEventListener(AGENT_ENTITY_CHANGED_EVENT, entityListener);
    try {
      chat.messages = [
        assistant([
          nativeProposalPart(questionDto, "questions_write"),
          nativeProposalPart(deckDto, "deck_write"),
        ]),
      ];
      const first = render(<AgentChatMessages />);
      await waitFor(() => expect(questionEvents).toHaveLength(1));
      await waitFor(() => expect(deckEvents).toHaveLength(1));
      expect(proposalMocks.getOperationProposalsAction).toHaveBeenCalledWith(expect.objectContaining({
        proposalIds: expect.arrayContaining([questionDto.id, deckDto.id]),
      }));
      expect(questionEvents[0]).toMatchObject({ createdQuestionIds: ["q-created-1"] });
      expect(deckEvents[0]).toMatchObject({ updatedDeckIds: ["deck-1"] });
      await waitFor(() => expect(entityEvents).toHaveLength(2));
      expect(entityEvents).toEqual(expect.arrayContaining([
        expect.objectContaining({ proposalId: questionDto.id, revision: 4, toolName: "questions_write", entity: "question", entityId: "q-created-1" }),
        expect.objectContaining({ proposalId: deckDto.id, revision: 2, toolName: "deck_write", entityId: "deck-1" }),
      ]));

      // Collapse/unmount and remount the whole transcript: pinned state and
      // `(proposalId, revision)` dedupe suppress a second refresh.
      await expandTrace();
      first.unmount();
      render(<AgentChatMessages />);
      await waitFor(() => expect(proposalMocks.getOperationProposalsAction).toHaveBeenCalled());
      await act(async () => {
        upsertOperationProposal(questionDto);
        upsertOperationProposal(deckDto);
      });
      expect(questionEvents).toHaveLength(1);
      expect(deckEvents).toHaveLength(1);
      expect(entityEvents).toHaveLength(2);
    } finally {
      window.removeEventListener("vocatrya:questions-changed", questionListener);
      window.removeEventListener("vocatrya:decks-changed", deckListener);
      window.removeEventListener(AGENT_ENTITY_CHANGED_EVENT, entityListener);
    }
  });

  it("does not republish an already-claimed entity notification after an app restart", async () => {
    const dto = durableProposalDto({
      id: "prop-restart-notify",
      approvalId: "ap-restart-notify",
      toolName: "questions_write",
      status: "APPROVED",
      derived: "succeeded",
      revision: 2,
      outcomeStatus: "SUCCEEDED",
      outcome: { action: "update", saved: true, changedFields: ["answer"], questionId: "q-restart" },
    });
    // A previous app session already dispatched this exact `(proposalId,
    // revision)` notification. Rehydrating the same terminal row after restart
    // must not refresh-or-notify a second time.
    window.localStorage.setItem("vocatrya:agent-entity-notified:v1", JSON.stringify([`${dto.id}:2`]));
    proposalMocks.getOperationProposalsAction.mockResolvedValue({ success: true, data: [dto] });
    const events: unknown[] = [];
    const listener = (event: Event) => events.push((event as CustomEvent).detail);
    window.addEventListener("vocatrya:questions-changed", listener);
    try {
      chat.messages = [assistant([nativeProposalPart(dto, "questions_write")])];
      render(<AgentChatMessages />);
      await waitFor(() => expect(proposalMocks.getOperationProposalsAction).toHaveBeenCalled());
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(events).toHaveLength(0);
    } finally {
      window.removeEventListener("vocatrya:questions-changed", listener);
    }
  });

  it("bridges other real local-write outcomes into the shared entity backbone once, including the existing today-plan channel", async () => {
    const entityEvents: unknown[] = [];
    const entityListener = (event: Event) => entityEvents.push((event as CustomEvent).detail);
    let todayPlanEvents = 0;
    const todayPlanListener = () => { todayPlanEvents += 1; };
    window.addEventListener(AGENT_ENTITY_CHANGED_EVENT, entityListener);
    window.addEventListener(TODAY_PLAN_CHANGED_EVENT, todayPlanListener);
    try {
      const today = durableProposalDto({
        id: "prop-today-notify",
        approvalId: "ap-today-notify",
        toolName: "today_plan",
        status: "APPROVED",
        derived: "succeeded",
        revision: 2,
        outcomeStatus: "SUCCEEDED",
        outcome: { status: "ok", action: "add", saved: true, operationId: "op-1", changed: [{ id: "plan-item-1" }] },
      });
      const match = durableProposalDto({
        id: "prop-match-notify",
        approvalId: "ap-match-notify",
        toolName: "match_job",
        status: "APPROVED",
        derived: "succeeded",
        revision: 2,
        outcomeStatus: "SUCCEEDED",
        outcome: { status: "ok", analysisId: "analysis-1", jobId: "job-1" },
      });
      const interview = durableProposalDto({
        id: "prop-interview-notify",
        approvalId: "ap-interview-notify",
        toolName: "interview_write",
        status: "APPROVED",
        derived: "succeeded",
        revision: 2,
        outcomeStatus: "SUCCEEDED",
        outcome: { status: "ok", action: "upsert_round", saved: true, stepId: "step-1", jobId: "job-1" },
      });
      const unchangedJob = durableProposalDto({
        id: "prop-job-noop-notify",
        approvalId: "ap-job-noop-notify",
        toolName: "update_job",
        status: "APPROVED",
        derived: "succeeded",
        revision: 2,
        outcomeStatus: "SUCCEEDED",
        outcome: { updated: true, saved: true, noChanges: true, jobId: "job-noop" },
      });
      await act(async () => {
        upsertOperationProposal(today);
        upsertOperationProposal(match);
        upsertOperationProposal(interview);
        upsertOperationProposal(unchangedJob);
        upsertOperationProposal(today);
        upsertOperationProposal(match);
      });
      expect(entityEvents).toHaveLength(3);
      expect(entityEvents).toEqual(expect.arrayContaining([
        expect.objectContaining({ proposalId: today.id, toolName: "today_plan", entity: "today_plan" }),
        expect.objectContaining({ proposalId: match.id, toolName: "match_job", entity: "job", entityId: "job-1" }),
        expect.objectContaining({ proposalId: interview.id, toolName: "interview_write", entity: "interview", entityId: "step-1" }),
      ]));
      expect(todayPlanEvents).toBe(1);
    } finally {
      window.removeEventListener(AGENT_ENTITY_CHANGED_EVENT, entityListener);
      window.removeEventListener(TODAY_PLAN_CHANGED_EVENT, todayPlanListener);
    }
  });

  it("keeps syncing a pinned proposal while its conversation is switched away and publishes once when it settles", async () => {
    vi.useFakeTimers();
    const running = durableProposalDto({
      id: "prop-switch-notify",
      approvalId: "ap-switch-notify",
      toolName: "questions_write",
      status: "APPROVED",
      derived: "running",
      revision: 2,
      taskId: "task-switch-notify",
      taskStatus: "RUNNING",
    });
    const succeeded = durableProposalDto({
      ...running,
      derived: "succeeded",
      revision: 2,
      outcomeStatus: "SUCCEEDED",
      outcome: { action: "update", saved: true, changedFields: ["answer"], questionId: "q-switch" },
    });
    let current = running;
    proposalMocks.getOperationProposalsAction.mockImplementation(async () => ({ success: true, data: [current] }));
    const events: unknown[] = [];
    const listener = (event: Event) => events.push((event as CustomEvent).detail);
    window.addEventListener("vocatrya:questions-changed", listener);
    const proposalMessages = [assistant([nativeProposalPart(running, "questions_write")])];
    try {
      chat.messages = proposalMessages;
      const view = render(<AgentChatMessages />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(events).toHaveLength(0);

      chat.messages = [assistant([{ type: "text", text: "another conversation" }], { id: "a-other" })];
      view.rerender(<AgentChatMessages />);
      current = succeeded;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2500);
      });
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ updatedQuestionIds: ["q-switch"] });

      chat.messages = proposalMessages;
      view.rerender(<AgentChatMessages />);
      await act(async () => {
        upsertOperationProposal(succeeded);
        await vi.advanceTimersByTimeAsync(2500);
      });
      expect(events).toHaveLength(1);
    } finally {
      window.removeEventListener("vocatrya:questions-changed", listener);
      vi.useRealTimers();
    }
  });

  it("never publishes entity refreshes for noChanges or uncertain outcomes", async () => {
    const noChanges = durableProposalDto({
      id: "prop-nochanges-notify",
      approvalId: "ap-nochanges-notify",
      toolName: "questions_write",
      status: "APPROVED",
      derived: "succeeded",
      revision: 2,
      outcomeStatus: "SUCCEEDED",
      outcome: { action: "update", saved: true, noChanges: true, questionId: "q-same" },
    });
    const uncertain = durableProposalDto({
      id: "prop-uncertain-notify",
      approvalId: "ap-uncertain-notify",
      toolName: "questions_write",
      status: "APPROVED",
      derived: "uncertain",
      revision: 2,
      outcomeStatus: "UNCERTAIN",
      outcome: { action: "update", saved: true, changedFields: ["answer"], questionId: "q-uncertain" },
    });
    proposalMocks.getOperationProposalsAction.mockResolvedValue({ success: true, data: [noChanges, uncertain] });
    const events: unknown[] = [];
    const listener = (event: Event) => events.push((event as CustomEvent).detail);
    window.addEventListener("vocatrya:questions-changed", listener);
    try {
      chat.messages = [
        assistant([
          nativeProposalPart(noChanges, "questions_write"),
          nativeProposalPart(uncertain, "questions_write"),
        ]),
      ];
      render(<AgentChatMessages />);
      await waitFor(() => expect(proposalMocks.getOperationProposalsAction).toHaveBeenCalled());
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(events).toHaveLength(0);
    } finally {
      window.removeEventListener("vocatrya:questions-changed", listener);
    }
  });

  it.each([
    [
      "noChanges",
      {
        derived: "succeeded",
        outcomeStatus: "SUCCEEDED",
        outcome: { action: "update", saved: true, noChanges: true, questionId: "q-same", question: "Same question" },
        expectedLabel: "Completed",
        aggregateState: "completed",
        expectedDetail: "no storage change was needed",
      },
    ],
    [
      "conflict",
      {
        derived: "failed",
        outcomeStatus: "FAILED",
        outcome: {
          action: "update",
          saved: false,
          questionId: "q-conflict",
          conflictFields: ["answer"],
          latestSnapshot: { answer: { value: "user edited meanwhile" } },
          validationError: "The answer changed after approval, so nothing was written.",
        },
        expectedLabel: "Write failed",
        aggregateState: "failed",
        expectedDetail: "Conflict keys: answer",
      },
    ],
  ] as const)(
    "keeps the %s terminal outcome consistent and truthful across all layers",
    async (_name, fixture) => {
      const dto = durableProposalDto({
        id: `prop-${_name}-outcome`,
        approvalId: `ap-${_name}-outcome`,
        toolName: "questions_write",
        status: "APPROVED",
        derived: fixture.derived,
        revision: 3,
        outcomeStatus: fixture.outcomeStatus,
        outcome: fixture.outcome,
      });
      proposalMocks.getOperationProposalsAction.mockResolvedValue({ success: true, data: [dto] });
      chat.messages = [assistant([nativeProposalPart(dto, "questions_write")])];
      render(<AgentChatMessages />);
      await waitFor(() => expect(screen.getByTestId("agent-tool-trace")).toHaveAttribute("data-state", fixture.aggregateState));
      await expandTrace();
      expect(screen.getByTestId("agent-tool-trace-items")).toHaveTextContent(fixture.expectedLabel);
      expect(screen.getByTestId("agent-native-tool-card")).toHaveAttribute("data-status", fixture.derived);
      expect(screen.getByTestId("agent-native-tool-card")).toHaveTextContent(fixture.expectedLabel);
      expect(screen.getByTestId("agent-proposal-status")).toHaveTextContent(fixture.expectedLabel);
      expect(screen.getByTestId("agent-proposal-status")).toHaveTextContent(fixture.expectedDetail);
    },
  );

  it("keeps a partial-success outcome on the same failed identity across all layers", async () => {
    const partial = durableProposalDto({
      id: "prop-partial-outcome",
      approvalId: "ap-partial-outcome",
      toolName: "questions_write",
      status: "APPROVED",
      derived: "failed",
      revision: 3,
      outcomeStatus: "FAILED",
      outcome: {
        action: "create",
        saved: true,
        createdCount: 1,
        duplicateCount: 0,
        failedCount: 1,
        items: [
          { index: 0, status: "created", questionId: "q-created", question: "Created question" },
          { index: 1, status: "failed", question: "Failed question", detail: "validation failed" },
        ],
      },
    });
    proposalMocks.getOperationProposalsAction.mockResolvedValue({ success: true, data: [partial] });
    chat.messages = [assistant([nativeProposalPart(partial, "questions_write")])];
    render(<AgentChatMessages />);
    await waitFor(() => expect(screen.getByTestId("agent-tool-trace")).toHaveAttribute("data-state", "failed"));
    await expandTrace();
    await waitFor(() => expect(screen.getByTestId("agent-native-tool-card")).toHaveAttribute("data-status", "failed"));
    expect(screen.getByTestId("agent-tool-trace-items")).toHaveTextContent("Write failed");
    expect(screen.getByTestId("agent-native-tool-card")).toHaveTextContent("Write failed");
    expect(screen.getByTestId("agent-proposal-status")).toHaveTextContent("Write failed");
    expect(screen.getByTestId("agent-proposal-question-items")).toHaveTextContent("Created question");
    expect(screen.getByTestId("agent-proposal-question-items")).toHaveTextContent("Failed question");
  });

  it("aggregates adjacent concurrent tools into one ordered compact trace without raw JSON", async () => {
    chat.status = "streaming";
    chat.messages = [
      assistant([
        {
          type: "tool-list_jobs",
          toolCallId: "jobs-1",
          state: "input-available",
          input: { status: "APPLIED" },
        },
        {
          type: "tool-list_questions",
          toolCallId: "questions-1",
          state: "input-available",
          input: { query: "system design" },
        },
        { type: "text", text: "I am gathering both lists." },
      ]),
    ];
    render(<AgentChatMessages />);
    expect(screen.getAllByTestId("agent-tool-trace")).toHaveLength(1);
    const rows = screen.getByTestId("agent-tool-trace-items");
    expect(rows).toHaveTextContent("List jobs");
    expect(rows).toHaveTextContent("List questions");
    expect(rows).toHaveTextContent("system design");
    expect(rows.textContent).not.toContain('{"');
    expect(screen.getByText("I am gathering both lists.")).toBeInTheDocument();
  });

  it("collapses completed concurrent tools to one trace line and restores details on demand", async () => {
    chat.messages = [
      assistant([
        {
          type: "tool-list_jobs",
          toolCallId: "jobs-1",
          state: "output-available",
          input: {},
          output: { status: "ok", jobs: [], total: 0, truncated: false },
        },
        {
          type: "tool-list_questions",
          toolCallId: "questions-1",
          state: "output-available",
          input: {},
          output: { status: "ok", questions: [], total: 0, truncated: false },
        },
      ]),
    ];
    render(<AgentChatMessages />);
    const trace = screen.getByTestId("agent-tool-trace");
    expect(trace).toHaveAttribute("data-state", "completed");
    expect(trace).toHaveTextContent(/2 actions/i);
    expect(screen.queryByTestId("agent-tool-trace-items")).not.toBeInTheDocument();
    await expandTrace();
    expect(screen.getByTestId("agent-tool-trace-items")).toBeInTheDocument();
  });

  it("does not render an execution trace for a pure conversation turn", () => {
    chat.messages = [
      user([{ type: "text", text: "hello" }]),
      assistant([{ type: "text", text: "Hi." }]),
    ];
    render(<AgentChatMessages />);
    expect(screen.queryByTestId("agent-tool-trace")).not.toBeInTheDocument();
  });

  it("marks a persisted stopped partial generation at the end of the answer", () => {
    chat.messages = [
      assistant([{ type: "text", text: "Partial answer" }], {
        metadata: { stopped: true, stoppedAt: "2026-01-01T00:00:00.000Z" },
      }),
    ];
    render(<AgentChatMessages />);
    expect(screen.getByText("Partial answer")).toBeInTheDocument();
    expect(screen.getByTestId("agent-generation-stopped")).toHaveTextContent(
      /generation stopped/i,
    );
  });

  it("keeps primary deliverable and interactive result cards visible outside collapsed traces without duplicating on expand", async () => {
    chat.messages = [
      assistant([
        {
          type: "tool-review_resume",
          toolCallId: "rv-1",
          state: "output-available",
          input: {},
          output: {
            status: "ok",
            title: "My Resume",
            scores: { overall: 82, impact: 80, clarity: 85, ats: 78 },
            body: "## Review Heading\n\nStrong bullet metrics.",
            saved: true,
          },
        },
        {
          type: "tool-suggest_role",
          toolCallId: "sr-1",
          state: "output-available",
          input: {},
          output: {
            role: "reflect",
            question: "Reflect on the interview?",
          },
        },
      ]),
    ];
    render(<AgentChatMessages />);
    const trace = screen.getByTestId("agent-tool-trace");
    expect(trace).toHaveAttribute("data-state", "completed");
    expect(screen.getAllByText("Strong bullet metrics.")).toHaveLength(1);
    expect(screen.getAllByText(/better fit/i)).toHaveLength(1);
    expect(screen.queryByRole("button", { name: /take this to/i })).not.toBeInTheDocument();
    await expandTrace();
    expect(screen.getAllByText("Strong bullet metrics.")).toHaveLength(1);
    expect(screen.getAllByText(/better fit/i)).toHaveLength(1);
  });

  it("keeps the failed add_job retry card visible without expanding the trace", async () => {
    chat.messages = [
      assistant([
        toolPart("output-error", {
          approval: { id: "ap1", approved: true },
          errorText: "provider unreachable",
        }),
      ]),
    ];
    render(<AgentChatMessages />);
    expect(screen.getByText(/not added/i)).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: /retry/i })).toHaveLength(1);
    await expandTrace();
    expect(screen.getAllByRole("button", { name: /retry/i })).toHaveLength(1);
  });

  it("renders interrupted running tools as stopped terminal state instead of running on reopened messages", async () => {
    chat.messages = [
      assistant([
        {
          type: "tool-review_resume",
          toolCallId: "rv-stop",
          state: "input-available",
          input: {},
        },
      ], { metadata: { stopped: true, stoppedAt: "2026-01-01T00:00:00.000Z" } }),
    ];
    render(<AgentChatMessages />);
    const trace = screen.getByTestId("agent-tool-trace");
    expect(trace).toHaveAttribute("data-state", "stopped");
    expect(trace).toHaveTextContent("Stopped");
    expect(trace).not.toHaveTextContent("Running");
    expect(screen.queryByText(/reviewing your resume/i)).not.toBeInTheDocument();
    await expandTrace();
    expect(screen.getByTestId("agent-tool-trace-items")).toHaveTextContent("Stopped");
    expect(screen.queryByText(/reviewing your resume/i)).not.toBeInTheDocument();
  });
});
