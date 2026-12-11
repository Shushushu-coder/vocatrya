import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QuestionCard } from "@/components/questions/QuestionCard";
import type { Question } from "@/models/question.model";

vi.mock("@/components/TipTapContentViewer", () => ({
  TipTapContentViewer: ({ content }: { content: string }) => <div data-testid="answer-content">{content}</div>,
}));

window.HTMLElement.prototype.hasPointerCapture = vi.fn();
window.HTMLElement.prototype.scrollIntoView = vi.fn();

const makeQuestion = (answer: string | null = "A short answer"): Question => ({
  id: "q1", question: "Evaluate an app", answer, createdBy: "u1",
  tags: [{ id: "t1", label: "Product analysis", value: "product", createdBy: "u1" }],
  createdAt: new Date("2026-01-01"), updatedAt: new Date("2026-01-01"),
});

function renderCard(props: Partial<Parameters<typeof QuestionCard>[0]> = {}) {
  return render(
    <QuestionCard
      question={makeQuestion()}
      onEdit={vi.fn()}
      onDelete={vi.fn()}
      onMove={vi.fn()}
      onOpenFocus={vi.fn()}
      {...props}
    />,
  );
}

it("keeps the question and tags visible while short answers start collapsed", async () => {
  renderCard();
  expect(screen.getByTestId("question-open-focus")).toHaveTextContent("Evaluate an app");
  expect(screen.getByText("Product analysis")).toBeVisible();
  expect(screen.queryByTestId("answer-content")).not.toBeInTheDocument();
  const toggle = screen.getByTestId("question-answer-toggle");
  expect(toggle).toHaveAttribute("aria-expanded", "false");
  await userEvent.click(toggle);
  expect(screen.getByTestId("answer-content")).toHaveTextContent("A short answer");
  expect(toggle).toHaveAttribute("aria-expanded", "true");
  await userEvent.click(toggle);
  expect(screen.queryByTestId("answer-content")).not.toBeInTheDocument();
});

it("expands full rich-text answers without slicing HTML and supports keyboard toggling", async () => {
  const answer = `<p><strong>${"Complete answer ".repeat(40)}</strong></p>`;
  renderCard({ question: makeQuestion(answer) });
  const toggle = screen.getByTestId("question-answer-toggle");
  toggle.focus();
  await userEvent.keyboard("{Enter}");
  expect(screen.getByTestId("answer-content").textContent).toBe(answer);
  await userEvent.keyboard(" ");
  expect(toggle).toHaveAttribute("aria-expanded", "false");
});

it.each([null, "<p></p>", "TBD", "<p>TBD</p>"])("omits the answer control for empty or legacy-placeholder content: %s", (answer) => {
  renderCard({ question: makeQuestion(answer) });
  expect(screen.queryByTestId("question-answer-toggle")).not.toBeInTheDocument();
});

it("opens focused practice from the question without expanding the answer", async () => {
  const onOpenFocus = vi.fn();
  const question = makeQuestion();
  renderCard({ question, onOpenFocus });

  await userEvent.click(screen.getByTestId("question-open-focus"));

  expect(onOpenFocus).toHaveBeenCalledWith(question);
  expect(screen.getByTestId("question-answer-toggle")).toHaveAttribute("aria-expanded", "false");
});

it("exposes edit and move actions through the overflow menu", async () => {
  const user = userEvent.setup();
  const onEdit = vi.fn();
  const onMove = vi.fn();
  const question = makeQuestion();
  renderCard({ question, onEdit, onMove });

  await user.click(screen.getByTestId("question-actions-trigger"));
  await user.click(await screen.findByTestId("question-edit-menu-item"));
  expect(onEdit).toHaveBeenCalledWith(question);

  await user.click(screen.getByTestId("question-actions-trigger"));
  await user.click(await screen.findByText("Move to"));
  expect(onMove).toHaveBeenCalledWith(question);
  expect(screen.getByTestId("question-answer-toggle")).toHaveAttribute("aria-expanded", "false");
});
