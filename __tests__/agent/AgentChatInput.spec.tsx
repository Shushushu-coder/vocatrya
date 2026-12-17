import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { APP_CONSTANTS } from "@/lib/constants";
import { AGENT_PASTE_PART_TYPE } from "@/models/agent.model";
import { listAgentContextOptions } from "@/actions/agentChat.actions";
import {
  resetToolbarSkillsPreference,
  setToolbarSkillEnabled,
} from "@/lib/agent/skills/preferences";
import { RESUME_EVIDENCE_SKILL_ID } from "@/lib/agent/skills/resumeEvidence/contract";

const chat = {
  sendMessage: vi.fn(),
  stop: vi.fn(),
  status: "ready" as string,
  isOpen: true,
  approvalPending: false,
  queued: undefined as any,
  clearQueued: vi.fn(),
  error: undefined as Error | undefined,
  actionError: null as { code: string } | null,
  clearError: vi.fn(),
  preflight: { checked: true, ok: true } as any,
  composerNonce: 0,
  composerSeed: "",
  registerComposerApi: vi.fn(),
  // The chip is provider state now (a model-switch remount must not lose it),
  // so the mock mirrors setPasteChip back into pasteChip; specs rerender to
  // observe it, the same way the real provider re-renders consumers.
  pasteChip: undefined as any,
  setPasteChip: vi.fn((v: any) => {
    chat.pasteChip = v;
  }),
  // Same provider-state treatment for unsent file cards (AWU-FILES).
  fileChips: [] as any[],
  addFiles: vi.fn(),
  removeFileChip: vi.fn(),
  clearFileChips: vi.fn(() => {
    chat.fileChips = [];
  }),
  // And for unsent image cards (Step-4 1B, native sessions only).
  imageChips: [] as any[],
  addImages: vi.fn(),
  removeImageChip: vi.fn(),
  clearImageChips: vi.fn(() => {
    chat.imageChips = [];
  }),
  context: { version: 1, items: [] as any[] },
  addContextItem: vi.fn(),
  removeContextItem: vi.fn(),
  contextPickerNonce: 0,
  conversationId: null as string | null,
  identity: {
    checked: true,
    ok: true,
    kind: "legacy",
    locked: false,
    model: "m1",
    displayName: null,
    persistedLegacy: false,
  } as any,
  setDraftModel: vi.fn(),
  startNewConversation: vi.fn(),
  restartNativeSession: vi.fn(),
  modelPickerNonce: 0,
  contextUsage: null as any,
  panelWidth: 640,
  messages: [] as any[],
  regenerate: vi.fn(),
  requestModelPicker: vi.fn(),
  openSkill: vi.fn(),
};
vi.mock("@/components/agent/AgentChatProvider", () => ({
  useAgentChat: () => chat,
}));
vi.mock("@/actions/agentChat.actions", () => ({
  listAgentContextOptions: vi.fn(async () => ({
    success: true,
    data: { jobs: [], resumes: [] },
  })),
  listEligibleChatModels: vi.fn(async () => ({ success: true, data: [] })),
}));

import { AgentChatInput } from "@/components/agent/AgentChatInput";
import { AgentChatContextBar } from "@/components/agent/AgentChatContextBar";

// A function, not a const: React bails out of rerendering a referentially
// identical element, and the mocked provider mutates `chat` outside React
// state, so every rerender needs a fresh element to re-read it.
const harness = () => (
  <>
    <AgentChatContextBar />
    <AgentChatInput />
  </>
);
const renderComposer = () => render(harness());

const paste = async (text: string) => {
  const box = screen.getByRole("textbox");
  box.focus();
  await userEvent.paste(text);
};

const short = "a short pasted note";
const long = "x".repeat(APP_CONSTANTS.AGENT_CHAT_PASTE_THRESHOLD + 100);
// A real Indeed posting measured 1368 chars and fell under the old 1500-char
// threshold, so it arrived as plain text with no chip and add_job lost the
// description. The threshold has to clear a posting this size.
const posting = "z".repeat(1368);
const huge = "y".repeat(APP_CONSTANTS.AGENT_CHAT_PASTE_MAX_CHARS + 1000);

describe("AgentChatInput", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    chat.status = "ready";
    chat.approvalPending = false;
    chat.queued = undefined;
    chat.error = undefined;
    chat.actionError = null;
    chat.preflight = { checked: true, ok: true };
    chat.composerNonce = 0;
    chat.pasteChip = undefined;
    chat.fileChips = [];
    chat.imageChips = [];
    chat.context = { version: 1, items: [] };
    chat.conversationId = null;
    chat.identity = {
      checked: true,
      ok: true,
      kind: "legacy",
      locked: false,
      model: "m1",
      displayName: null,
      persistedLegacy: false,
    };
    chat.contextUsage = null;
    chat.messages = [];
    chat.contextPickerNonce = 0;
    chat.modelPickerNonce = 0;
  });

  it("registers a composer focus api that reaches the textarea", () => {
    renderComposer();
    const api = chat.registerComposerApi.mock.calls.at(-1)?.[0] as {
      focus(): void;
    };
    const box = screen.getByRole("textbox");
    expect(box).not.toHaveFocus();
    api.focus();
    expect(box).toHaveFocus();
  });

  it("leaves a short paste inline in the textarea", async () => {
    renderComposer();
    await paste(short);
    // Not toHaveValue: jest-dom does not reliably accept asymmetric matchers.
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toContain(
      short,
    );
    expect(screen.queryByText(/pasted posting/i)).not.toBeInTheDocument();
  });

  it("turns an over-threshold paste into a removable card in the row", async () => {
    const { rerender } = renderComposer();
    await paste(long);
    rerender(harness());
    expect(screen.getByTestId("agent-paste-chip")).toBeInTheDocument();
    expect(screen.getByRole("textbox")).toHaveValue("");
    await userEvent.click(
      screen.getByRole("button", { name: /remove pasted/i }),
    );
    rerender(harness());
    expect(screen.queryByTestId("agent-paste-chip")).not.toBeInTheDocument();
  });

  it("chips a short job posting, not just a long one", async () => {
    const { rerender } = renderComposer();
    await paste(posting);
    rerender(harness());
    expect(screen.getByTestId("agent-paste-chip")).toBeInTheDocument();
    expect(screen.getByRole("textbox")).toHaveValue("");
  });

  // Browsers gate crypto.randomUUID behind a secure context, so it is absent
  // over plain http on a LAN host. Node's global crypto is not gated, which is
  // why every other test here passes while the browser drops the paste.
  it("chips an over-threshold paste where crypto.randomUUID is unavailable", async () => {
    const original = crypto.randomUUID;
    Object.defineProperty(crypto, "randomUUID", {
      configurable: true,
      value: undefined,
    });
    try {
      const { rerender } = renderComposer();
      await paste(long);
      rerender(harness());
      expect(screen.getByTestId("agent-paste-chip")).toBeInTheDocument();
    } finally {
      Object.defineProperty(crypto, "randomUUID", {
        configurable: true,
        value: original,
      });
    }
  });

  it("truncates and labels a paste above the ceiling", async () => {
    const { rerender } = renderComposer();
    await paste(huge);
    rerender(harness());
    expect(screen.getByText(/truncated/i)).toBeInTheDocument();
    await userEvent.type(screen.getByRole("textbox"), "add this");
    await userEvent.click(screen.getByRole("button", { name: /send/i }));
    const parts = chat.sendMessage.mock.calls[0][0].parts;
    const pastePart = parts.find((p: any) => p.type === AGENT_PASTE_PART_TYPE);
    expect(pastePart.data.text.length).toBe(
      APP_CONSTANTS.AGENT_CHAT_PASTE_MAX_CHARS,
    );
    expect(pastePart.data.truncated).toBe(true);
  });

  it("sends the chip as a data part alongside the text", async () => {
    const { rerender } = renderComposer();
    await paste(long);
    rerender(harness());
    await userEvent.type(screen.getByRole("textbox"), "add this job");
    await userEvent.click(screen.getByRole("button", { name: /send/i }));
    const parts = chat.sendMessage.mock.calls[0][0].parts;
    expect(
      parts.some((p: any) => p.type === "text" && p.text === "add this job"),
    ).toBe(true);
    expect(parts.some((p: any) => p.type === AGENT_PASTE_PART_TYPE)).toBe(true);
  });

  // Whether a send waits — for an approval, or for a reply already streaming —
  // is the provider's call, because it is the only place that sees all five
  // senders. A composer that second-guesses it disagrees with the resume
  // page's Review button. Holding is covered in AgentChatProvider.spec.
  it("delegates every send to the provider, approval pending or not", async () => {
    chat.approvalPending = true;
    renderComposer();
    await userEvent.type(screen.getByRole("textbox"), "the company is wrong");
    await userEvent.click(screen.getByRole("button", { name: /send/i }));
    expect(chat.sendMessage).toHaveBeenCalledTimes(1);
    expect(chat.sendMessage.mock.calls[0][0].parts[0].text).toBe(
      "the company is wrong",
    );
  });

  it("shows a held message and says what it is waiting for", () => {
    chat.queued = { parts: [{ type: "text", text: "the company is wrong" }] };
    const { rerender } = renderComposer();
    expect(screen.getByText(/current reply finishes/i)).toBeInTheDocument();
    expect(screen.getByText(/the company is wrong/)).toBeInTheDocument();
    chat.approvalPending = true;
    rerender(harness());
    expect(screen.getByText(/waiting on your approval/i)).toBeInTheDocument();
  });

  it("labels a held paste-only message with its chip", () => {
    chat.queued = {
      parts: [
        {
          type: AGENT_PASTE_PART_TYPE,
          id: "p1",
          data: { id: "p1", text: "x", chars: 1234, truncated: false },
        },
      ],
    };
    renderComposer();
    expect(screen.getByText(/pasted posting · 1,234 chars/i)).toBeInTheDocument();
  });

  it("hands the discard back to the provider", async () => {
    chat.queued = { parts: [{ type: "text", text: "never mind" }] };
    renderComposer();
    await userEvent.click(
      screen.getByRole("button", { name: /remove from queue/i }),
    );
    expect(chat.clearQueued).toHaveBeenCalled();
  });

  it("empties the composer when the conversation is cleared", async () => {
    const { rerender } = renderComposer();
    await paste(long);
    rerender(harness());
    await userEvent.type(screen.getByRole("textbox"), "never mind");
    chat.composerNonce = 1;
    chat.pasteChip = undefined;
    rerender(harness());
    expect(screen.getByRole("textbox")).toHaveValue("");
    expect(screen.queryByTestId("agent-paste-chip")).not.toBeInTheDocument();
  });

  it("swaps send for stop while streaming", async () => {
    chat.status = "streaming";
    renderComposer();
    await userEvent.click(screen.getByRole("button", { name: /stop/i }));
    expect(chat.stop).toHaveBeenCalled();
  });

  it("shows a dismissible error banner above the composer", async () => {
    chat.error = new Error("Cannot reach ollama.");
    renderComposer();
    expect(screen.getByText(/cannot reach ollama/i)).toBeInTheDocument();
    await userEvent.click(
      screen.getByRole("button", { name: /dismiss error/i }),
    );
    expect(chat.clearError).toHaveBeenCalled();
  });

  it.each(["CONVERSATION_REFRESH_FAILED", "CONVERSATION_CANCEL_FAILED"])("prioritizes %s over an old AI error without offering Retry AI", (code) => {
    chat.error = Object.assign(new Error("Old AI failure"), { code: "AI_EXECUTION_FAILED" });
    chat.actionError = { code };
    renderComposer();
    expect(screen.getByText(/please reopen the conversation/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /retry/i })).not.toBeInTheDocument();
    expect(screen.queryByText("Old AI failure")).not.toBeInTheDocument();
  });

  it("disables sending entirely when the preflight failed", () => {
    chat.preflight = {
      checked: true,
      ok: false,
      error: "Ollama is not reachable.",
    };
    renderComposer();
    expect(screen.getByRole("button", { name: /send/i })).toBeDisabled();
  });

  it("shows the banner while a failed preflight is not dismissed", () => {
    chat.preflight = { checked: true, ok: false, code: "STREAMING_NOT_VERIFIED" };
    renderComposer();
    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /dismiss error/i })).toBeInTheDocument();
    expect(screen.getByText(/runtime version has changed/i)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /AI settings/i })).toHaveAttribute("href", "/dashboard/settings?section=ai-services");
  });

  it("guides an unconfigured user to AI settings instead of suggesting another model", () => {
    chat.preflight = { checked: true, ok: false, code: "AI_NOT_CONFIGURED" };
    renderComposer();
    expect(screen.getByText(/AI is not configured/i)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /AI settings/i })).toHaveAttribute("href", "/dashboard/settings?section=ai-services");
    expect(screen.queryByText(/another model/i)).not.toBeInTheDocument();
  });

  it("hides a dismissed preflight banner without lifting the send restriction", () => {
    chat.preflight = { checked: true, ok: false, dismissed: true, code: "STREAMING_NOT_VERIFIED" };
    renderComposer();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /send/i })).toBeDisabled();
  });

  it("keeps the model picker, skills menu, and add menu in the toolbar", () => {
    resetToolbarSkillsPreference();
    renderComposer();
    expect(screen.getByTestId("agent-identity")).toBeInTheDocument();
    expect(screen.getByTestId("agent-add-context")).toBeInTheDocument();
    expect(screen.getByTestId("agent-skills-menu")).toBeInTheDocument();
  });

  it("shows enabled skills in the toolbar menu and hides the menu when disabled", async () => {
    resetToolbarSkillsPreference();
    chat.openSkill.mockClear();
    const user = userEvent.setup();
    const { rerender } = renderComposer();
    await user.click(screen.getByTestId("agent-skills-menu"));
    const item = await screen.findByTestId("resume-evidence-entry");
    await user.click(item);
    expect(chat.openSkill).toHaveBeenCalledWith(RESUME_EVIDENCE_SKILL_ID);

    act(() => {
      setToolbarSkillEnabled(RESUME_EVIDENCE_SKILL_ID, false);
    });
    rerender(harness());
    await user.click(screen.getByTestId("agent-skills-menu"));
    expect(screen.queryByTestId("resume-evidence-entry")).not.toBeInTheDocument();
    expect(screen.getByTestId("agent-skill-careerAdvisor")).toBeInTheDocument();

    act(() => {
      for (const id of ["career-advisor", "interview-coach", "deck-builder"]) {
        setToolbarSkillEnabled(id, false);
      }
    });
    rerender(harness());
    expect(screen.queryByTestId("agent-skills-menu")).not.toBeInTheDocument();
    act(() => {
      resetToolbarSkillsPreference();
    });
  });

  it("separates job and resume tabs with dedicated empty states and search in the context menu", async () => {
    vi.mocked(listAgentContextOptions).mockResolvedValueOnce({
      success: true,
      data: {
        jobs: [
          { kind: "job", id: "j1", label: "AI Engineer", secondary: "Anker" },
          { kind: "job", id: "j2", label: "Product Manager", secondary: "Wondershare" },
        ],
        resumes: [],
      },
    });
    const user = userEvent.setup();
    renderComposer();
    await user.click(screen.getByTestId("agent-add-context"));
    expect(await screen.findByText("AI Engineer")).toBeInTheDocument();
    expect(screen.getByText("Product Manager")).toBeInTheDocument();

    await user.type(screen.getByTestId("agent-context-search"), "Anker");
    expect(screen.getByText("AI Engineer")).toBeInTheDocument();
    expect(screen.queryByText("Product Manager")).not.toBeInTheDocument();

    await user.clear(screen.getByTestId("agent-context-search"));
    await user.click(screen.getByTestId("agent-context-tab-resumes"));
    expect(screen.getByTestId("agent-context-empty")).toHaveTextContent(
      "No resumes to add yet.",
    );
  });

  // Both menus live inside the composer subtree now, so they remount with
  // it — while their nonces are provider state that survives. A remount
  // must not reopen them; only a bump while mounted does.
  it("does not reopen the toolbar menus on a composer remount", async () => {
    chat.contextPickerNonce = 1;
    chat.modelPickerNonce = 1;
    const { rerender } = renderComposer();
    expect(screen.queryByText("Jobs")).not.toBeInTheDocument();
    expect(
      screen.queryByText(/model for the next conversation/i),
    ).not.toBeInTheDocument();
    chat.contextPickerNonce = 2;
    rerender(harness());
    expect(await screen.findByText("Jobs")).toBeInTheDocument();
  });

  it("shows the context estimate only when the server reports one", () => {
    renderComposer();
    expect(
      screen.queryByRole("button", { name: /context usage/i }),
    ).not.toBeInTheDocument();
    chat.contextUsage = {
      conversationId: "conv-1",
      requestId: "r1",
      profile: "fresh",
      estimatedInputTokens: 3200,
      recentTurnCount: 2,
      droppedTurnCount: 0,
      tokens: {
        system: 1200,
        currentUser: 400,
        history: 800,
        explicitContext: 300,
        toolResult: 300,
        summary: 0,
        dynamic: 2000,
      },
      budgets: {
        assembledInputTokens: 16000,
        dynamicTokens: 6000,
        explicitContextTokens: 2000,
        historyTokens: 3000,
        historicalToolTokens: 2000,
        currentUserTokens: 6000,
        summaryTokens: 1000,
      },
    };
    renderComposer();
    expect(
      screen.getAllByRole("button", { name: /context usage/i }).length,
    ).toBeGreaterThan(0);
  });

  it("stops generation when Escape is pressed", async () => {
    chat.status = "streaming";
    renderComposer();
    await userEvent.keyboard("{Escape}");
    expect(chat.stop).toHaveBeenCalledTimes(1);
  });

  it("ignores Escape during IME composition", () => {
    chat.status = "streaming";
    renderComposer();
    const event = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(event, "isComposing", { value: true });
    window.dispatchEvent(event);
    expect(chat.stop).not.toHaveBeenCalled();
  });

  it("ignores Escape when an alertdialog is open", async () => {
    chat.status = "streaming";
    render(
      <>
        <div role="alertdialog">Confirm delete</div>
        {harness()}
      </>,
    );
    await userEvent.keyboard("{Escape}");
    expect(chat.stop).not.toHaveBeenCalled();
  });

  it("filters the slash skill menu by enabled skills, launches draftOnly skills, mounts inline capsules, and strips commands on send", async () => {
    act(() => {
      resetToolbarSkillsPreference();
    });
    chat.openSkill.mockClear();
    const { rerender } = renderComposer();
    const box = screen.getByRole("textbox");
    await userEvent.type(box, "/");
    expect(screen.getByTestId("agent-slash-skill-menu")).toBeInTheDocument();
    expect(screen.getByTestId("agent-slash-skill-career-advisor")).toBeInTheDocument();
    expect(screen.getByTestId("agent-slash-skill-interview-coach")).toBeInTheDocument();
    // DECK-STUDIO-S3: /deck is visible in the composer slash menu by default.
    expect(screen.getByTestId("agent-slash-skill-deck-builder")).toBeInTheDocument();
    expect(screen.getByTestId(`agent-slash-skill-${RESUME_EVIDENCE_SKILL_ID}`)).toBeInTheDocument();
    expect(screen.queryByTestId("agent-slash-skill-action-pilot")).not.toBeInTheDocument();

    act(() => {
      setToolbarSkillEnabled("interview-coach", false);
    });
    rerender(harness());
    expect(screen.queryByTestId("agent-slash-skill-interview-coach")).not.toBeInTheDocument();
    expect(screen.getByTestId("agent-slash-skill-deck-builder")).toBeInTheDocument();

    await userEvent.click(screen.getByTestId(`agent-slash-skill-${RESUME_EVIDENCE_SKILL_ID}`));
    expect(chat.openSkill).toHaveBeenCalledWith(RESUME_EVIDENCE_SKILL_ID);
    expect((box as HTMLTextAreaElement).value).toBe("");

    await userEvent.type(box, "/");
    await userEvent.click(screen.getByTestId("agent-slash-skill-deck-builder"));
    expect((box as HTMLTextAreaElement).value).toBe("/deck ");
    expect(screen.getByTestId("agent-active-skill-capsule")).toBeInTheDocument();

    await userEvent.type(box, "帮我做项目汇报");
    await userEvent.click(screen.getByRole("button", { name: /send/i }));
    const outgoing = chat.sendMessage.mock.calls[0][0];
    expect(outgoing.parts).toEqual([{ type: "text", text: "帮我做项目汇报" }]);
    expect(outgoing.metadata).toEqual({
      vocatryaActiveSkill: { skillId: "deck-builder" },
    });
    act(() => {
      resetToolbarSkillsPreference();
    });
  });

  it("launches a draftOnly slash command without discarding trailing draft text", async () => {
    chat.openSkill.mockClear();
    renderComposer();
    const box = screen.getByRole("textbox");
    await userEvent.type(box, "/evidence 帮我深挖这段实习经历");
    await userEvent.click(screen.getByRole("button", { name: /send/i }));

    expect(chat.openSkill).toHaveBeenCalledWith(RESUME_EVIDENCE_SKILL_ID);
    expect(chat.sendMessage).not.toHaveBeenCalled();
    await waitFor(() =>
      expect((box as HTMLTextAreaElement).value).toBe("帮我深挖这段实习经历"),
    );
  });

  it("closes the active skill capsule without rewriting the current draft or history", async () => {
    chat.messages = [{
      id: "u1",
      role: "user",
      parts: [{ type: "text", text: "继续" }],
      metadata: { vocatryaActiveSkill: { skillId: "interview-coach" } },
    }];
    const { rerender } = renderComposer();
    expect(screen.getByTestId("agent-active-skill-capsule")).toBeInTheDocument();
    await userEvent.click(screen.getByTestId("agent-active-skill-close"));
    rerender(harness());
    expect(screen.queryByTestId("agent-active-skill-capsule")).not.toBeInTheDocument();

    await userEvent.type(screen.getByRole("textbox"), "普通回复");
    await userEvent.click(screen.getByRole("button", { name: /send/i }));
    expect(chat.sendMessage.mock.calls[0][0].metadata).toEqual({
      vocatryaActiveSkill: { skillId: null },
    });
    expect(chat.messages[0].parts[0].text).toBe("继续");
  });

  it("renders a restart native context action in the error banner for NATIVE_CONTEXT_LOST in unified sessions", async () => {
    chat.conversationId = "conv-unified-1";
    chat.actionError = { code: "NATIVE_CONTEXT_LOST" };
    renderComposer();

    const restartBtn = screen.getByRole("button", { name: /restart native context/i });
    await userEvent.click(restartBtn);
    expect(chat.clearError).toHaveBeenCalledTimes(1);
    expect(chat.restartNativeSession).toHaveBeenCalledTimes(1);
    chat.conversationId = null;
  });
});
