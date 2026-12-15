import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { DecksListClient } from "@/components/decks/DecksListClient";
import type { DeckListItemDTO } from "@/lib/decks/types";

const mocks = vi.hoisted(() => ({
  push: vi.fn(),
  createDeckAction: vi.fn(),
  deleteDeckAction: vi.fn(),
  duplicateDeckAction: vi.fn(),
  setDeckArchivedAction: vi.fn(),
  setDeckPinnedAction: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: mocks.push }),
}));

vi.mock("@/actions/decks.actions", () => ({
  createDeckAction: mocks.createDeckAction,
  deleteDeckAction: mocks.deleteDeckAction,
  duplicateDeckAction: mocks.duplicateDeckAction,
  setDeckArchivedAction: mocks.setDeckArchivedAction,
  setDeckPinnedAction: mocks.setDeckPinnedAction,
}));

function item(overrides: Partial<DeckListItemDTO>): DeckListItemDTO {
  return {
    id: "deck-1",
    title: "Project deck",
    category: "PROJECT",
    themeId: "slate-navy",
    sourceType: null,
    sourceId: null,
    pinnedAt: null,
    archivedAt: null,
    createdAt: "2026-12-15T00:00:00.000Z",
    updatedAt: "2026-12-15T00:00:00.000Z",
    slideCount: 3,
    firstSlideTitle: "Opening",
    layouts: ["star_overview"],
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("DecksListClient", () => {
  it("renders deck metadata and export/open actions", () => {
    render(<DecksListClient initialDecks={[item({})]} />);

    expect(screen.getByTestId("decks-list")).toBeInTheDocument();
    expect(screen.getByText("Project deck")).toBeInTheDocument();
    expect(screen.getByText("3 slides")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open" })).toHaveAttribute("href", "/dashboard/extensions/decks/deck-1");
    expect(screen.getByRole("link", { name: /PPTX/ })).toHaveAttribute("href", "/api/decks/deck-1/export?format=pptx");
    expect(screen.getByRole("link", { name: /PDF/ })).toHaveAttribute("href", "/api/decks/deck-1/export?format=pdf");
  });

  it("switches between active and archived deck filters", async () => {
    const user = userEvent.setup();
    render(
      <DecksListClient
        initialDecks={[
          item({ id: "active-deck", title: "Active deck" }),
          item({ id: "archived-deck", title: "Archived deck", archivedAt: "2026-12-15T01:00:00.000Z" }),
        ]}
      />,
    );

    expect(screen.getByText("Active deck")).toBeInTheDocument();
    expect(screen.queryByText("Archived deck")).not.toBeInTheDocument();
    await user.click(screen.getByRole("tab", { name: "Archived" }));
    expect(screen.queryByText("Active deck")).not.toBeInTheDocument();
    expect(screen.getByText("Archived deck")).toBeInTheDocument();
  });
});
