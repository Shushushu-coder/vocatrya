import JSZip from "jszip";
import { describe, expect, it } from "vitest";
import { createDeckSceneCopy } from "./layout";
import { exportDeckToPptx, patchConnectorXml, patchFontXml } from "./pptx";
import { DECK_LAYOUT_IDS, createEmptySlide, type DeckSlide } from "./schema";
import { getDeckTheme } from "./themes";

function parseErrors(xml: string): string | null {
  const doc = new DOMParser().parseFromString(xml, "application/xml");
  const error = doc.getElementsByTagName("parsererror")[0];
  return error ? error.textContent ?? "parsererror" : null;
}

const wrap = (fragment: string) =>
  `<root xmlns:p="urn:p" xmlns:a="urn:a">${fragment}</root>`;

function count(xml: string, pattern: RegExp): number {
  return xml.match(pattern)?.length ?? 0;
}

const SHAPE = (id: number, geom: string, extra = "") =>
  `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="Shape ${id}"></p:cNvPr><p:cNvSpPr/><p:nvPr></p:nvPr></p:nvSpPr>` +
  `<p:spPr><a:prstGeom prst="${geom}"><a:avLst></a:avLst></a:prstGeom></p:spPr>${extra}</p:sp>`;

describe("patchConnectorXml", () => {
  it("converts only the line shape and never spans preceding sibling shapes", () => {
    const xml = `<p:spTree>${SHAPE(2, "roundRect")}${SHAPE(3, "rect")}${SHAPE(4, "line")}</p:spTree>`;
    const out = patchConnectorXml(xml);
    expect(parseErrors(wrap(out))).toBeNull();
    expect(count(out, /<p:sp>/g)).toBe(2);
    expect(count(out, /<p:cxnSp>/g)).toBe(1);
    expect(out).toContain('<p:cxnSp><p:nvCxnSpPr><p:cNvPr id="4"');
    expect(out).toContain('<p:sp><p:nvSpPr><p:cNvPr id="2"');
  });

  it("drops a text body from converted connectors", () => {
    const out = patchConnectorXml(SHAPE(5, "line", "<p:txBody><a:bodyPr/><a:p/></p:txBody>"));
    expect(out).not.toContain("txBody");
    expect(parseErrors(wrap(out))).toBeNull();
  });
});

describe("patchFontXml", () => {
  it("replaces existing ea/cs siblings instead of duplicating them, idempotently", () => {
    const rPr =
      '<a:rPr><a:latin typeface="Segoe UI" pitchFamily="34" charset="0"/>' +
      '<a:ea typeface="Segoe UI" pitchFamily="34" charset="-122"/>' +
      '<a:cs typeface="Segoe UI" pitchFamily="34" charset="-120"/></a:rPr>';
    const once = patchFontXml(rPr);
    expect(count(once, /<a:ea\b/g)).toBe(1);
    expect(count(once, /<a:cs\b/g)).toBe(1);
    expect(once).toContain('<a:ea typeface="Microsoft YaHei"/>');
    expect(patchFontXml(once)).toBe(once);
  });

  it("adds ea/cs when PptxGenJS emitted latin only", () => {
    const out = patchFontXml('<a:rPr><a:latin typeface="Segoe UI"/></a:rPr>');
    expect(out).toBe(
      '<a:rPr><a:latin typeface="Segoe UI"/><a:ea typeface="Microsoft YaHei"/><a:cs typeface="Microsoft YaHei"/></a:rPr>',
    );
  });
});

describe("exportDeckToPptx", () => {
  it("emits well-formed slide XML with connectors and a single ea/cs pair per run", async () => {
    const slides: DeckSlide[] = DECK_LAYOUT_IDS.map((layout, index) => ({
      ...createEmptySlide(layout, `slide-${index}`),
      title: `第${index + 1}页：项目汇报`,
      takeaway: "关键结论：交付提速",
      speakerNotes: "讲解备注",
    }));
    const buffer = await exportDeckToPptx({
      title: "验收 Deck",
      slides,
      theme: getDeckTheme(null),
      copy: createDeckSceneCopy((key) => key),
      notesLabels: { speakerNotes: "讲稿", defenseNotes: "答辩" },
    });

    const zip = await JSZip.loadAsync(buffer);
    const slideNames = Object.keys(zip.files).filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name));
    expect(slideNames).toHaveLength(slides.length);

    let connectors = 0;
    for (const name of slideNames) {
      const xml = await zip.file(name)!.async("string");
      expect(parseErrors(xml), name).toBeNull();
      expect(count(xml, /<p:cxnSp>/g)).toBe(count(xml, /<\/p:cxnSp>/g));
      expect(count(xml, /<a:prstGeom prst="line">/g)).toBe(count(xml, /<p:cxnSp>/g));
      connectors += count(xml, /<p:cxnSp>/g);
      for (const rPr of xml.match(/<a:rPr\b[\s\S]*?<\/a:rPr>/g) ?? []) {
        expect(count(rPr, /<a:ea\b/g), name).toBeLessThanOrEqual(1);
        expect(count(rPr, /<a:cs\b/g), name).toBeLessThanOrEqual(1);
      }
    }
    expect(connectors).toBeGreaterThan(0);
  });
});
