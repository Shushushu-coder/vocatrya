import { describe, expect, it, vi } from "vitest";
import type { UIMessage, UIMessageChunk } from "ai";
import { conversationCommitStream } from "@/lib/agent/conversationStream";
import { cancelConversationRequest } from "@/lib/agent/conversationRequest";
import type { ConversationRequest } from "@/lib/agent/conversationRequest";
import { markStoppedAssistantMessages } from "@/lib/agent/unifiedChatTypes";

vi.mock("@/lib/agent/conversationRequest", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/agent/conversationRequest")>();
  return { ...actual, cancelConversationRequest: vi.fn(async () => undefined) };
});

function requestFixture(overrides: Partial<ConversationRequest> = {}): ConversationRequest {
  return {
    userId: "user-1",
    conversationId: "conv-1",
    requestId: "req-1",
    revision: 0,
    messages: [],
    responseMessageId: "a-1",
    released: false,
    wrote: false,
    ...overrides,
  } as ConversationRequest;
}

describe("conversationCommitStream cancellation ordering", () => {
  it("aborts the turn before cancelling the upstream so the finish hook can persist", async () => {
    const events: string[] = [];
    const request = requestFixture({
      abort: () => events.push("turn-abort"),
    } as Partial<ConversationRequest>);
    const upstream = new ReadableStream<UIMessageChunk>({
      cancel() {
        events.push("upstream-cancel");
        // The SDK finish hook persists and releases during cancellation.
        request.released = true;
        return Promise.resolve();
      },
    });
    await conversationCommitStream(upstream, request).cancel("stop");
    expect(events).toEqual(["turn-abort", "upstream-cancel"]);
    expect(cancelConversationRequest).not.toHaveBeenCalled();
  });

  it("falls back to releasing the lock only after upstream cancellation finished", async () => {
    const events: string[] = [];
    (cancelConversationRequest as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      events.push("lock-release");
    });
    const request = requestFixture({ abort: () => events.push("turn-abort") } as Partial<ConversationRequest>);
    const upstream = new ReadableStream<UIMessageChunk>({
      async cancel() {
        events.push("upstream-cancel");
        await new Promise((resolve) => setTimeout(resolve, 10));
      },
    });
    await conversationCommitStream(upstream, request).cancel("stop");
    expect(events).toEqual(["turn-abort", "upstream-cancel", "lock-release"]);
  });
});

describe("markStoppedAssistantMessages", () => {
  const user = { id: "u-1", role: "user", parts: [{ type: "text", text: "hi" }] } as UIMessage;
  const assistant = {
    id: "a-1",
    role: "assistant",
    parts: [{ type: "text", text: "half" }],
  } as UIMessage;

  it("marks a fresh assistant message even without response ids", () => {
    const result = markStoppedAssistantMessages([user, assistant], [user]);
    const marked = result.find((message) => message.id === "a-1");
    expect((marked?.metadata as { stopped?: boolean }).stopped).toBe(true);
  });

  it("marks a reused assistant id when it is the turn response message", () => {
    // Approval continuations keep writing into the pre-existing assistant
    // message, so a baseline-only diff would never flag the stop.
    const result = markStoppedAssistantMessages([user, assistant], [user, assistant], {
      responseMessageIds: ["a-1"],
    });
    const marked = result.find((message) => message.id === "a-1");
    expect((marked?.metadata as { stopped?: boolean }).stopped).toBe(true);
  });

  it("does not mark a baseline assistant that the turn never touched", () => {
    const result = markStoppedAssistantMessages([user, assistant], [user, assistant], {
      responseMessageIds: ["a-different"],
    });
    const marked = result.find((message) => message.id === "a-1");
    expect((marked?.metadata as { stopped?: boolean } | undefined)?.stopped).toBeUndefined();
  });

  it("leaves the list unchanged when no assistant response exists", () => {
    const result = markStoppedAssistantMessages([user], [user]);
    expect(result.some((message) => (message.metadata as { stopped?: boolean } | undefined)?.stopped)).toBe(false);
  });
});
