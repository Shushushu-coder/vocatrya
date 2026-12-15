import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { DecksListClient } from "@/components/decks/DecksListClient";
import type { DeckAiDraft } from "@/lib/decks/aiDraft";
import type { DeckListItemDTO, PresentationDeckDTO } from "@/lib/decks/types";

const mocks = vi.hoisted(() => ({
  push: vi.fn(),
  createDeckAction: vi.fn(),
  deleteDeckAction: vi.fn(),
  duplicateDeckAction: vi.fn(),
  setDeckArchivedAction: vi.fn(),
  setDeckPinnedAction: vi.fn(),
  generateDeckAiDraftAction: vi.fn(),
  createDeckFromAiDraftAction: vi.fn(),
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

vi.mock("@/actions/deckAi.actions", () => ({
  generateDeckAiDraftAction: mocks.generateDeckAiDraftAction,
  createDeckFromAiDraftAction: mocks.createDeckFromAiDraftAction,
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

function aiDraft(): DeckAiDraft {
  return {
    title: "Generated project story",
    category: "PROJECT",
    themeId: "slate-navy",
    slides: [
      {
        id: "slide-1",
        layout: "star_overview",
        title: "Overview",
        takeaway: "The project created measurable value",
        speakerNotes: "Open with the business context and personal ownership.",
        defenseNotes: "Prepare the metric definition.",
        contextItems: ["Sparse recall coverage", "Unclear release checks"],
        solutionHighlights: ["Rebuilt recall filters", "Created launch checklist"],
        metrics: [
          { id: "metric-1", value: "35%", label: "Effective click-through lift" },
          { id: "metric-2", value: "[待补充量化指标]", label: "Coverage lift" },
        ],
      },
      {
        id: "slide-2",
        layout: "retro_compare",
        title: "Retrospective",
        takeaway: "The one-off fix became a reusable SOP",
        speakerNotes: "Explain what changed after the incident review.",
        defenseNotes: "Prepare the rollback answer.",
        beforeItems: ["Manual launch checks", "Unclear rollback path"],
        rootCauses: ["No shared metric definition", "Scattered experiment notes"],
        afterSopItems: ["Check metric definitions", "Keep a rollback owner"],
      },
    ],
  };
}

function createdDeck(draft: DeckAiDraft): PresentationDeckDTO {
  return {
    id: "deck-ai-created",
    title: draft.title,
    category: draft.category,
    themeId: draft.themeId,
    slides: draft.slides,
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

  it("generates a free-text draft and creates the deck only after confirmation", async () => {
    const user = userEvent.setup();
    const draft = aiDraft();
    mocks.generateDeckAiDraftAction.mockResolvedValue({
      success: true,
      data: { status: "DRAFT", draft },
    });
    mocks.createDeckFromAiDraftAction.mockResolvedValue({
      success: true,
      data: createdDeck(draft),
    });
    render(<DecksListClient initialDecks={[item({})]} />);

    await user.click(screen.getByTestId("deck-ai-open"));
    await user.click(screen.getByRole("tab", { name: "Free text" }));
    await user.type(
      screen.getByTestId("deck-ai-free-text"),
      "I built an internal SOP for launch reviews and rollback ownership.",
    );
    await user.click(screen.getByTestId("deck-ai-generate"));

    expect(mocks.generateDeckAiDraftAction).toHaveBeenCalledWith({
      source: {
        kind: "FREE_TEXT",
        text: "I built an internal SOP for launch reviews and rollback ownership.",
      },
    });
    expect(await screen.findByTestId("deck-ai-draft-preview")).toBeInTheDocument();
    expect(screen.getByText("Generated project story")).toBeInTheDocument();
    expect(screen.getAllByText(/Open with the business context/).length).toBeGreaterThan(0);

    await user.click(screen.getByTestId("deck-ai-create"));
    await waitFor(() =>
      expect(mocks.createDeckFromAiDraftAction).toHaveBeenCalledWith({
        draft,
        sourceType: null,
        sourceId: null,
      }),
    );
    expect(mocks.push).toHaveBeenCalledWith("/dashboard/extensions/decks/deck-ai-created");
  });

  it("discards an in-flight draft when the source input changes before resolution", async () => {
    const user = userEvent.setup();
    const draft = aiDraft();
    let resolveGeneration: ((value: unknown) => void) | undefined;
    mocks.generateDeckAiDraftAction.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveGeneration = resolve;
        }),
    );
    render(<DecksListClient initialDecks={[item({})]} />);

    await user.click(screen.getByTestId("deck-ai-open"));
    await user.click(screen.getByRole("tab", { name: "Free text" }));
    const textarea = screen.getByTestId("deck-ai-free-text");
    await user.type(textarea, "Initial SOP notes");
    await user.click(screen.getByTestId("deck-ai-generate"));
    expect(mocks.generateDeckAiDraftAction).toHaveBeenCalledTimes(1);

    await user.type(textarea, " changed");
    await act(async () => {
      resolveGeneration?.({
        success: true,
        data: { status: "DRAFT", draft },
      });
      await Promise.resolve();
    });

    await waitFor(() => expect(screen.getByTestId("deck-ai-generate")).toBeEnabled());
    expect(screen.queryByTestId("deck-ai-draft-preview")).not.toBeInTheDocument();
    expect(mocks.createDeckFromAiDraftAction).not.toHaveBeenCalled();
  });

  it("uses the server-preselected career material when opened through the shortcut URL state", async () => {
    const user = userEvent.setup();
    mocks.generateDeckAiDraftAction.mockResolvedValue({
      success: true,
      data: { status: "NOT_CONFIGURED" },
    });
    render(
      <DecksListClient
        initialDecks={[item({})]}
        aiSourceOptions={{
          careerMaterials: [
            {
              id: "mat-1",
              type: "PROJECT",
              title: "Recommendation growth project",
              updatedAt: "2026-12-15T00:00:00.000Z",
            },
          ],
          interviewDebriefs: [],
        }}
        aiInitialOpen
        aiInitialSourceType="CAREER_MATERIAL"
        aiInitialSourceId="mat-1"
      />,
    );

    expect(screen.getByTestId("deck-ai-wizard")).toBeInTheDocument();
    expect(screen.queryByText("Preselected source unavailable")).not.toBeInTheDocument();
    await user.click(screen.getByTestId("deck-ai-generate"));
    await waitFor(() =>
      expect(mocks.generateDeckAiDraftAction).toHaveBeenCalledWith({
        source: { kind: "CAREER_MATERIAL", sourceId: "mat-1" },
      }),
    );
    expect(await screen.findByTestId("deck-ai-error")).toHaveTextContent(
      "No global default AI connection is configured",
    );
  });

  it("shows a graceful warning for an archived or foreign preselected source and does not generate it", async () => {
    render(
      <DecksListClient
        initialDecks={[item({})]}
        aiSourceOptions={{ careerMaterials: [], interviewDebriefs: [] }}
        aiInitialOpen
        aiInitialSourceType="CAREER_MATERIAL"
        aiInitialSourceId={null}
        aiInitialSourceMissing
      />,
    );

    expect(screen.getByText("Preselected source unavailable")).toBeInTheDocument();
    expect(screen.getByTestId("deck-ai-generate")).toBeDisabled();
    expect(mocks.generateDeckAiDraftAction).not.toHaveBeenCalled();
  });
});
