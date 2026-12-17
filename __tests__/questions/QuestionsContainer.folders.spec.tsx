import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import QuestionsContainer from "@/components/questions/QuestionsContainer";
import {
  createQuestionFolder,
  deleteQuestion,
  getQuestionFolders,
  getQuestionsList,
  getTagsWithQuestionCounts,
  moveQuestionsToFolder,
  reorderQuestion,
} from "@/actions/question.actions";
import { removeQuestionTag, saveQuestionTags } from "@/actions/questionTag.actions";
import type { Question } from "@/models/question.model";

vi.mock("@/actions/question.actions", () => ({
  createQuestion: vi.fn().mockResolvedValue({ success: true }),
  updateQuestion: vi.fn().mockResolvedValue({ success: true }),
  deleteQuestion: vi.fn().mockResolvedValue({ success: true }),
  getQuestionById: vi.fn().mockResolvedValue({ success: false, message: "not used" }),
  getQuestionsList: vi.fn(),
  getQuestionFolders: vi.fn(),
  getTagsWithQuestionCounts: vi.fn(),
  createQuestionFolder: vi.fn().mockResolvedValue({ success: true, data: { id: "new-folder" } }),
  renameQuestionFolder: vi.fn().mockResolvedValue({ success: true }),
  deleteQuestionFolder: vi.fn().mockResolvedValue({ success: true }),
  moveQuestionsToFolder: vi.fn().mockResolvedValue({ success: true }),
  reorderQuestion: vi.fn().mockResolvedValue({ success: true }),
}));

vi.mock("@/actions/questionTag.actions", () => ({
  saveQuestionTags: vi.fn(),
  removeQuestionTag: vi.fn().mockResolvedValue({ retained: false }),
}));

vi.mock("@/actions/tag.actions", () => ({
  getAllTags: vi.fn().mockResolvedValue([]),
  createTag: vi.fn().mockResolvedValue({ success: true }),
}));

vi.mock("next/navigation", () => ({
  useRouter: vi.fn(() => ({
    push: vi.fn(),
    back: vi.fn(),
    forward: vi.fn(),
    refresh: vi.fn(),
    replace: vi.fn(),
    prefetch: vi.fn(),
  })),
  useSearchParams: vi.fn(() => new URLSearchParams()),
  usePathname: () => "/dashboard/questions",
}));

vi.mock("@/components/TipTapContentViewer", () => ({
  TipTapContentViewer: ({ content }: { content: string }) => <div data-testid="answer-content">{content}</div>,
}));

global.ResizeObserver = class ResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
};
window.HTMLElement.prototype.scrollIntoView = vi.fn();
window.HTMLElement.prototype.hasPointerCapture = vi.fn();
if (!window.CSS.escape) {
  window.CSS.escape = (value: string) => value.replace(/[^a-zA-Z0-9_-]/g, "\\$&");
}

const folders = [
  { id: "folder-1", name: "System design", questionCount: 1, totalQuestionCount: 2 },
  { id: "folder-2", name: "Behavioral", questionCount: 0, totalQuestionCount: 0 },
];

function makeQuestion(id: string, label: string, folderId: string | null = null): Question {
  const folder = folderId ? folders.find((item) => item.id === folderId) ?? null : null;
  return {
    id,
    question: label,
    answer: null,
    createdBy: "user-1",
    tags: [],
    folderId,
    folder: folder ? { id: folder.id, name: folder.name } : null,
    createdAt: new Date(`2026-01-${id.replace(/\D/g, "").padStart(2, "0").slice(0, 2) || "01"}T00:00:00Z`),
    updatedAt: new Date("2026-01-01T00:00:00Z"),
  };
}

let rows: Question[] = [];

function scopedRows(folderId: string | null | undefined, search?: string) {
  let scoped = folderId === undefined
    ? [...rows]
    : rows.filter((row) => (row.folderId ?? null) === folderId);
  if (search) {
    const needle = search.toLowerCase();
    scoped = scoped.filter((row) => row.question.toLowerCase().includes(needle));
  }
  return scoped;
}

function renderContainer(props: Partial<Parameters<typeof QuestionsContainer>[0]> = {}) {
  return render(
    <QuestionsContainer
      availableTags={[]}
      onFilterChange={vi.fn()}
      {...props}
    />,
  );
}

describe("QuestionsContainer folder workflows", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    rows = [
      makeQuestion("q1", "Question 1"),
      makeQuestion("q2", "Question 2", "folder-1"),
      makeQuestion("q3", "Question 3"),
    ];
    vi.mocked(getQuestionFolders).mockResolvedValue({
      success: true,
      data: { folders, totalQuestions: 3, unfiledCount: 2 },
    } as never);
    vi.mocked(getTagsWithQuestionCounts).mockResolvedValue({
      success: true,
      data: [],
      totalQuestions: 3,
    } as never);
    vi.mocked(getQuestionsList).mockImplementation((page = 1, limit = 25, _filter, search, folderId) => {
      const scoped = scopedRows(folderId, search);
      const offset = (page - 1) * limit;
      return Promise.resolve({
        success: true,
        data: scoped.slice(offset, offset + limit),
        total: scoped.length,
      });
    });
  });

  it("confirms removal using bank-wide counts and supports the untagged filter", async () => {
    const user = userEvent.setup();
    const onFilterChange = vi.fn();
    vi.mocked(getTagsWithQuestionCounts).mockResolvedValue({
      success: true, totalQuestions: 3, untaggedCount: 1,
      data: [{ id: "redis", label: "Redis", questionCount: 2 }],
    });
    renderContainer({ onFilterChange });
    await user.click(await screen.findByTitle("Untagged"));
    expect(onFilterChange).toHaveBeenCalledWith("__untagged__");
    await user.click(screen.getByRole("button", { name: "Manage tags" }));
    const dialog = within(await screen.findByRole("dialog"));
    await user.click(dialog.getByRole("button", { name: "Remove from question bank Redis" }));
    expect(dialog.getByText(/2 questions tagged/)).toBeInTheDocument();
    expect(removeQuestionTag).not.toHaveBeenCalled();
    await user.click(dialog.getByRole("button", { name: "Remove from question bank" }));
    expect(removeQuestionTag).toHaveBeenCalledWith({ source: "redis", label: "Redis", expectedCount: 2 });
  });

  it("saves only tag ids from the card and updates its badges", async () => {
    const user = userEvent.setup();
    const tag = { id: "redis", label: "Redis", value: "redis", createdBy: "user-1" };
    vi.mocked(saveQuestionTags).mockResolvedValue({ ...rows[1], tags: [tag] } as never);
    renderContainer({ availableTags: [tag] });
    await user.click(await screen.findByText("System design"));
    await user.click(await screen.findByRole("button", { name: "Edit skill tags" }));
    await user.click(await screen.findByRole("button", { name: "Redis" }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(saveQuestionTags).toHaveBeenCalledWith({ questionId: "q2", previous: [], selected: ["redis"] });
    expect(await screen.findByText("Redis")).toBeInTheDocument();
  });

  it("keeps the existing badge if a quick edit fails", async () => {
    const user = userEvent.setup();
    const tag = { id: "redis", label: "Redis", value: "redis", createdBy: "user-1" };
    rows[1].tags = [tag];
    vi.mocked(saveQuestionTags).mockRejectedValueOnce(new Error("stale selection"));
    renderContainer({ availableTags: [tag] });
    await user.click(await screen.findByText("System design"));
    await user.click(await screen.findByRole("button", { name: "Edit skill tags" }));
    await user.click(await screen.findByRole("button", { name: "Redis" }));
    await user.keyboard("{Escape}");
    await waitFor(() => expect(saveQuestionTags).toHaveBeenCalledWith({
      questionId: "q2", previous: ["redis"], selected: [],
    }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Edit skill tags" })).toBeEnabled());
    expect(screen.getByText("Redis")).toBeInTheDocument();
  });

  it("shows the folder grid on the unfiltered home page and opens a scoped folder list", async () => {
    const user = userEvent.setup();
    renderContainer();

    expect(await screen.findByTestId("question-folder-grid")).toBeInTheDocument();
    expect(screen.queryByTestId("question-folder-nav")).not.toBeInTheDocument();

    await user.click(screen.getByText("System design"));

    expect(await screen.findByTestId("question-folder-nav")).toBeInTheDocument();
    await waitFor(() =>
      expect(getQuestionsList).toHaveBeenLastCalledWith(1, 25, undefined, undefined, "folder-1"),
    );
    expect(await screen.findByText("Question 2")).toBeInTheDocument();
    expect(screen.queryByText("Question 1")).not.toBeInTheDocument();
  });

  it("keeps folder search scoped by default and preserves the keyword when switching to all questions", async () => {
    const user = userEvent.setup();
    renderContainer();
    await user.click(await screen.findByText("System design"));
    await screen.findByText("Question 2");

    await user.type(screen.getByPlaceholderText("Search questions..."), "react");
    await waitFor(() =>
      expect(getQuestionsList).toHaveBeenLastCalledWith(1, 25, undefined, "react", "folder-1"),
      { timeout: 1500 },
    );
    await waitFor(() =>
      expect(getTagsWithQuestionCounts).toHaveBeenLastCalledWith({ search: "react", folderId: "folder-1" }),
    );

    await user.click(screen.getByTestId("question-search-scope-toggle"));

    await waitFor(() =>
      expect(getQuestionsList).toHaveBeenLastCalledWith(1, 25, undefined, "react", undefined),
    );
    await waitFor(() =>
      expect(getTagsWithQuestionCounts).toHaveBeenLastCalledWith({ search: "react", folderId: undefined }),
    );
  });

  it("defers a pending search while the focus dialog is open and applies it after close", async () => {
    const user = userEvent.setup();
    renderContainer();
    await user.click(await screen.findByText("System design"));
    await screen.findByText("Question 2");

    fireEvent.change(screen.getByPlaceholderText("Search questions..."), { target: { value: "q" } });
    await user.click(screen.getByText("Question 2"));
    expect(await screen.findByTestId("question-focus-dialog")).toBeInTheDocument();

    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(vi.mocked(getQuestionsList).mock.calls.some((call) => call[3] === "q")).toBe(false);

    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByTestId("question-focus-dialog")).not.toBeInTheDocument());
    await waitFor(
      () => expect(vi.mocked(getQuestionsList).mock.calls.some((call) => call[3] === "q" && call[4] === "folder-1")).toBe(true),
      { timeout: 1500 },
    );
  });

  it("does not let a pending search debounce overwrite a newly selected scope", async () => {
    const user = userEvent.setup();
    renderContainer();
    await user.click(await screen.findByText("System design"));
    await screen.findByText("Question 2");

    await user.type(screen.getByPlaceholderText("Search questions..."), "react");
    const nav = screen.getByTestId("question-folder-nav");
    await user.click(within(nav).getByRole("button", { name: /Unfiled/ }));

    await waitFor(() =>
      expect(getQuestionsList).toHaveBeenLastCalledWith(1, 25, undefined, "react", null),
    );
    await new Promise((resolve) => setTimeout(resolve, 450));
    expect(getQuestionsList).not.toHaveBeenCalledWith(1, 25, undefined, "react", "folder-1");
  });

  it("returns home without reloading the deleted folder scope", async () => {
    const user = userEvent.setup();
    renderContainer();
    await user.click(await screen.findByText("System design"));
    await screen.findByText("Question 2");
    const scopedCallsBefore = vi.mocked(getQuestionsList).mock.calls
      .filter((call) => call[4] === "folder-1").length;

    await user.click(screen.getByRole("button", { name: "Delete folder" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent(/2 questions will move/);
    await user.click(within(dialog).getByRole("button", { name: "Delete" }));

    expect(await screen.findByTestId("question-folder-grid")).toBeInTheDocument();
    const scopedCallsAfter = vi.mocked(getQuestionsList).mock.calls
      .filter((call) => call[4] === "folder-1").length;
    expect(scopedCallsAfter).toBe(scopedCallsBefore);
  });

  it("batch-moves selected cards in their current visible relative order", async () => {
    const user = userEvent.setup();
    renderContainer();
    await user.click(await screen.findByTestId("question-folder-all"));
    await screen.findByText("Question 1");

    const checkboxes = screen.getAllByTestId("question-select-checkbox");
    await user.click(checkboxes[0]);
    await user.click(checkboxes[2]);
    await user.click(screen.getByRole("button", { name: "Move selected" }));

    const dialog = await screen.findByRole("dialog");
    await user.selectOptions(within(dialog).getByTestId("move-questions-target"), "folder-2");
    await user.click(within(dialog).getByRole("button", { name: "Move" }));

    await waitFor(() =>
      expect(moveQuestionsToFolder).toHaveBeenCalledWith(["q1", "q3"], "folder-2"),
    );
  });

  it("creates a folder from the grid header action", async () => {
    const user = userEvent.setup();
    renderContainer();
    await screen.findByTestId("question-folder-grid");

    await user.click(screen.getByTestId("new-question-folder-btn"));
    const dialog = await screen.findByRole("dialog");
    await user.type(within(dialog).getByTestId("question-folder-name-input"), "Algorithms");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));

    await waitFor(() => expect(createQuestionFolder).toHaveBeenCalledWith("Algorithms"));
  });

  it("lazily loads the next results page in focus mode and keeps it after closing", async () => {
    const user = userEvent.setup();
    rows = Array.from({ length: 26 }, (_, index) =>
      makeQuestion(`q${index + 1}`, `Question ${index + 1}`),
    );
    renderContainer();
    await user.click(await screen.findByTestId("question-folder-all"));
    await screen.findByText("Question 25");
    fireEvent.change(screen.getByPlaceholderText("Search questions..."), { target: { value: "Question" } });
    await waitFor(() => expect(getQuestionsList).toHaveBeenLastCalledWith(1, 25, undefined, "Question", undefined));

    const trigger = screen.getAllByTestId("question-open-focus")[24];
    await user.click(trigger);
    expect(await screen.findByTestId("question-focus-dialog")).toBeInTheDocument();
    expect(screen.getByTestId("question-focus-text")).toHaveTextContent("Question 25");

    await user.click(screen.getByTestId("question-focus-next"));

    await waitFor(() =>
      expect(screen.getByTestId("question-focus-text")).toHaveTextContent("Question 26"),
    );
    expect(getQuestionsList).toHaveBeenLastCalledWith(2, 25, undefined, "Question", undefined);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(trigger).toHaveFocus());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 350));
    });
    expect(screen.getByText("Question 26")).toBeInTheDocument();
    expect(getQuestionsList).toHaveBeenLastCalledWith(2, 25, undefined, "Question", undefined);
  });

  it("does not duplicate the next-page request when focus next is clicked rapidly", async () => {
    const user = userEvent.setup();
    rows = Array.from({ length: 26 }, (_, index) =>
      makeQuestion(`q${index + 1}`, `Question ${index + 1}`),
    );
    renderContainer();
    await user.click(await screen.findByTestId("question-folder-all"));
    await screen.findByText("Question 25");
    let finishPageLoad!: (value: { success: boolean; data: Question[]; total: number }) => void;
    vi.mocked(getQuestionsList).mockImplementationOnce(() =>
      new Promise((resolve) => {
        finishPageLoad = resolve;
      }) as never,
    );

    await user.click(screen.getAllByTestId("question-open-focus")[24]);
    await user.click(screen.getByTestId("question-focus-next"));
    await user.click(screen.getByTestId("question-focus-next"));

    expect(vi.mocked(getQuestionsList).mock.calls.filter((call) => call[0] === 2)).toHaveLength(1);
    finishPageLoad({ success: true, data: [rows[25]], total: 26 });
    await waitFor(() =>
      expect(screen.getByTestId("question-focus-text")).toHaveTextContent("Question 26"),
    );
  });

  it("closes the focus dialog with Escape and returns focus to the originating question", async () => {
    const user = userEvent.setup();
    renderContainer();
    await user.click(await screen.findByTestId("question-folder-all"));
    await screen.findByText("Question 1");

    const trigger = screen.getAllByTestId("question-open-focus")[0];
    await user.click(trigger);
    expect(await screen.findByTestId("question-focus-dialog")).toBeInTheDocument();

    await user.keyboard("{Escape}");

    await waitFor(() =>
      expect(screen.queryByTestId("question-focus-dialog")).not.toBeInTheDocument(),
    );
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it("hides manual ordering menu actions in a filtered scope while keeping move available", async () => {
    const user = userEvent.setup();
    renderContainer();
    await user.click(await screen.findByTestId("question-folder-unfiled"));
    await screen.findByText("Question 1");

    await user.type(screen.getByPlaceholderText("Search questions..."), "Question 1");
    await waitFor(() =>
      expect(getQuestionsList).toHaveBeenLastCalledWith(1, 25, undefined, "Question 1", null),
      { timeout: 1500 },
    );
    await waitFor(() => expect(screen.queryByText("Question 3")).not.toBeInTheDocument());
    await act(async () => {
      fireEvent.keyDown(screen.getByTestId("question-actions-trigger"), { key: "Enter" });
    });

    expect(screen.queryByText("Move up")).not.toBeInTheDocument();
    expect(screen.queryByText("Move down")).not.toBeInTheDocument();
    expect(screen.getByText("Move to")).toBeInTheDocument();
  });

  it("reloads the current scope rather than the deletion scope after a slow delete", async () => {
    const user = userEvent.setup();
    let finishDelete!: (value: { success: boolean }) => void;
    vi.mocked(deleteQuestion).mockImplementationOnce(() =>
      new Promise((resolve) => {
        finishDelete = resolve;
      }) as never,
    );
    renderContainer();
    await user.click(await screen.findByTestId("question-folder-unfiled"));
    await screen.findByText("Question 1");

    await act(async () => {
      fireEvent.keyDown(screen.getAllByTestId("question-actions-trigger")[0], { key: "Enter" });
    });
    await user.click(screen.getByTestId("question-delete-menu-item"));
    const dialog = await screen.findByRole("alertdialog");
    await user.click(within(dialog).getByRole("button", { name: "Delete" }));

    const nav = screen.getByTestId("question-folder-nav");
    await user.click(within(nav).getByRole("button", { name: /System design/ }));
    await waitFor(() =>
      expect(getQuestionsList).toHaveBeenLastCalledWith(1, 25, undefined, undefined, "folder-1"),
    );

    await act(async () => {
      finishDelete({ success: true });
    });

    await waitFor(() => {
      const calls = vi.mocked(getQuestionsList).mock.calls;
      expect(calls.at(-1)?.[4]).toBe("folder-1");
    });
  });

  it("optimistically applies keyboard reordering and rolls back when the write fails", async () => {
    const user = userEvent.setup();
    let finishReorder!: (value: { success: boolean; message?: string }) => void;
    vi.mocked(reorderQuestion).mockImplementationOnce(() =>
      new Promise((resolve) => {
        finishReorder = resolve;
      }) as never,
    );
    renderContainer();
    await user.click(await screen.findByTestId("question-folder-unfiled"));
    await screen.findByText("Question 1");

    await user.click(screen.getAllByTestId("question-actions-trigger")[1]);
    await user.click(await screen.findByText("Move up"));

    await waitFor(() => expect(reorderQuestion).toHaveBeenCalledWith(null, "q3", null));
    await waitFor(() =>
      expect(screen.getAllByTestId("question-open-focus")[0]).toHaveTextContent("Question 3"),
    );

    finishReorder({ success: false, message: "write failed" });

    await waitFor(() =>
      expect(screen.getAllByTestId("question-open-focus")[0]).toHaveTextContent("Question 1"),
    );
  });
});
