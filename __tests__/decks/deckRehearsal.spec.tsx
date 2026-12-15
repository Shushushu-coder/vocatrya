import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { DeckRehearsal } from "@/components/decks/DeckRehearsal";
import { createDeckSceneCopy } from "@/lib/decks/layout";
import { createEmptySlide } from "@/lib/decks/schema";
import { getDeckTheme } from "@/lib/decks/themes";

function t(key: string, params?: Record<string, string | number>): string {
  const dict: Record<string, string> = {
    "decks.rehearsal.progress": "Slide {current} / {total}",
    "decks.rehearsal.previous": "Previous slide",
    "decks.rehearsal.next": "Next slide",
    "decks.rehearsal.showNotes": "Show notes",
    "decks.rehearsal.hideNotes": "Hide notes",
    "decks.rehearsal.close": "Close rehearsal",
    "decks.editor.speakerNotes": "Speaker notes",
    "decks.editor.defenseNotes": "Defense / Q&A notes",
  };
  return (dict[key] ?? key).replace(/\{(\w+)\}/g, (_m, name) => String(params?.[name] ?? `{${name}}`));
}

function slides() {
  const a = createEmptySlide("star_overview", "reh-1");
  a.title = "First";
  a.speakerNotes = "notes one";
  const b = createEmptySlide("stage_flow", "reh-2");
  b.title = "Second";
  b.speakerNotes = "notes two";
  return [a, b];
}

describe("DeckRehearsal", () => {
  it("navigates slides with buttons and closes", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(
      <DeckRehearsal
        slides={slides()}
        initialIndex={0}
        theme={getDeckTheme("slate-navy")}
        copy={createDeckSceneCopy((key) => key)}
        t={t}
        onClose={onClose}
        onUpdateNotes={vi.fn()}
      />,
    );

    expect(screen.getByTestId("deck-rehearsal")).toBeInTheDocument();
    expect(screen.getByText("Slide 1 / 2")).toBeInTheDocument();
    expect(screen.getByDisplayValue("notes one")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Next slide" }));
    expect(screen.getByText("Slide 2 / 2")).toBeInTheDocument();
    expect(screen.getByDisplayValue("notes two")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Next slide" })).toBeDisabled();

    await user.click(screen.getByRole("button", { name: "Close rehearsal" }));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("keyboard arrows navigate and Escape closes", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(
      <DeckRehearsal
        slides={slides()}
        initialIndex={0}
        theme={getDeckTheme("slate-navy")}
        copy={createDeckSceneCopy((key) => key)}
        t={t}
        onClose={onClose}
        onUpdateNotes={vi.fn()}
      />,
    );

    await user.keyboard("{ArrowRight}");
    expect(screen.getByText("Slide 2 / 2")).toBeInTheDocument();
    await user.keyboard("{ArrowLeft}");
    expect(screen.getByText("Slide 1 / 2")).toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalled();
  });

  it("notes edits propagate to the parent save pipeline", async () => {
    const user = userEvent.setup();
    const onUpdateNotes = vi.fn();
    render(
      <DeckRehearsal
        slides={slides()}
        initialIndex={0}
        theme={getDeckTheme("slate-navy")}
        copy={createDeckSceneCopy((key) => key)}
        t={t}
        onClose={vi.fn()}
        onUpdateNotes={onUpdateNotes}
      />,
    );

    const notesBox = screen.getByDisplayValue("notes one");
    await user.click(notesBox);
    await user.keyboard("!");
    expect(onUpdateNotes).toHaveBeenCalledWith("reh-1", "speakerNotes", expect.stringContaining("!"));
  });
});
