// @vitest-environment node
import { describe, expect, it } from "vitest";
import JSZip from "jszip";
import { createDeckSceneCopy } from "@/lib/decks/layout";
import { exportDeckToPdf } from "@/lib/decks/pdf";
import { exportDeckToPptx } from "@/lib/decks/pptx";
import { createEmptySlide, type DeckLayoutId, type DeckSlide } from "@/lib/decks/schema";
import { getDeckTheme } from "@/lib/decks/themes";

const layouts: DeckLayoutId[] = [
  "star_overview",
  "stage_flow",
  "swimlane_sop",
  "decision_tree",
  "retro_compare",
];

function exportSlides(): DeckSlide[] {
  return layouts.map((layout, index) => {
    const slide = createEmptySlide(layout, `export-${layout}`);
    slide.title = `导出回归 ${index + 1}`;
    slide.takeaway = "中文与 Latin 混排 regression";
    slide.speakerNotes = `speaker notes ${index + 1}`;
    slide.defenseNotes = `defense notes ${index + 1}`;
    return slide;
  });
}

function copy() {
  return createDeckSceneCopy((key) => key);
}

describe("Deck PPTX export", () => {
  it("writes a native editable wide PPTX with CJK font fallback, connectors and speaker notes", async () => {
    const slides = exportSlides();
    const buffer = await exportDeckToPptx({
      title: "导出回归",
      slides,
      theme: getDeckTheme("slate-navy"),
      copy: copy(),
      notesLabels: { speakerNotes: "Speaker", defenseNotes: "Defense" },
    });
    expect(buffer.subarray(0, 2).toString()).toBe("PK");
    const zip = await JSZip.loadAsync(buffer);
    const presentation = await zip.file("ppt/presentation.xml")?.async("string");
    expect(presentation).toBeTruthy();
    expect(presentation).toContain("p:sldSz");
    expect(presentation).toMatch(/cx="1219\d+"/);
    expect(presentation).toMatch(/cy="6858000"/);

    const slideNames = Object.keys(zip.files).filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name));
    expect(slideNames).toHaveLength(5);
    for (const name of slideNames) {
      const xml = await zip.file(name)?.async("string");
      expect(xml, name).toBeTruthy();
      expect(xml).toContain("<p:sp>");
      expect(xml).toContain("<p:cxnSp>");
      expect(xml).toContain("<a:latin typeface=\"Segoe UI\"");
      expect(xml).toContain("<a:ea typeface=\"Microsoft YaHei\"");
      expect(xml).not.toContain("<a:blip");
    }

    const notes = await zip.file("ppt/notesSlides/notesSlide1.xml")?.async("string");
    expect(notes).toBeTruthy();
    expect(notes).toContain("speaker notes 1");
    expect(notes).toContain("defense notes 1");
  }, 30000);
});

describe("Deck PDF export", () => {
  it("renders an offline vector PDF with the bundled subset CJK font", async () => {
    const buffer = await exportDeckToPdf({
      title: "离线 PDF",
      slides: exportSlides().slice(0, 2),
      theme: getDeckTheme("teal-ops"),
      copy: copy(),
    });
    expect(buffer.subarray(0, 5).toString()).toBe("%PDF-");
    // The embedded font is subset per document. A regression that embeds the
    // full CJK font or rasterizes slides should make this order-of-magnitude
    // budget fail long before the file becomes distribution-hostile.
    expect(buffer.length).toBeLessThan(1024 * 1024);
    expect(buffer.includes("/ToUnicode")).toBe(true);
    expect(buffer.includes("/FontFile2")).toBe(true);
    expect(buffer.includes("/CIDFontType2")).toBe(true);
  }, 30000);
});
