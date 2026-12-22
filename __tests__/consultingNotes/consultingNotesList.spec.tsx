import { render, screen, waitFor } from "@testing-library/react";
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
  it("renders the note wall with date, advisor pill, highlights and preview", () => {
    render(
      <ConsultingNotesClient
        initialNotes={[note({})]}
        advisorSuggestions={suggestions}
      />,
    );

    expect(screen.getByTestId("consulting-notes")).toBeInTheDocument();
    const card = screen.getByTestId("consulting-note-card-note-1");
    expect(card).toHaveTextContent("Coffee chat");
    expect(card).toHaveTextContent("张学长 · 前大厂数据负责人");
    expect(card).toHaveTextContent("看重业务 sense");
    expect(card).toHaveTextContent("聊了转行路径。");
  });

  it("filters by archive tab and keyword search", async () => {
    const user = userEvent.setup();
    render(
      <ConsultingNotesClient
        initialNotes={[
          note({ id: "active-1", title: "Active note" }),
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
    expect(screen.queryByText("Archived note")).not.toBeInTheDocument();
    await user.click(screen.getByTestId("consulting-notes-tab-archived"));
    expect(screen.queryByText("Active note")).not.toBeInTheDocument();
    expect(screen.getByText("Archived note")).toBeInTheDocument();

    await user.type(screen.getByPlaceholderText(/Search notes/), "zzz-no-match");
    expect(screen.queryByText("Archived note")).not.toBeInTheDocument();
    expect(screen.getByText("No consulting notes yet")).toBeInTheDocument();
  });

  it("creates a note through the dialog and sends the full payload", async () => {
    const user = userEvent.setup();
    const created = note({ id: "note-new", title: "New note" });
    mocks.createConsultingNoteAction.mockResolvedValue({ success: true, data: created });
    render(<ConsultingNotesClient initialNotes={[]} advisorSuggestions={suggestions} />);

    await user.click(screen.getByRole("button", { name: /New note/ }));
    const dialog = await screen.findByTestId("consulting-note-dialog");
    expect(dialog).toBeInTheDocument();

    await user.type(screen.getByLabelText("Title"), "New note");
    await user.click(screen.getByRole("button", { name: "Add highlight" }));
    await user.type(screen.getByLabelText("Highlight 1"), "Key takeaway");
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

  it("edits an existing note and prefills the advisor background from history", async () => {
    const user = userEvent.setup();
    const updated = note({ title: "Updated title" });
    mocks.updateConsultingNoteAction.mockResolvedValue({ success: true, data: updated });
    render(
      <ConsultingNotesClient
        initialNotes={[note({ advisorName: "", advisorBackground: "" })]}
        advisorSuggestions={suggestions}
      />,
    );

    await user.click(screen.getByTestId("consulting-note-card-note-1"));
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
