import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Conversation, ConversationContent, ConversationScrollButton } from "@/components/ai-elements/conversation";

// jsdom has no scroll geometry, so the stick-to-bottom context is driven
// directly: the wiring under test is that the button appears exactly when the
// user has scrolled away and re-engages the lock on click.
const context = {
  isAtBottom: true,
  scrollToBottom: vi.fn(),
  stopScroll: vi.fn(),
  escapedFromLock: false,
};

vi.mock("use-stick-to-bottom", () => {
  const React = require("react");
  const StickToBottom = function StickToBottom({ children, className }: { children: React.ReactNode; className?: string }) {
    return <div data-testid="stick-to-bottom" className={className}>{children}</div>;
  };
  StickToBottom.Content = function StickToBottomContent({ children, className }: { children: React.ReactNode; className?: string }) {
    return <div className={className}>{children}</div>;
  };
  return {
    StickToBottom,
    useStickToBottomContext: () => context,
  };
});

describe("conversation smart scrolling", () => {
  beforeEach(() => {
    context.isAtBottom = true;
    context.scrollToBottom.mockClear();
  });

  it("hides the back-to-bottom button while pinned to the bottom", () => {
    render(
      <Conversation>
        <ConversationContent>messages</ConversationContent>
        <ConversationScrollButton aria-label="Back to bottom" />
      </Conversation>,
    );
    expect(screen.queryByRole("button", { name: "Back to bottom" })).not.toBeInTheDocument();
  });

  it("shows the button once the user scrolls away and re-engages on click", async () => {
    context.isAtBottom = false;
    render(
      <Conversation>
        <ConversationContent>messages</ConversationContent>
        <ConversationScrollButton aria-label="Back to bottom" />
      </Conversation>,
    );
    const button = screen.getByRole("button", { name: "Back to bottom" });
    await userEvent.click(button);
    expect(context.scrollToBottom).toHaveBeenCalledTimes(1);
  });
});
