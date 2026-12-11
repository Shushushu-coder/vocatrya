import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QuestionFocusDialog } from "@/components/questions/QuestionFocusDialog";
import type { Question } from "@/models/question.model";

vi.mock("@/components/TipTapContentViewer", () => ({
  TipTapContentViewer: ({ content }: { content: string }) => <div data-testid="focus-answer-content">{content}</div>,
}));

const question = (answer: string | null = "<p>STAR answer</p>"): Question => ({
  id: "q1",
  question: `A very long interview question ${Array.from({ length: 20 }, () => "fulltext").join(" ")}`,
  answer,
  createdBy: "user-1",
  tags: [],
  createdAt: new Date("2026-01-01"),
  updatedAt: new Date("2026-01-01"),
});

function renderDialog(props: Partial<Parameters<typeof QuestionFocusDialog>[0]> = {}) {
  return render(
    <QuestionFocusDialog
      question={question()}
      open
      onOpenChange={vi.fn()}
      position={0}
      total={2}
      canPrevious={false}
      canNext
      onPrevious={vi.fn()}
      onNext={vi.fn()}
      {...props}
    />,
  );
}

describe("QuestionFocusDialog", () => {
  it("shows the complete question while the answer starts collapsed", async () => {
    const user = userEvent.setup();
    const q = question();
    renderDialog({ question: q });

    expect(screen.getByTestId("question-focus-text")).toHaveTextContent(q.question);
    expect(screen.queryByTestId("focus-answer-content")).not.toBeInTheDocument();

    await user.click(screen.getByTestId("question-focus-answer-toggle"));
    expect(screen.getByTestId("focus-answer-content")).toHaveTextContent("STAR answer");
  });

  it.each([null, "TBD", "<p>TBD</p>"])("shows an honest empty answer state for empty or legacy-placeholder content: %s", async (answer) => {
    const user = userEvent.setup();
    renderDialog({ question: question(answer) });

    expect(screen.queryByText("No answer notes yet.")).not.toBeInTheDocument();
    await user.click(screen.getByTestId("question-focus-answer-toggle"));
    expect(screen.getByText("No answer notes yet.")).toBeInTheDocument();
    expect(screen.queryByTestId("focus-answer-content")).not.toBeInTheDocument();
  });

  it("disables boundary navigation buttons", () => {
    renderDialog({ canNext: false });

    expect(screen.getByTestId("question-focus-previous")).toBeDisabled();
    expect(screen.getByTestId("question-focus-next")).toBeDisabled();
  });
});
