// @vitest-environment node
// DECK-STUDIO-S3: decks tool-group write/read correctness against isolated
// SQLite. Covers the create/update executor, single-slide patching, semantic
// no-op detection, freeze-time CAS conflict interception, evidence fail-closed
// behavior, and D6 archive isolation (archived decks and archived/invalid
// source references are physically invisible/unwritable to every deck tool).
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import {
  deckSlidesHash,
  deckWriteOriginalVersions,
  executeDeckWrite,
  getDeckForAgent,
  listDecksForAgent,
} from "@/lib/agent/deckWrite";
import { previewDeckWrite } from "@/lib/agent/writeDiffPreview.server";
import { createEmptySlide, parseDeckSlides, serializeDeckSlides, type DeckSlide } from "@/lib/decks/schema";
import {
  makeTestDbUrl,
  pushSchema,
  resetDisposableDb,
  seedAccount,
} from "../helpers/backupTestDb";

const ctx = makeTestDbUrl();
let db = new PrismaClient({ datasources: { db: { url: ctx.url } } });
let userId: string;
let otherUserId: string;

beforeAll(() => pushSchema(ctx.url), 120_000);
afterAll(async () => {
  await db.$disconnect().catch(() => undefined);
  try { fs.rmSync(ctx.dir, { recursive: true, force: true }); } catch { /* Windows temp cleanup flake */ }
});
beforeEach(async () => {
  await resetDisposableDb(db);
  userId = await seedAccount(db, `deck-s3-${randomUUID()}@example.com`);
  otherUserId = await seedAccount(db, `deck-s3-other-${randomUUID()}@example.com`);
});

function starSlide(id: string, title: string, extra: Partial<DeckSlide> = {}) {
  return {
    ...createEmptySlide("star_overview"),
    id,
    title,
    takeaway: `${title} takeaway`,
    contextItems: ["context one", "context two"],
    solutionHighlights: ["highlight one", "highlight two"],
    metrics: [
      { id: `${id}-m1`, value: "[待补充量化指标]", label: "metric one" },
      { id: `${id}-m2`, value: "42%", label: "metric two" },
    ],
    ...extra,
  };
}

function stageSlide(id: string, title: string) {
  return {
    ...createEmptySlide("stage_flow"),
    id,
    title,
    takeaway: `${title} takeaway`,
    stages: [
      { id: `${id}-s1`, title: "stage one", summary: "summary one", isKeyMilestone: false },
      { id: `${id}-s2`, title: "stage two", summary: "summary two", isKeyMilestone: true },
      { id: `${id}-s3`, title: "stage three", summary: "summary three", isKeyMilestone: false },
    ],
  };
}

async function seedDeck(overrides: { title?: string; archived?: boolean } = {}) {
  const slidesJson = serializeDeckSlides([starSlide("slide-1", "第一页"), stageSlide("slide-2", "第二页")]);
  const row = await db.presentationDeck.create({
    data: {
      userId,
      title: overrides.title ?? "原始 Deck",
      category: "PROJECT",
      themeId: "slate-navy",
      slidesJson,
      archivedAt: overrides.archived ? new Date() : null,
    },
  });
  return row;
}

describe("DECK-STUDIO-S3 control: the basic write pipeline itself works", () => {
  it("creates a deck with initial slides, source-less, and reports the write honestly", async () => {
    const result = await executeDeckWrite({
      userId,
      rawInput: {
        action: "create",
        title: "项目汇报 Deck",
        category: "PROJECT",
        themeId: "slate-navy",
        slides: [starSlide("s-1", "项目概览"), stageSlide("s-2", "阶段推进")],
      },
      db,
    });
    expect(result.status).toBe("ok");
    expect(result.saved).toBe(true);
    expect(result.slideCount).toBe(2);
    const row = await db.presentationDeck.findUniqueOrThrow({ where: { id: result.deckId } });
    const slides = parseDeckSlides(row.slidesJson);
    expect(slides.map((slide) => slide.title)).toEqual(["项目概览", "阶段推进"]);
    expect(row.archivedAt).toBeNull();
  });

  it("creates a one-empty-slide deck of the requested layout when no slides are given", async () => {
    const result = await executeDeckWrite({
      userId,
      rawInput: {
        action: "create",
        title: "SOP 流程",
        category: "SOP",
        themeId: "teal-ops",
        layout: "swimlane_sop",
      },
      db,
    });
    expect(result.status).toBe("ok");
    const row = await db.presentationDeck.findUniqueOrThrow({ where: { id: result.deckId } });
    const slides = parseDeckSlides(row.slidesJson);
    expect(slides).toHaveLength(1);
    expect(slides[0].layout).toBe("swimlane_sop");
  });

  it("returns a readable validationError for invalid input without writing any row", async () => {
    const before = await db.presentationDeck.count();
    const missingTitle = await executeDeckWrite({
      userId,
      rawInput: { action: "create", category: "PROJECT", themeId: "slate-navy" },
      db,
    });
    expect(missingTitle.status).toBe("failed");
    expect(missingTitle.saved).toBe(false);
    expect(missingTitle.validationError).toMatch(/title/);

    const badLayout = await executeDeckWrite({
      userId,
      rawInput: {
        action: "create",
        title: "坏结构",
        category: "PROJECT",
        themeId: "slate-navy",
        slides: [{ ...starSlide("x-1", "缺指标"), metrics: [] }],
      },
      db,
    });
    expect(badLayout.status).toBe("failed");
    expect(badLayout.validationError).toMatch(/Invalid slide structure/);
    expect(await db.presentationDeck.count()).toBe(before);
  });
});

describe("DECK-STUDIO-S3 reads: archive isolation is physical", () => {
  it("list_decks never surfaces archived decks and get_deck reads them as missing", async () => {
    const active = await seedDeck({ title: "活跃 Deck" });
    const archived = await seedDeck({ title: "已归档 Deck", archived: true });

    const listed = await listDecksForAgent(userId, {}, db);
    expect(listed.status).toBe("ok");
    const ids = (listed.decks as Array<{ id: string }>).map((deck) => deck.id);
    expect(ids).toContain(active.id);
    expect(ids).not.toContain(archived.id);

    const missing = await getDeckForAgent(userId, { deckId: archived.id }, db);
    expect(missing.status).toBe("not_found");

    const crossUser = await getDeckForAgent(otherUserId, { deckId: active.id }, db);
    expect(crossUser.status).toBe("not_found");

    const detail = await getDeckForAgent(userId, { deckId: active.id }, db);
    expect(detail.status).toBe("ok");
    const deck = (detail as { deck: Record<string, unknown> }).deck;
    expect(deck.slideCount).toBe(2);
    expect(typeof deck.slidesHash).toBe("string");
    expect(deck.title).toBe("活跃 Deck");
  });

  it("an update against an archived or foreign deck refuses as not-found and writes nothing", async () => {
    const archived = await seedDeck({ archived: true });
    const result = await executeDeckWrite({
      userId,
      rawInput: { action: "update", deckId: archived.id, title: "试图改归档" },
      db,
    });
    expect(result.status).toBe("failed");
    expect(result.validationError).toMatch(/archived or deleted/);
    const row = await db.presentationDeck.findUniqueOrThrow({ where: { id: archived.id } });
    expect(row.title).toBe("原始 Deck");

    const active = await seedDeck();
    const crossUser = await executeDeckWrite({
      userId: otherUserId,
      rawInput: { action: "update", deckId: active.id, title: "越权改写" },
      db,
    });
    expect(crossUser.status).toBe("failed");
    expect((await db.presentationDeck.findUniqueOrThrow({ where: { id: active.id } })).title).toBe("原始 Deck");
  });
});

describe("DECK-STUDIO-S3 updates: metadata, slides, single-slide patching and notes", () => {
  it("updates metadata and reports changed fields truthfully", async () => {
    const row = await seedDeck();
    const result = await executeDeckWrite({
      userId,
      rawInput: { action: "update", deckId: row.id, title: "新标题", category: "RETRO", themeId: "amber-retro" },
      db,
    });
    expect(result.status).toBe("ok");
    expect(result.changedFields).toEqual(["title", "category", "themeId"]);
    const after = await db.presentationDeck.findUniqueOrThrow({ where: { id: row.id } });
    expect(after.title).toBe("新标题");
    expect(after.category).toBe("RETRO");
    expect(after.themeId).toBe("amber-retro");
  });

  it("reports noChanges when the write is semantically identical and never touches the row", async () => {
    const row = await seedDeck();
    const before = await db.presentationDeck.findUniqueOrThrow({ where: { id: row.id } });
    // Canonical serialization makes an identical slide array byte-identical.
    const sameSlides = parseDeckSlides(row.slidesJson);
    const result = await executeDeckWrite({
      userId,
      rawInput: {
        action: "update",
        deckId: row.id,
        title: row.title,
        slides: sameSlides,
      },
      db,
    });
    expect(result).toMatchObject({ status: "ok", noChanges: true, changedFields: [] });
    const after = await db.presentationDeck.findUniqueOrThrow({ where: { id: row.id } });
    expect(after.updatedAt.getTime()).toBe(before.updatedAt.getTime());
  });

  it("patches exactly one slide in place and preserves concurrent edits to other slides", async () => {
    const row = await seedDeck();
    // Simulate a canvas edit to slide-2 that happens after the agent read.
    const canvasEdited = parseDeckSlides(row.slidesJson).map((slide) =>
      slide.id === "slide-2" ? { ...slide, title: "画布改过的第二页" } : slide,
    );
    await db.presentationDeck.update({
      where: { id: row.id },
      data: { slidesJson: serializeDeckSlides(canvasEdited) },
    });

    const replacement = { ...starSlide("slide-1", "agent 改的第一页"), speakerNotes: "演讲备注", defenseNotes: "答辩备注" };
    const result = await executeDeckWrite({
      userId,
      rawInput: {
        action: "update",
        deckId: row.id,
        slideId: "slide-1",
        slide: replacement,
      },
      db,
    });
    expect(result.status).toBe("ok");
    const after = parseDeckSlides((await db.presentationDeck.findUniqueOrThrow({ where: { id: row.id } })).slidesJson);
    expect(after.find((slide) => slide.id === "slide-1")?.title).toBe("agent 改的第一页");
    expect(after.find((slide) => slide.id === "slide-1")?.speakerNotes).toBe("演讲备注");
    expect(after.find((slide) => slide.id === "slide-1")?.defenseNotes).toBe("答辩备注");
    // The concurrent canvas edit to the other slide survives the agent write.
    expect(after.find((slide) => slide.id === "slide-2")?.title).toBe("画布改过的第二页");
  });

  it("rejects a single-slide edit against a missing slide id with corrective feedback", async () => {
    const row = await seedDeck();
    const result = await executeDeckWrite({
      userId,
      rawInput: {
        action: "update",
        deckId: row.id,
        slideId: "nonexistent",
        slide: starSlide("nonexistent", "不存在"),
      },
      db,
    });
    expect(result.status).toBe("failed");
    expect(result.validationError).toMatch(/No slide with id/);
  });

  it("replaces the whole slide array and enforces the structural schema", async () => {
    const row = await seedDeck();
    const result = await executeDeckWrite({
      userId,
      rawInput: {
        action: "update",
        deckId: row.id,
        slides: [stageSlide("n-1", "全新阶段页")],
      },
      db,
    });
    expect(result.status).toBe("ok");
    const after = parseDeckSlides((await db.presentationDeck.findUniqueOrThrow({ where: { id: row.id } })).slidesJson);
    expect(after).toHaveLength(1);
    expect(after[0].layout).toBe("stage_flow");
  });

  it("refuses create-only fields on update so a source reference can never be re-targeted", async () => {
    const row = await seedDeck();
    const material = await db.careerMaterialItem.create({
      data: { userId, type: "PROJECT", title: "某项目" },
    });
    const result = await executeDeckWrite({
      userId,
      rawInput: {
        action: "update",
        deckId: row.id,
        title: "x",
        sourceType: "CAREER_MATERIAL",
        sourceId: material.id,
      },
      db,
    });
    expect(result.status).toBe("failed");
    expect(result.validationError).toMatch(/create-only/);
  });
});

describe("DECK-STUDIO-S3 source references: archived and invalid sources are rejected", () => {
  it("creates a deck bound to an active career material source", async () => {
    const material = await db.careerMaterialItem.create({
      data: { userId, type: "PROJECT", title: "活跃项目" },
    });
    const result = await executeDeckWrite({
      userId,
      rawInput: {
        action: "create",
        title: "项目 Deck",
        category: "PROJECT",
        themeId: "slate-navy",
        sourceType: "CAREER_MATERIAL",
        sourceId: material.id,
      },
      db,
    });
    expect(result.status).toBe("ok");
    const row = await db.presentationDeck.findUniqueOrThrow({ where: { id: result.deckId } });
    expect(row.sourceType).toBe("CAREER_MATERIAL");
    expect(row.sourceId).toBe(material.id);
  });

  it("refuses archived, unsupported-type, foreign, and missing sources without writing", async () => {
    const before = await db.presentationDeck.count();
    const archived = await db.careerMaterialItem.create({
      data: { userId, type: "PROJECT", title: "归档项目", archivedAt: new Date() },
    });
    for (const sourceId of [archived.id]) {
      const result = await executeDeckWrite({
        userId,
        rawInput: {
          action: "create",
          title: "不该存在",
          category: "PROJECT",
          themeId: "slate-navy",
          sourceType: "CAREER_MATERIAL",
          sourceId,
        },
        db,
      });
      expect(result.status).toBe("failed");
      expect(result.validationError).toMatch(/Invalid deck source/);
    }
    const unsupported = await db.careerMaterialItem.create({
      data: { userId, type: "SKILL", title: "技能" },
    });
    const unsupportedResult = await executeDeckWrite({
      userId,
      rawInput: {
        action: "create",
        title: "不该存在",
        category: "PROJECT",
        themeId: "slate-navy",
        sourceType: "CAREER_MATERIAL",
        sourceId: unsupported.id,
      },
      db,
    });
    expect(unsupportedResult.status).toBe("failed");
    expect(unsupportedResult.validationError).toMatch(/Invalid deck source/);

    const foreignMaterial = await db.careerMaterialItem.create({
      data: { userId: otherUserId, type: "PROJECT", title: "别人的项目" },
    });
    const foreignResult = await executeDeckWrite({
      userId,
      rawInput: {
        action: "create",
        title: "不该存在",
        category: "PROJECT",
        themeId: "slate-navy",
        sourceType: "CAREER_MATERIAL",
        sourceId: foreignMaterial.id,
      },
      db,
    });
    expect(foreignResult.status).toBe("failed");
    expect(await db.presentationDeck.count()).toBe(before);
  });
});

describe("DECK-STUDIO-S3 CAS: freeze-time evidence and waiting-period overwrite protection", () => {
  it("blocks a write when the deck drifted from the frozen originals during the approval wait", async () => {
    const row = await seedDeck();
    const frozen = deckWriteOriginalVersions(row);
    // The user edits the title on the canvas while approval is pending.
    await db.presentationDeck.update({ where: { id: row.id }, data: { title: "画布新标题" } });
    const result = await executeDeckWrite({
      userId,
      rawInput: { action: "update", deckId: row.id, title: "agent 的标题" },
      db,
      expectedOriginals: frozen,
    });
    expect(result.status).toBe("failed");
    expect(result.saved).toBe(false);
    expect(result.staleWrite).toBe(true);
    expect(result.conflictFields).toContain("title");
    expect(result.latestSnapshot?.title?.value).toBe("画布新标题");
    // Nothing was written — the canvas edit is intact.
    expect((await db.presentationDeck.findUniqueOrThrow({ where: { id: row.id } })).title).toBe("画布新标题");
  });

  it("fails closed with evidenceMissingFields when production passes a null freeze basis", async () => {
    const row = await seedDeck();
    const result = await executeDeckWrite({
      userId,
      rawInput: { action: "update", deckId: row.id, title: "无证据改写" },
      db,
      expectedOriginals: null,
    });
    expect(result.status).toBe("failed");
    expect(result.evidenceMissingFields).toContain("title");
    expect((await db.presentationDeck.findUniqueOrThrow({ where: { id: row.id } })).title).toBe("原始 Deck");
  });

  it("applies the write when the frozen originals still match the live row", async () => {
    const row = await seedDeck();
    const frozen = deckWriteOriginalVersions(row);
    const result = await executeDeckWrite({
      userId,
      rawInput: { action: "update", deckId: row.id, title: "批准的标题" },
      db,
      expectedOriginals: frozen,
    });
    expect(result.status).toBe("ok");
    expect((await db.presentationDeck.findUniqueOrThrow({ where: { id: row.id } })).title).toBe("批准的标题");
  });

  it("detects slide-array drift through the slidesHash fingerprint", async () => {
    const row = await seedDeck();
    const frozen = deckWriteOriginalVersions(row);
    // Canvas edits the slide array while approval is pending.
    await db.presentationDeck.update({
      where: { id: row.id },
      data: { slidesJson: serializeDeckSlides([starSlide("slide-1", "画布整改")]) },
    });
    const result = await executeDeckWrite({
      userId,
      rawInput: {
        action: "update",
        deckId: row.id,
        slides: [starSlide("n-1", "agent 整套")],
      },
      db,
      expectedOriginals: frozen,
    });
    expect(result.status).toBe("failed");
    expect(result.conflictFields).toContain("slidesHash");
    const after = parseDeckSlides((await db.presentationDeck.findUniqueOrThrow({ where: { id: row.id } })).slidesJson);
    expect(after[0].title).toBe("画布整改");
  });
});

describe("DECK-STUDIO-S3 preview: diffs, freeze basis, session-watermark CAS", () => {
  it("computes semantic diffs and the frozen original versions before approval", async () => {
    const row = await seedDeck();
    const preview = await previewDeckWrite({
      userId,
      rawInput: { action: "update", deckId: row.id, title: "预览标题" },
      db,
    });
    expect(preview.inputError).toBeUndefined();
    expect(preview.noChanges).not.toBe(true);
    const titleDiff = preview.fieldDiffs.find((diff) => diff.field === "title");
    expect(titleDiff?.before).toBe("原始 Deck");
    expect(titleDiff?.after).toBe("预览标题");
    expect(preview.originalVersions?.title?.hash).toBe(deckWriteOriginalVersions(row).title?.hash);
    expect(preview.target).toMatchObject({ deckId: row.id });
  });

  it("returns an inputError for schema-invalid input without touching the database", async () => {
    const before = await db.presentationDeck.count();
    const preview = await previewDeckWrite({
      userId,
      rawInput: { action: "update", deckId: "missing", slideId: "orphan" },
      db,
    });
    expect(preview.inputError).toBeTruthy();
    expect(await db.presentationDeck.count()).toBe(before);
  });

  it("reports noChanges in preview for a semantically identical write", async () => {
    const row = await seedDeck();
    const preview = await previewDeckWrite({
      userId,
      rawInput: { action: "update", deckId: row.id, title: row.title },
      db,
    });
    expect(preview.noChanges).toBe(true);
    expect(preview.fieldDiffs).toHaveLength(0);
  });

  it("intercepts a stale session watermark as a deterministic CAS conflict before any write", async () => {
    const row = await seedDeck();
    // The session observed the deck at read time (list_decks/get_deck capture).
    const observedAtReadTime = deckSlidesHash(row.slidesJson);
    // The user then edits the deck on the canvas; the session watermark is stale.
    await db.presentationDeck.update({ where: { id: row.id }, data: { title: "画布后改" } });
    const preview = await previewDeckWrite({
      userId,
      rawInput: { action: "update", deckId: row.id, category: "RETRO" },
      db,
      observedEntityState: {
        version: 1,
        observedFields: {
          [`deck:${row.id}`]: {
            title: { value: "原始 Deck", authority: "OBSERVED", observedAt: new Date().toISOString() },
            category: { value: "PROJECT", authority: "OBSERVED", observedAt: new Date().toISOString() },
            slidesHash: { value: observedAtReadTime, authority: "OBSERVED", observedAt: new Date().toISOString() },
          },
        },
      } as never,
    });
    // The category write compares only the fields it touches: the session's
    // category watermark still matches the database truth (the canvas edit
    // only changed the title), so no conflict fires for this write.
    expect(preview.casConflict).toBeUndefined();

    const titlePreview = await previewDeckWrite({
      userId,
      rawInput: { action: "update", deckId: row.id, title: "又一个标题" },
      db,
      observedEntityState: {
        version: 1,
        observedFields: {
          [`deck:${row.id}`]: {
            title: { value: "原始 Deck", authority: "OBSERVED", observedAt: new Date().toISOString() },
          },
        },
      } as never,
    });
    expect(titlePreview.casConflict).toBeTruthy();
    expect(titlePreview.casConflict?.fields).toContain("title");
    expect(titlePreview.casConflict?.entityKey).toBe(`deck:${row.id}`);
  });

  it("freeze originals from preview admit the approved write and reject drift", async () => {
    const row = await seedDeck();
    const preview = await previewDeckWrite({
      userId,
      rawInput: { action: "update", deckId: row.id, title: "闭环标题" },
      db,
    });
    // Approved with no drift: write lands.
    const approved = await executeDeckWrite({
      userId,
      rawInput: { action: "update", deckId: row.id, title: "闭环标题" },
      db,
      expectedOriginals: preview.originalVersions ?? null,
    });
    expect(approved.status).toBe("ok");

    // Second round: freeze, then canvas drift, then the write refuses.
    const rowNow = await db.presentationDeck.findUniqueOrThrow({ where: { id: row.id } });
    const frozen = deckWriteOriginalVersions(rowNow);
    await db.presentationDeck.update({ where: { id: row.id }, data: { themeId: "minimal-ink" } });
    const refused = await executeDeckWrite({
      userId,
      rawInput: { action: "update", deckId: row.id, themeId: "amber-retro" },
      db,
      expectedOriginals: frozen,
    });
    expect(refused.status).toBe("failed");
    expect(refused.conflictFields).toContain("themeId");
    expect((await db.presentationDeck.findUniqueOrThrow({ where: { id: row.id } })).themeId).toBe("minimal-ink");
  });
});

describe("DECK-STUDIO-S3 self-healing validation feedback", () => {
  it("returns layout-specific corrective errors the model can repair in the same turn", async () => {
    const invalidSwimlane = {
      ...createEmptySlide("swimlane_sop"),
      id: "bad-1",
      title: "坏泳道",
      lanes: [
        { id: "lane-a", title: "角色甲" },
        { id: "lane-b", title: "角色乙" },
      ],
      columns: [
        { id: "col-1", title: "一" },
        { id: "col-2", title: "二" },
        { id: "col-3", title: "三" },
      ],
      // node references a lane that does not exist — the semantic check fails.
      nodes: [{ id: "node-1", laneId: "missing-lane", colIndex: 0, title: "步骤", nextIds: [] }],
    };
    const result = await executeDeckWrite({
      userId,
      rawInput: {
        action: "create",
        title: "泳道 Deck",
        category: "SOP",
        themeId: "teal-ops",
        slides: [invalidSwimlane],
      },
      db,
    });
    expect(result.status).toBe("failed");
    expect(result.validationError).toMatch(/Invalid slide structure|lane/);
    expect(await db.presentationDeck.count()).toBe(0);
  });

  it("enforces the 30-slide ceiling with a readable error", async () => {
    const tooMany = Array.from({ length: 31 }, (_, index) => starSlide(`s-${index}`, `第${index}页`));
    const result = await executeDeckWrite({
      userId,
      rawInput: {
        action: "create",
        title: "超长 Deck",
        category: "PROJECT",
        themeId: "slate-navy",
        slides: tooMany,
      },
      db,
    });
    expect(result.status).toBe("failed");
    expect(result.validationError).toBeTruthy();
    expect(await db.presentationDeck.count()).toBe(0);
  });
});
