import "server-only";

import JSZip from "jszip";
import PptxGenJS from "pptxgenjs";
import { buildSlideScene, type DeckSceneCopy, type LayoutScene, type SceneColorRole } from "./layout";
import { pptHex, type DeckTheme } from "./themes";
import type { DeckSlide } from "./schema";

const PX_PER_INCH = 96;
const PPT_WIDTH_IN = 13.333;
const PPT_HEIGHT_IN = 7.5;
const LATIN_FONT = "Segoe UI";
const EAST_ASIAN_FONT = "Microsoft YaHei";

function inch(px: number): number {
  return Math.round((px / PX_PER_INCH) * 10000) / 10000;
}

function color(theme: DeckTheme, role: SceneColorRole): string {
  if (role === "transparent") return "FFFFFF";
  return pptHex(theme.colors[role] ?? theme.colors.text);
}

function fillOptions(theme: DeckTheme, role: SceneColorRole) {
  if (role === "transparent") return { color: "FFFFFF", transparency: 100 };
  return { color: color(theme, role), transparency: 0 };
}

function lineOptions(theme: DeckTheme, role: SceneColorRole, width = 1) {
  if (role === "transparent") return undefined;
  return { color: color(theme, role), width };
}

function shapeType(pptx: PptxGenJS, kind: string): string {
  if (kind === "roundRect") return pptx.ShapeType.roundRect;
  if (kind === "diamond") return pptx.ShapeType.diamond;
  if (kind === "ellipse") return pptx.ShapeType.ellipse;
  return pptx.ShapeType.rect;
}

function addSceneShape(pptx: PptxGenJS, slide: PptxGenJS.Slide, sceneShape: LayoutScene["shapes"][number], theme: DeckTheme): void {
  slide.addShape(shapeType(pptx, sceneShape.kind) as PptxGenJS.SHAPE_NAME, {
    x: inch(sceneShape.box.x),
    y: inch(sceneShape.box.y),
    w: inch(sceneShape.box.w),
    h: inch(sceneShape.box.h),
    fill: fillOptions(theme, sceneShape.fillRole),
    line: lineOptions(theme, sceneShape.lineRole, sceneShape.lineWidth ?? 1),
  });
}

function addSceneConnector(slide: PptxGenJS.Slide, connector: LayoutScene["connectors"][number], theme: DeckTheme): void {
  const start = connector.points[0];
  const end = connector.points[connector.points.length - 1];
  if (!start || !end) return;
  const x = Math.min(start.x, end.x);
  const y = Math.min(start.y, end.y);
  const w = Math.abs(end.x - start.x);
  const h = Math.abs(end.y - start.y);
  slide.addShape("line" as PptxGenJS.SHAPE_NAME, {
    x: inch(x),
    y: inch(y),
    w: inch(w),
    h: inch(h),
    flipH: end.x < start.x,
    flipV: end.y < start.y,
    line: {
      color: color(theme, connector.colorRole),
      width: connector.width,
      dashType: connector.dashed ? "dash" : "solid",
      endArrowType: connector.arrowEnd ? "triangle" : "none",
    },
  });
}

function addSceneText(slide: PptxGenJS.Slide, text: LayoutScene["texts"][number], theme: DeckTheme): void {
  slide.addText(text.text, {
    x: inch(text.box.x),
    y: inch(text.box.y),
    w: inch(text.box.w),
    h: inch(text.box.h),
    fontFace: LATIN_FONT,
    fontSize: Math.max(6, Math.round(text.fontSize * 0.75 * 10) / 10),
    bold: text.fontWeight === "bold",
    color: color(theme, text.colorRole),
    align: text.align,
    valign: text.valign,
    margin: 0,
    fit: "shrink",
    breakLine: false,
    wrap: true,
  });
}

function removeFirstElement(xml: string, openTag: string, closeTag: string): string {
  const start = xml.indexOf(openTag);
  if (start < 0) return xml;
  const close = xml.indexOf(closeTag, start + openTag.length);
  if (close < 0) return xml;
  return xml.slice(0, start) + xml.slice(close + closeTag.length);
}

function mapShapeElements(xml: string, transform: (block: string) => string): string {
  let out = "";
  let cursor = 0;
  while (cursor < xml.length) {
    const start = xml.indexOf("<p:sp>", cursor);
    if (start < 0) break;
    const close = xml.indexOf("</p:sp>", start + "<p:sp>".length);
    if (close < 0) break;
    const end = close + "</p:sp>".length;
    out += xml.slice(cursor, start) + transform(xml.slice(start, end));
    cursor = end;
  }
  return out + xml.slice(cursor);
}

export function patchConnectorXml(xml: string): string {
  return mapShapeElements(xml, (block) => {
    if (!block.includes('<a:prstGeom prst="line">')) return block;
    return removeFirstElement(block, "<p:txBody>", "</p:txBody>")
      .replace(/^<p:sp>/, "<p:cxnSp>")
      .replace(/<\/p:sp>$/, "</p:cxnSp>")
      .replace("<p:nvSpPr>", "<p:nvCxnSpPr>")
      .replace("</p:nvSpPr>", "</p:nvCxnSpPr>")
      .replace("<p:cNvSpPr/>", "<p:cNvCxnSpPr/>")
      .replace(/<p:cNvSpPr>([\s\S]*?)<\/p:cNvSpPr>/, "<p:cNvCxnSpPr>$1</p:cNvCxnSpPr>");
  });
}

export function patchFontXml(xml: string): string {
  return xml.replace(
    /(<a:latin typeface="Segoe UI"[^>]*\/>)(?:<a:ea\b[^>]*\/>)?(?:<a:cs\b[^>]*\/>)?/g,
    (_match, latin: string) =>
      `${latin}<a:ea typeface="${EAST_ASIAN_FONT}"/><a:cs typeface="${EAST_ASIAN_FONT}"/>`,
  );
}

async function patchPptxPackage(buffer: Buffer): Promise<Buffer> {
  const zip = await JSZip.loadAsync(buffer);
  const names = Object.keys(zip.files).filter((name) =>
    /^ppt\/(slides|notesSlides)\/(slide|notesSlide)\d+\.xml$/.test(name),
  );
  for (const name of names) {
    const file = zip.file(name);
    if (!file) continue;
    const xml = await file.async("string");
    zip.file(name, patchFontXml(patchConnectorXml(xml)));
  }
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

function speakerNotesFor(slide: DeckSlide, labels: { speakerNotes: string; defenseNotes: string }): string {
  const sections: string[] = [];
  if (slide.speakerNotes.trim()) sections.push(`${labels.speakerNotes}\n${slide.speakerNotes.trim()}`);
  if (slide.defenseNotes.trim()) sections.push(`${labels.defenseNotes}\n${slide.defenseNotes.trim()}`);
  return sections.join("\n\n");
}

export async function exportDeckToPptx(input: {
  title: string;
  slides: DeckSlide[];
  theme: DeckTheme;
  copy: DeckSceneCopy;
  notesLabels: { speakerNotes: string; defenseNotes: string };
}): Promise<Buffer> {
  const pptx = new PptxGenJS();
  pptx.author = "Vocatrya";
  pptx.company = "Vocatrya";
  pptx.subject = input.title;
  pptx.title = input.title;
  pptx.defineLayout({ name: "VOCATRYA_WIDE", width: PPT_WIDTH_IN, height: PPT_HEIGHT_IN });
  pptx.layout = "VOCATRYA_WIDE";
  pptx.theme = {
    headFontFace: LATIN_FONT,
    bodyFontFace: LATIN_FONT,
  };

  input.slides.forEach((deckSlide, index) => {
    const scene = buildSlideScene(deckSlide, input.theme, input.copy, index + 1, input.slides.length);
    const slide = pptx.addSlide();
    slide.background = { color: pptHex(input.theme.colors.pageBackground) };
    scene.shapes.forEach((shape) => addSceneShape(pptx, slide, shape, input.theme));
    scene.connectors.forEach((connector) => addSceneConnector(slide, connector, input.theme));
    scene.texts.forEach((text) => addSceneText(slide, text, input.theme));
    const notes = speakerNotesFor(deckSlide, input.notesLabels);
    if (notes) slide.addNotes(notes);
  });

  const raw = (await pptx.write({ outputType: "nodebuffer" })) as Buffer;
  return patchPptxPackage(Buffer.from(raw));
}
