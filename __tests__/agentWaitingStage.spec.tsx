import { act, render, screen } from "@testing-library/react";
import type { UIMessage } from "ai";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { AgentRole } from "@/lib/agent/agentRoles";
import type { AgentUnifiedStatusData } from "@/lib/agent/unifiedChatTypes";
import {
  AGENT_FILE_PART_TYPE,
  AGENT_IMAGE_PART_TYPE,
  AGENT_MEDIA_PART_TYPE,
  AGENT_NATIVE_TOOL_PART_TYPE,
  AGENT_PASTE_PART_TYPE,
} from "@/models/agent.model";
import { detectPreToolInputCue } from "@/lib/agent/waitingStage";
import { AgentStatusRow } from "@/components/agent/AgentStatusRow";

const mockChat = {
  messages: [] as UIMessage[],
  toolStreams: {} as Record<string, string>,
  status: "ready" as "ready" | "submitted" | "streaming" | "error",
  regenerate: vi.fn(),
  reanswer: vi.fn(),
  retryStep: vi.fn(),
  nativeSession: false,
  addToolApprovalResponse: vi.fn(),
  approvalPending: false,
  conversationId: "conv-wait" as string | null,
  conversationTitle: null as string | null,
  contextUsage: null,
  activeRole: "pilot" as AgentRole,
  unifiedStatus: null as AgentUnifiedStatusData | null,
  failedStep: null,
  isOpen: true,
  close: vi.fn(),
  startNewConversation: vi.fn(),
  restartNativeSession: vi.fn(),
  nativeStatus: "waiting" as const,
  brandCompletion: 0,
  error: undefined,
  actionError: null,
  panelWidth: 520,
  startResize: vi.fn(),
  isPanelExpanded: false,
  togglePanelExpand: vi.fn(),
};

vi.mock("@/components/agent/AgentChatProvider", () => ({
  useAgentChat: () => mockChat,
}));

vi.mock("@/components/ai-elements/conversation", () => ({
  Conversation: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
  ConversationContent: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
  ConversationScrollButton: () => null,
}));

import { AgentChatMessages } from "@/components/agent/AgentChatMessages";

function userMsg(parts: unknown[]): UIMessage {
  return { id: "u1", role: "user", parts } as UIMessage;
}

function assistantMsg(parts: unknown[]): UIMessage {
  return { id: "a1", role: "assistant", parts } as UIMessage;
}

describe("PROG-WAIT: detectPreToolInputCue", () => {
  it("classifies deterministic media, file, mixed attachments, link, and plain text", () => {
    expect(
      detectPreToolInputCue([
        userMsg([
          {
            type: AGENT_IMAGE_PART_TYPE,
            data: { id: "i1", name: "jd.png", mediaType: "image/png", size: 10 },
          },
        ]),
      ]),
    ).toBe("image");

    expect(
      detectPreToolInputCue([
        userMsg([
          {
            type: AGENT_MEDIA_PART_TYPE,
            data: {
              id: "m1",
              name: "call.mp3",
              kind: "audio",
              mediaType: "audio/mpeg",
              size: 100,
            },
          },
        ]),
      ]),
    ).toBe("audio");

    expect(
      detectPreToolInputCue([
        userMsg([
          {
            type: AGENT_MEDIA_PART_TYPE,
            data: {
              id: "m2",
              name: "demo.mp4",
              kind: "video",
              mediaType: "video/mp4",
              size: 200,
            },
          },
        ]),
      ]),
    ).toBe("video");

    expect(
      detectPreToolInputCue([
        userMsg([
          {
            type: AGENT_IMAGE_PART_TYPE,
            data: { id: "i1", name: "a.png", mediaType: "image/png", size: 10 },
          },
          {
            type: AGENT_MEDIA_PART_TYPE,
            data: {
              id: "m1",
              name: "b.mp3",
              kind: "audio",
              mediaType: "audio/mpeg",
              size: 10,
            },
          },
        ]),
      ]),
    ).toBe("attachments");

    expect(
      detectPreToolInputCue([
        userMsg([
          {
            type: AGENT_FILE_PART_TYPE,
            data: {
              id: "f1",
              name: "resume.pdf",
              mediaType: "application/pdf",
              size: 500,
              chars: 100,
              truncated: false,
              text: "Resume content",
            },
          },
        ]),
      ]),
    ).toBe("file");

    expect(
      detectPreToolInputCue([
        userMsg([{ type: "text", text: "Check https://example.com/jobs/123" }]),
      ]),
    ).toBe("link");

    expect(
      detectPreToolInputCue([
        userMsg([
          {
            type: AGENT_PASTE_PART_TYPE,
            data: {
              id: "p1",
              text: "Apply at https://jobs.example.com/role",
              chars: 38,
              truncated: false,
            },
          },
        ]),
      ]),
    ).toBe("link");

    expect(
      detectPreToolInputCue([
        userMsg([{ type: "text", text: "帮我整理今天的待办事项" }]),
      ]),
    ).toBeNull();
  });

  it("returns null once a tool call, native tool, or assistant text has landed", () => {
    const imageUser = userMsg([
      {
        type: AGENT_IMAGE_PART_TYPE,
        data: { id: "i1", name: "jd.png", mediaType: "image/png", size: 10 },
      },
    ]);

    expect(detectPreToolInputCue([imageUser, assistantMsg([])])).toBe("image");

    expect(
      detectPreToolInputCue([
        imageUser,
        assistantMsg([
          {
            type: "tool-add_job",
            toolCallId: "tc1",
            state: "output-available",
            input: {},
            output: { created: true, resolutions: [] },
          },
        ]),
      ]),
    ).toBeNull();

    expect(
      detectPreToolInputCue([
        imageUser,
        assistantMsg([
          {
            type: AGENT_NATIVE_TOOL_PART_TYPE,
            data: {
              version: 1,
              kind: "tool",
              itemId: "item-1",
              tool: "add_job",
              status: "completed",
            },
          },
        ]),
      ]),
    ).toBeNull();

    expect(
      detectPreToolInputCue([
        imageUser,
        assistantMsg([{ type: "text", text: "已识别。" }]),
      ]),
    ).toBeNull();
  });
});

describe("PROG-WAIT: AgentStatusRow & AgentChatMessages waiting UX", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockChat.messages = [];
    mockChat.status = "ready";
    mockChat.unifiedStatus = null;
    mockChat.approvalPending = false;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("never shows the fixed 15s slow-response warning even after 60s", () => {
    vi.useFakeTimers();
    render(<AgentStatusRow label="Pilot is reading the image…" />);
    expect(screen.getByText("Pilot is reading the image…")).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(60_000);
    });

    expect(screen.queryByText(/longer than usual/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/比平时更慢/)).not.toBeInTheDocument();
  });

  it("shows deterministic pre-tool stage copy for images and links, and neutral copy for plain text / routing / handoff / post-tool", () => {
    mockChat.status = "streaming";
    mockChat.unifiedStatus = { phase: "step_running", role: "pilot" };
    mockChat.messages = [
      userMsg([
        {
          type: AGENT_IMAGE_PART_TYPE,
          data: { id: "i1", name: "shot.png", mediaType: "image/png", size: 42 },
        },
        { type: "text", text: "帮我看看这张图" },
      ]),
    ];

    const { rerender } = render(<AgentChatMessages />);
    expect(
      screen.getByText("Action Pilot is reading the image…"),
    ).toBeInTheDocument();

    // After a tool completes and closing prose is awaited, drop image copy back to neutral.
    mockChat.messages = [
      mockChat.messages[0],
      assistantMsg([
        {
          type: "tool-add_job",
          toolCallId: "tc1",
          state: "output-available",
          input: { company: "Acme", jobTitle: "Engineer" },
          output: { created: true, jobId: "j1", resolutions: [] },
        },
      ]),
    ];
    rerender(<AgentChatMessages />);
    expect(
      screen.getByText("Action Pilot is working on this…"),
    ).toBeInTheDocument();

    // Handoff keeps neutral handoff copy even if user message had an image.
    mockChat.messages = [mockChat.messages[0]];
    mockChat.unifiedStatus = { phase: "step_handoff", role: "insight" };
    rerender(<AgentChatMessages />);
    expect(
      screen.getByText(
        "Career Advisor is continuing from the previous result…",
      ),
    ).toBeInTheDocument();

    // Routing keeps neutral routing copy.
    mockChat.unifiedStatus = { phase: "routing" };
    rerender(<AgentChatMessages />);
    expect(screen.getByText("Understanding request…")).toBeInTheDocument();

    // Standalone (non-unified) link turn shows link reading copy.
    mockChat.unifiedStatus = null;
    mockChat.messages = [
      userMsg([{ type: "text", text: "Summarize https://example.com/post" }]),
    ];
    rerender(<AgentChatMessages />);
    expect(screen.getByText("Reading shared link…")).toBeInTheDocument();

    // Plain text stays neutral.
    mockChat.messages = [userMsg([{ type: "text", text: "今天做什么" }])];
    rerender(<AgentChatMessages />);
    expect(screen.getByText("Thinking…")).toBeInTheDocument();
  });
});
