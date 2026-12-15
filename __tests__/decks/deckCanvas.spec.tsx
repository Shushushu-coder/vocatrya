import { fireEvent, render, screen } from "@testing-library/react";
import { DeckCanvas } from "@/components/decks/DeckCanvas";
import { createDeckSceneCopy } from "@/lib/decks/layout";
import { createEmptySlide, type SwimlaneSopSlide } from "@/lib/decks/schema";
import { getDeckTheme } from "@/lib/decks/themes";

beforeAll(() => {
  if (!window.PointerEvent) {
    Object.defineProperty(window, "PointerEvent", { value: window.MouseEvent, configurable: true });
  }
});

function copy() {
  return createDeckSceneCopy((key) => key);
}

function canvasProps() {
  return {
    theme: getDeckTheme("slate-navy"),
    copy: copy(),
    emptyPlaceholder: "Click to edit",
  };
}

describe("DeckCanvas inline editing", () => {
  it("commits editable canvas text back to its structured schema path", () => {
    const slide = createEmptySlide("star_overview", "canvas-slide");
    slide.title = "Before edit";
    const onEditText = vi.fn();
    render(<DeckCanvas {...canvasProps()} slide={slide} onEditText={onEditText} />);

    fireEvent.click(screen.getByRole("textbox", { name: "slide-title" }));
    const editor = screen.getByLabelText("slide-title");
    fireEvent.change(editor, { target: { value: "After edit" } });
    fireEvent.blur(editor);

    expect(onEditText).toHaveBeenCalledWith("title", "After edit");
  });

  it("does not make generated labels or pagination editable", () => {
    const slide = createEmptySlide("star_overview", "canvas-slide");
    render(<DeckCanvas {...canvasProps()} slide={slide} onEditText={vi.fn()} />);

    expect(screen.queryByRole("textbox", { name: "slide-page" })).not.toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "star-context-title" })).not.toBeInTheDocument();
  });
});

describe("DeckCanvas swimlane node dragging", () => {
  it("maps a pointer drag onto the target lane and column", () => {
    const slide = createEmptySlide("swimlane_sop", "swimlane-slide") as SwimlaneSopSlide;
    slide.nodes[0].title = " draggable";
    const onMove = vi.fn();
    render(
      <DeckCanvas
        {...canvasProps()}
        slide={slide}
        dragNodeLabel="Drag node"
        onMoveSwimlaneNode={onMove}
      />,
    );

    const canvas = screen.getByTestId("deck-canvas");
    vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: 960,
      bottom: 540,
      width: 960,
      height: 540,
      toJSON: () => ({}),
    } as DOMRect);
    const handle = screen.getAllByLabelText("Drag node")[0];
    handle.setPointerCapture = vi.fn();
    handle.releasePointerCapture = vi.fn();

    fireEvent.pointerDown(handle, { button: 0, pointerId: 1, clientX: 120, clientY: 120 });
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 896, clientY: 418 });
    fireEvent.pointerUp(handle, { pointerId: 1, clientX: 896, clientY: 418 });

    expect(onMove).toHaveBeenCalledWith(0, slide.lanes[1].id, 2);
  });
});
