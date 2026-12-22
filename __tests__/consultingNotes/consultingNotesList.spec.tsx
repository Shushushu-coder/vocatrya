import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ConsultingNotesClient } from "@/components/consulting-notes/ConsultingNotesClient";
import type { CareerConsultingNoteDTO } from "@/lib/consultingNotes/types";

const mocks = vi.hoisted(() => ({
  createConsultingNoteAction: vi.fn(),
  updateConsultingNoteAction: vi.fn(),
  setConsultingNoteArchivedAction: vi.fn(),
  setConsultingNotePinnedAction: vi.fn(),
}));

vi.mock("@/actions/consultingNotes.actions", () => ({
  createConsultingNoteAction: mocks.createConsultingNoteAction,
  updateConsultingNoteAction: mocks.updateConsultingNoteAction,
  setConsultingNoteArchivedAction: mocks.setConsultingNoteArchivedAction,
  setConsultingNotePinnedAction: mocks.setConsultingNotePinnedAction,
}));

vi.mock("@/components/agent/AgentMarkdown", () => ({
  AgentMarkdown: ({ text }: { text: string }) => <div data-testid="md-preview">{text}</div>,
}));

function note(overrides: Partial<CareerConsultingNoteDTO>): CareerConsultingNoteDTO {
  return {
    id: "note-1",
    title: "Coffee chat",
    consultedOn: "2026-12-20",
    advisorName: "张学长",
    advisorBackground: "前大厂数据负责人",
    tags: ["Coffee Chat"],
    highlights: ["看重业务 sense", "准备 STAR 故事"],
    content: "聊了转行路径。",
    pinnedAt: null,
    archivedAt: null,
    createdAt: "2026-12-20T00:00:00.000Z",
    updatedAt: "2026-12-20T00:00:00.000Z",
    ...overrides,
  };
}

const suggestions = [
  { name: "张学长", background: "前大厂数据负责人", lastUsedAt: "2026-12-20T00:00:00.000Z" },
];

beforeEach(() => {
  vi.clearAllMocks();
});

describe("ConsultingNotesClient", () => {
  it("renders structured highlights without body text when highlights exist, and falls back to body preview when empty", () => {
    render(
      <ConsultingNotesClient
        initialNotes={[
          note({}),
          note({
            id: "note-no-hl",
            title: "Raw transcript note",
            highlights: [],
            content: "只有正文没有高亮时的兜底摘要。",
          }),
        ]}
        advisorSuggestions={suggestions}
      />,
    );

    expect(screen.getByTestId("consulting-notes")).toBeInTheDocument();

    const cardWithHighlights = screen.getByTestId("consulting-note-card-note-1");
    expect(cardWithHighlights).toHaveTextContent("Coffee chat");
    expect(cardWithHighlights).toHaveTextContent("张学长 · 前大厂数据负责人");
    expect(cardWithHighlights).toHaveTextContent("01");
    expect(cardWithHighlights).toHaveTextContent("看重业务 sense");
    expect(cardWithHighlights).toHaveTextContent("02");
    expect(cardWithHighlights).toHaveTextContent("准备 STAR 故事");
    expect(cardWithHighlights).not.toHaveTextContent("聊了转行路径。");
    expect(cardWithHighlights).toHaveTextContent(/Full notes/);

    const cardWithoutHighlights = screen.getByTestId("consulting-note-card-note-no-hl");
    expect(cardWithoutHighlights).toHaveTextContent("只有正文没有高亮时的兜底摘要。");
  });

  it("filters by archive tab, tag pills, and keyword search", async () => {
    const user = userEvent.setup();
    render(
      <ConsultingNotesClient
        initialNotes={[
          note({ id: "active-1", title: "Active note", tags: ["Strategy"] }),
          note({ id: "active-2", title: "Second note", tags: ["Resume"] }),
          note({
            id: "archived-1",
            title: "Archived note",
            archivedAt: "2026-12-21T00:00:00.000Z",
          }),
        ]}
        advisorSuggestions={suggestions}
      />,
    );

    expect(screen.getByText("Active note")).toBeInTheDocument();
    expect(screen.getByText("Second note")).toBeInTheDocument();
    expect(screen.queryByText("Archived note")).not.toBeInTheDocument();

    // Filter by clicking a tag in the tag bar
    const tagBar = screen.getByTestId("consulting-notes-tag-bar");
    await user.click(within(tagBar).getByRole("button", { name: /#Strategy/ }));
    expect(screen.getByText("Active note")).toBeInTheDocument();
    expect(screen.queryByText("Second note")).not.toBeInTheDocument();

    await user.click(screen.getByTestId("consulting-notes-tab-archived"));
    expect(screen.queryByText("Active note")).not.toBeInTheDocument();
    expect(screen.getByText("Archived note")).toBeInTheDocument();

    await user.type(screen.getByPlaceholderText(/Search notes/), "zzz-no-match");
    expect(screen.queryByText("Archived note")).not.toBeInTheDocument();
    expect(screen.getByText("No matching notes")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(screen.getByText("Archived note")).toBeInTheDocument();
  });

  it("creates a note through the sheet and supports highlight keyboard shortcuts", async () => {
    const user = userEvent.setup();
    const created = note({ id: "note-new", title: "New note" });
    mocks.createConsultingNoteAction.mockResolvedValue({ success: true, data: created });
    render(<ConsultingNotesClient initialNotes={[]} advisorSuggestions={suggestions} />);

    await user.click(screen.getByRole("button", { name: /New note/ }));
    const dialog = await screen.findByTestId("consulting-note-dialog");
    expect(dialog).toBeInTheDocument();

    await user.type(screen.getByLabelText("Title"), "New note");
    await user.click(screen.getByRole("button", { name: "Add highlight" }));
    const hl1 = screen.getByLabelText("Highlight 1");
    await user.type(hl1, "Key takeaway{Enter}");

    // Enter creates and focuses Highlight 2; Backspace on empty removes it
    const hl2 = screen.getByLabelText("Highlight 2");
    expect(hl2).toHaveFocus();
    await user.keyboard("{Backspace}");
    expect(screen.queryByLabelText("Highlight 2")).not.toBeInTheDocument();

    await user.click(screen.getByTestId("consulting-note-save"));

    await waitFor(() =>
      expect(mocks.createConsultingNoteAction).toHaveBeenCalledWith({
        title: "New note",
        consultedOn: null,
        advisorName: "",
        advisorBackground: "",
        tags: [],
        highlights: ["Key takeaway"],
        content: "",
      }),
    );
    expect(
      await screen.findByTestId("consulting-note-card-note-new"),
    ).toBeInTheDocument();
  });

  it("opens read-only viewer on card click, syncs pin state, and edits via Edit button", async () => {
    const user = userEvent.setup();
    const pinnedNote = note({
      advisorName: "",
      advisorBackground: "",
      pinnedAt: "2026-12-22T00:00:00.000Z",
    });
    const updated = note({ title: "Updated title", pinnedAt: "2026-12-22T00:00:00.000Z" });
    mocks.setConsultingNotePinnedAction.mockResolvedValue({
      success: true,
      data: pinnedNote,
    });
    mocks.updateConsultingNoteAction.mockResolvedValue({ success: true, data: updated });
    render(
      <ConsultingNotesClient
        initialNotes={[note({ advisorName: "", advisorBackground: "" })]}
        advisorSuggestions={suggestions}
      />,
    );

    // Card click opens read-only viewer with rendered markdown body
    await user.click(screen.getByTestId("consulting-note-card-note-1"));
    const viewer = await screen.findByTestId("consulting-note-viewer");
    expect(viewer).toBeInTheDocument();
    expect(within(viewer).getByTestId("md-preview")).toHaveTextContent("聊了转行路径。");

    // Pinning inside viewer updates the viewer button to Unpin immediately
    await user.click(within(viewer).getByRole("button", { name: "Pin" }));
    await waitFor(() =>
      expect(within(viewer).getByRole("button", { name: "Unpin" })).toBeInTheDocument(),
    );

    // Clicking Edit transitions to edit mode
    await user.click(screen.getByTestId("consulting-note-edit-trigger"));
    const dialog = await screen.findByTestId("consulting-note-dialog");
    expect(dialog).toBeInTheDocument();

    const advisorInput = screen.getByLabelText("Person / alias");
    await user.type(advisorInput, "张学长");
    await user.tab();
    expect(screen.getByLabelText("Background")).toHaveValue("前大厂数据负责人");

    await user.clear(screen.getByLabelText("Title"));
    await user.type(screen.getByLabelText("Title"), "Updated title");
    await user.click(screen.getByTestId("consulting-note-save"));

    await waitFor(() =>
      expect(mocks.updateConsultingNoteAction).toHaveBeenCalledWith(
        "note-1",
        expect.objectContaining({
          title: "Updated title",
          advisorName: "张学长",
          advisorBackground: "前大厂数据负责人",
        }),
      ),
    );
  });

  it("pins and archives notes from the card quick actions", async () => {
    const user = userEvent.setup();
    mocks.setConsultingNotePinnedAction.mockResolvedValue({
      success: true,
      data: note({ pinnedAt: "2026-12-22T00:00:00.000Z" }),
    });
    mocks.setConsultingNoteArchivedAction.mockResolvedValue({
      success: true,
      data: note({ archivedAt: "2026-12-22T00:00:00.000Z" }),
    });
    render(
      <ConsultingNotesClient
        initialNotes={[note({})]}
        advisorSuggestions={suggestions}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Pin" }));
    await waitFor(() =>
      expect(mocks.setConsultingNotePinnedAction).toHaveBeenCalledWith("note-1", true),
    );

    await user.click(screen.getByRole("button", { name: "Archive" }));
    await waitFor(() =>
      expect(mocks.setConsultingNoteArchivedAction).toHaveBeenCalledWith("note-1", true),
    );
    // The archived note leaves the active view.
    await waitFor(() =>
      expect(screen.queryByTestId("consulting-note-card-note-1")).not.toBeInTheDocument(),
    );
  });
});
