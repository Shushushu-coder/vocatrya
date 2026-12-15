import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { DeckEditorClient } from "@/components/decks/DeckEditorClient";
import { createEmptySlide } from "@/lib/decks/schema";
import type { PresentationDeckDTO } from "@/lib/decks/types";

const mocks = vi.hoisted(() => ({
  saveDeckSlidesAction: vi.fn(),
  updateDeckDetailsAction: vi.fn(),
}));

vi.mock("@/actions/decks.actions", () => ({
  saveDeckSlidesAction: mocks.saveDeckSlidesAction,
  updateDeckDetailsAction: mocks.updateDeckDetailsAction,
}));

function deckFixture(): PresentationDeckDTO {
  const slide = createEmptySlide("star_overview", "slide-1");
  slide.title = "Opening slide";
  return {
    id: "deck-1",
    title: "Interview deck",
    category: "PROJECT",
    themeId: "slate-navy",
    slides: [slide],
    sourceType: null,
    sourceId: null,
    pinnedAt: null,
    archivedAt: null,
    createdAt: "2026-12-15T00:00:00.000Z",
    updatedAt: "2026-12-15T00:00:00.000Z",
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.saveDeckSlidesAction.mockImplementation(async (_deckId: string, slides: unknown) => ({
    success: true,
    data: { ...deckFixture(), slides, updatedAt: "2026-12-15T00:00:01.000Z" },
  }));
  mocks.updateDeckDetailsAction.mockImplementation(async () => ({ success: true, data: deckFixture() }));
});

describe("DeckEditorClient", () => {
  it("renders the slide rail, live canvas, structure panel and notes editor", () => {
    render(<DeckEditorClient initialDeck={deckFixture()} />);

    expect(screen.getByTestId("deck-editor")).toBeInTheDocument();
    expect(screen.getByTestId("deck-slide-rail")).toBeInTheDocument();
    expect(screen.getByTestId("deck-canvas")).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Structure" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Notes" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Rehearse" })).toBeInTheDocument();
  });

  it("renders the optional verified source badge and omits it when degraded to null", () => {
    const { unmount } = render(
      <DeckEditorClient
        initialDeck={deckFixture()}
        sourceLink={{
          sourceType: "CAREER_MATERIAL",
          sourceId: "mat-1",
          title: "Recommendation project",
          detail: "Acme · Backend owner",
          href: "/dashboard/profile?tab=project&materialId=mat-1",
        }}
      />,
    );
    expect(screen.getByTestId("deck-source-link")).toHaveAttribute(
      "href",
      "/dashboard/profile?tab=project&materialId=mat-1",
    );
    expect(screen.getByTestId("deck-source-link")).toHaveTextContent(
      "Source: Recommendation project",
    );
    unmount();

    render(<DeckEditorClient initialDeck={deckFixture()} sourceLink={null} />);
    expect(screen.queryByTestId("deck-source-link")).not.toBeInTheDocument();
  });

  it("adds a slide locally and autosaves the structured slide array", async () => {
    const user = userEvent.setup();
    render(<DeckEditorClient initialDeck={deckFixture()} />);

    await user.click(screen.getByRole("button", { name: "Add slide" }));

    await waitFor(() => expect(mocks.saveDeckSlidesAction).toHaveBeenCalled(), { timeout: 2500 });
    const [deckId, slides] = mocks.saveDeckSlidesAction.mock.calls[0];
    expect(deckId).toBe("deck-1");
    expect(slides).toHaveLength(2);
    expect(slides[0].id).toBe("slide-1");
    expect(slides[1].id).not.toBe("slide-1");
  }, 5000);
});
