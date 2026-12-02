import { render, screen, waitFor } from "@testing-library/react";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}));

const listChatConversations = vi.fn();
vi.mock("@/actions/agentChat.actions", () => ({
  listChatConversations: (...args: unknown[]) => listChatConversations(...args),
}));

const chatState = {
  conversationId: "conv-2" as string | null,
  selectConversation: vi.fn(async () => true),
  archiveConversation: vi.fn(async () => true),
  removeConversation: vi.fn(async () => true),
  historyVersion: 0,
  streamingConversationIds: ["conv-1"],
};

vi.mock("@/components/agent/AgentChatProvider", () => ({
  useAgentChat: () => chatState,
}));

import { AgentChatHistory } from "@/components/agent/AgentChatHistory";
import { I18nProvider } from "@/i18n";

describe("AgentChatHistory", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    chatState.conversationId = "conv-2";
    chatState.streamingConversationIds = ["conv-1"];
  });

  it("shows a generating indicator for conversations streaming in the background", async () => {
    const now = new Date().toISOString();
    listChatConversations.mockResolvedValueOnce({
      success: true,
      data: [
        {
          id: "conv-1",
          title: "Background reply",
          titleFallback: null,
          chatMode: "UNIFIED",
          agentRole: "pilot",
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "conv-2",
          title: "Current chat",
          titleFallback: null,
          chatMode: "UNIFIED",
          agentRole: "pilot",
          createdAt: now,
          updatedAt: now,
        },
      ],
    });

    render(
      <I18nProvider initialLocale="zh-CN">
        <AgentChatHistory onClose={vi.fn()} />
      </I18nProvider>,
    );

    await waitFor(() =>
      expect(screen.getByTestId("history-generating-conv-1")).toHaveTextContent(
        "生成中",
      ),
    );
    expect(screen.queryByTestId("history-generating-conv-2")).toBeNull();
  });
});
