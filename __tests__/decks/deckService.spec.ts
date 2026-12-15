// @vitest-environment node
import fs from "fs";
import { PrismaClient } from "@prisma/client";
import {
  DeckServiceError,
  createPresentationDeck,
  deletePresentationDeck,
  duplicatePresentationDeck,
  listPresentationDecks,
  savePresentationDeckSlides,
  setPresentationDeckArchived,
  setPresentationDeckPinned,
  updatePresentationDeckDetails,
} from "@/lib/decks/service";
import { seedAccount } from "../helpers/backupTestDb";

const ctx = await vi.hoisted(async () => {
  const helpers = await import("../helpers/backupTestDb");
  const { url, dir } = helpers.makeTestDbUrl();
  helpers.pushSchema(url);
  return { url, dir };
});

vi.mock("@/lib/db", async () => {
  const { PrismaClient } = await import("@prisma/client");
  return {
    default: new PrismaClient({ datasources: { db: { url: ctx.url } } }),
  };
});

const prisma = new PrismaClient({ datasources: { db: { url: ctx.url } } });

afterAll(async () => {
  await prisma.$disconnect();
  try {
    fs.rmSync(ctx.dir, { recursive: true, force: true });
  } catch {
    // Windows can retain a short-lived SQLite handle after disconnect.
  }
});

describe("presentation deck service", () => {
  it("supports scoped CRUD, pin ordering, archive filtering, duplication and delete", async () => {
    const userId = await seedAccount(prisma, "deck-service@example.com");
    const otherUserId = await seedAccount(prisma, "deck-service-other@example.com");

    const first = await createPresentationDeck(
      userId,
      { title: "Project review", category: "PROJECT", themeId: "slate-navy", layout: "star_overview" },
      prisma,
    );
    const second = await createPresentationDeck(
      userId,
      { title: "SOP walkthrough", category: "SOP", themeId: "teal-ops", layout: "swimlane_sop" },
      prisma,
    );
    expect(first.slides).toHaveLength(1);
    expect(second.slides[0].layout).toBe("swimlane_sop");

    const editedSlide = { ...first.slides[0], title: "Edited canvas title", speakerNotes: "native notes" };
    const saved = await savePresentationDeckSlides(userId, first.id, [editedSlide], prisma);
    expect(saved.slides[0].title).toBe("Edited canvas title");
    expect(saved.slides[0].speakerNotes).toBe("native notes");

    const updated = await updatePresentationDeckDetails(userId, first.id, { category: "RETRO", themeId: "amber-retro" }, prisma);
    expect(updated.category).toBe("RETRO");
    expect(updated.themeId).toBe("amber-retro");

    await setPresentationDeckPinned(userId, first.id, true, prisma);
    const listed = await listPresentationDecks(userId, {}, prisma);
    expect(listed.map((deck) => deck.id)).toEqual([first.id, second.id]);
    expect(listed[0].pinnedAt).toBeTruthy();
    expect(listed[0].slideCount).toBe(1);

    await setPresentationDeckArchived(userId, first.id, true, prisma);
    const activeOnly = await listPresentationDecks(userId, {}, prisma);
    expect(activeOnly.map((deck) => deck.id)).toEqual([second.id]);
    const includingArchived = await listPresentationDecks(userId, { includeArchived: true }, prisma);
    expect(includingArchived.map((deck) => deck.id)).toContain(first.id);

    const duplicate = await duplicatePresentationDeck(userId, first.id, " (Copy)", prisma);
    expect(duplicate.title).toBe("Project review (Copy)");
    expect(duplicate.slides[0].title).toBe("Edited canvas title");
    expect(duplicate.archivedAt).toBeNull();

    await expect(deletePresentationDeck(otherUserId, second.id, prisma)).rejects.toBeInstanceOf(DeckServiceError);
    await deletePresentationDeck(userId, second.id, prisma);
    const remaining = await listPresentationDecks(userId, { includeArchived: true }, prisma);
    expect(remaining.map((deck) => deck.id)).not.toContain(second.id);
  });
});
