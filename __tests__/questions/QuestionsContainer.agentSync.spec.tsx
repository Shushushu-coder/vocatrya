import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import QuestionsContainer from "@/components/questions/QuestionsContainer";
import {
  getQuestionById,
  getQuestionFolders,
  getQuestionsList,
  getTagsWithQuestionCounts,
} from "@/actions/question.actions";
import { QUESTIONS_CHANGED_EVENT } from "@/lib/questions/questionsChangedEvent";
import type { Question } from "@/models/question.model";
import { useSearchParams } from "next/navigation";

const routerReplace = vi.hoisted(() => vi.fn());

vi.mock("@/actions/question.actions", () => ({
  createQuestion: vi.fn().mockResolvedValue({ success: true }),
  updateQuestion: vi.fn().mockResolvedValue({ success: true }),
  deleteQuestion: vi.fn().mockResolvedValue({ success: true }),
  getQuestionById: vi.fn(),
  getQuestionsList: vi.fn(),
  getQuestionFolders: vi.fn(),
  getTagsWithQuestionCounts: vi.fn(),
  createQuestionFolder: vi.fn().mockResolvedValue({ success: true, data: { id: "new-folder" } }),
  renameQuestionFolder: vi.fn().mockResolvedValue({ success: true }),
  deleteQuestionFolder: vi.fn().mockResolvedValue({ success: true }),
  moveQuestionsToFolder: vi.fn().mockResolvedValue({ success: true }),
  reorderQuestion: vi.fn().mockResolvedValue({ success: true }),
}));

vi.mock("@/actions/tag.actions", () => ({
  createTag: vi.fn().mockResolvedValue({ success: true }),
}));

vi.mock("next/navigation", () => ({
  useRouter: vi.fn(() => ({
    push: vi.fn(),
    back: vi.fn(),
    forward: vi.fn(),
    refresh: vi.fn(),
    replace: routerReplace,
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
    createdAt: new Date("2026-01-01T00:00:00Z"),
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

function dispatchChanged(detail: { updatedQuestionIds?: string[]; createdQuestionIds?: string[] }) {
  window.dispatchEvent(
    new CustomEvent(QUESTIONS_CHANGED_EVENT, {
      detail: {
        updatedQuestionIds: detail.updatedQuestionIds ?? [],
        createdQuestionIds: detail.createdQuestionIds ?? [],
      },
    }),
  );
}

describe("QuestionsContainer agent-write linkage (AWR-S1.5)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(useSearchParams).mockImplementation(() => new URLSearchParams() as never);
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
    vi.mocked(getQuestionById).mockResolvedValue({ success: false, message: "not found" } as never);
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

  async function openFolderList() {
    const user = userEvent.setup();
    render(
      <QuestionsContainer availableTags={[]} onFilterChange={vi.fn()} />,
    );
    await user.click(await screen.findByText("System design"));
    await screen.findByText("Question 2");
    return user;
  }

  it("patches a visible row in place when the streaming write event arrives, without a list reload", async () => {
    await openFolderList();
    const listCallsBefore = vi.mocked(getQuestionsList).mock.calls.length;
    vi.mocked(getQuestionById).mockResolvedValue({
      success: true,
      data: makeQuestion("q2", "Question 2 rewritten by agent", "folder-1"),
    } as never);

    await act(async () => {
      dispatchChanged({ updatedQuestionIds: ["q2"] });
    });

    expect(await screen.findByText("Question 2 rewritten by agent")).toBeInTheDocument();
    expect(vi.mocked(getQuestionById)).toHaveBeenCalledWith("q2");
    // The visible window is never repaged: scroll, pagination and filters are
    // untouched. The only extra list call is a one-row count probe whose total
    // keeps pagination statistics honest without replacing the loaded rows.
    await waitFor(() =>
      expect(vi.mocked(getQuestionsList).mock.calls.length).toBe(listCallsBefore + 1),
    );
    expect(vi.mocked(getQuestionsList).mock.calls.at(-1)?.slice(0, 2)).toEqual([1, 1]);
    // Stats still refresh because tags/counts may have shifted.
    await waitFor(() => expect(vi.mocked(getTagsWithQuestionCounts).mock.calls.length).toBeGreaterThan(1));
  });

  it("does not fetch ids outside the visible window but still refreshes stats", async () => {
    await openFolderList();
    await act(async () => {
      dispatchChanged({ updatedQuestionIds: ["q3"] });
    });
    // q3 is not in the folder-1 window: nothing to patch, no by-id fetch.
    expect(vi.mocked(getQuestionById)).not.toHaveBeenCalled();
    await waitFor(() => expect(vi.mocked(getTagsWithQuestionCounts).mock.calls.length).toBeGreaterThan(1));
  });

  it("never inserts created rows into the visible window while still correcting count metadata", async () => {
    await openFolderList();
    const listCallsBefore = vi.mocked(getQuestionsList).mock.calls.length;
    await act(async () => {
      dispatchChanged({ createdQuestionIds: ["q-new"] });
    });
    expect(screen.queryByText("Question 2")).toBeInTheDocument();
    expect(vi.mocked(getQuestionById)).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(vi.mocked(getQuestionsList).mock.calls.length).toBe(listCallsBefore + 1),
    );
    expect(vi.mocked(getQuestionsList).mock.calls.at(-1)?.slice(0, 2)).toEqual([1, 1]);
  });

  it("catches up missed writes on window focus regain through silent revalidation", async () => {
    await openFolderList();
    // Simulate an external write (durable proposal execution) that this
    // window never observed: the backing store changed underneath.
    rows = rows.map((row) =>
      row.id === "q2" ? { ...row, question: "Question 2 updated externally" } : row,
    );

    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });

    expect(await screen.findByText("Question 2 updated externally")).toBeInTheDocument();
  });

  it("resyncs the practiced focus snapshot row by id", async () => {
    const user = await openFolderList();
    // Enter focus practice on the visible question.
    await user.click(screen.getByText("Question 2"));
    expect(await screen.findByTestId("question-focus-dialog")).toBeInTheDocument();

    vi.mocked(getQuestionById).mockResolvedValue({
      success: true,
      data: makeQuestion("q2", "Question 2 practiced anew", "folder-1"),
    } as never);
    await act(async () => {
      dispatchChanged({ updatedQuestionIds: ["q2"] });
    });

    await waitFor(() =>
      expect(screen.getByTestId("question-focus-dialog").textContent).toContain("Question 2 practiced anew"),
    );
  });

  it("opens a receipt deep link in standalone focus without touching the list window", async () => {
    vi.mocked(useSearchParams).mockImplementation(() => new URLSearchParams("question=q3") as never);
    vi.mocked(getQuestionById).mockResolvedValue({
      success: true,
      data: makeQuestion("q3", "Question 3 receipt target"),
    } as never);

    render(<QuestionsContainer availableTags={[]} onFilterChange={vi.fn()} />);

    expect(await screen.findByTestId("question-focus-dialog")).toBeInTheDocument();
    expect(screen.getByTestId("question-focus-text")).toHaveTextContent("Question 3 receipt target");
    expect(screen.getByTestId("question-focus-dialog").textContent).toContain("Question 1 of 1");
    expect(screen.getByTestId("question-focus-next")).toBeDisabled();
    expect(vi.mocked(getQuestionById)).toHaveBeenCalledWith("q3");
    await waitFor(() =>
      expect(routerReplace).toHaveBeenCalledWith("/dashboard/questions", { scroll: false }),
    );
    // Deep-link focus is an overlay by id: it neither rewrites search/filter
    // state nor repaginates the underlying list window.
    for (const call of vi.mocked(getQuestionsList).mock.calls) {
      expect(call[3]).toBeUndefined();
      expect(call[0]).toBe(1);
    }
  });
});
