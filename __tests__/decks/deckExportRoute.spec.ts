// @vitest-environment node
import { NextRequest } from "next/server";
import { createEmptySlide } from "@/lib/decks/schema";

const mocks = vi.hoisted(() => {
  class DeckServiceError extends Error {
    constructor(readonly code: string, message: string) {
      super(message);
      this.name = "DeckServiceError";
    }
  }
  return {
    auth: vi.fn(),
    getPresentationDeck: vi.fn(),
    exportDeckToPptx: vi.fn(),
    exportDeckToPdf: vi.fn(),
    logError: vi.fn(),
    DeckServiceError,
  };
});

vi.mock("@/auth", () => ({ auth: mocks.auth }));
vi.mock("@/lib/decks/service", () => ({
  DeckServiceError: mocks.DeckServiceError,
  getPresentationDeck: mocks.getPresentationDeck,
}));
vi.mock("@/lib/decks/pptx", () => ({ exportDeckToPptx: mocks.exportDeckToPptx }));
vi.mock("@/lib/decks/pdf", () => ({ exportDeckToPdf: mocks.exportDeckToPdf }));
vi.mock("@/i18n/server", () => ({
  getServerI18n: async () => ({ t: (key: string) => key }),
}));
vi.mock("@/lib/telemetry", () => ({
  log: { error: mocks.logError },
}));

import { GET } from "@/app/api/decks/[deckId]/export/route";

function fixtureDeck() {
  const slide = createEmptySlide("star_overview", "route-slide");
  slide.title = "Route slide";
  slide.speakerNotes = "speaker";
  slide.defenseNotes = "defense";
  return {
    id: "deck-route",
    title: "项目 Deck",
    category: "PROJECT" as const,
    themeId: "slate-navy" as const,
    slides: [slide],
    sourceType: null,
    sourceId: null,
    pinnedAt: null,
    archivedAt: null,
    createdAt: "2026-12-15T00:00:00.000Z",
    updatedAt: "2026-12-15T00:00:00.000Z",
  };
}

function request(format: string | null) {
  const suffix = format === null ? "" : `?format=${format}`;
  return new NextRequest(`http://localhost/api/decks/deck-route/export${suffix}`);
}

function call(format: string | null) {
  return GET(request(format), { params: Promise.resolve({ deckId: "deck-route" }) });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.auth.mockResolvedValue({ user: { id: "user-1" }, expires: "2099-01-01" });
  mocks.getPresentationDeck.mockResolvedValue(fixtureDeck());
  mocks.exportDeckToPptx.mockResolvedValue(Buffer.from("PK-pptx"));
  mocks.exportDeckToPdf.mockResolvedValue(Buffer.from("%PDF-test"));
});

describe("deck export route", () => {
  it("requires authentication before querying the deck", async () => {
    mocks.auth.mockResolvedValue(null);
    const response = await call("pptx");
    expect(response.status).toBe(401);
    expect(mocks.getPresentationDeck).not.toHaveBeenCalled();
  });

  it("rejects unsupported formats", async () => {
    const response = await call("png");
    expect(response.status).toBe(400);
    expect(mocks.getPresentationDeck).not.toHaveBeenCalled();
  });

  it("streams an owned PPTX with a UTF-8 attachment filename", async () => {
    const response = await call("pptx");
    expect(response.status).toBe(200);
    expect(Buffer.from(await response.arrayBuffer()).toString()).toBe("PK-pptx");
    expect(response.headers.get("Content-Type")).toBe("application/vnd.openxmlformats-officedocument.presentationml.presentation");
    const disposition = response.headers.get("Content-Disposition") ?? "";
    expect(disposition).toContain("attachment;");
    expect(decodeURIComponent(disposition.split("filename*=UTF-8''")[1] ?? "")).toBe("项目 Deck.pptx");
    expect(mocks.exportDeckToPptx).toHaveBeenCalledWith(expect.objectContaining({
      title: "项目 Deck",
      notesLabels: {
        speakerNotes: "decks.editor.speakerNotes",
        defenseNotes: "decks.editor.defenseNotes",
      },
    }));
  });

  it("streams an owned PDF", async () => {
    const response = await call("pdf");
    expect(response.status).toBe(200);
    expect(Buffer.from(await response.arrayBuffer()).toString()).toBe("%PDF-test");
    expect(response.headers.get("Content-Type")).toBe("application/pdf");
    expect(mocks.exportDeckToPdf).toHaveBeenCalledOnce();
  });

  it("maps ownership-scoped misses to 404", async () => {
    mocks.getPresentationDeck.mockRejectedValue(new mocks.DeckServiceError("DECK_NOT_FOUND", "missing"));
    const response = await call("pdf");
    expect(response.status).toBe(404);
    expect(mocks.exportDeckToPdf).not.toHaveBeenCalled();
  });
});
