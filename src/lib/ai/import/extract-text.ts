// Text extraction from PDF and DOCX resume uploads

import { inflateRawSync } from "node:zlib";
import { APP_CONSTANTS } from "@/lib/constants";

// Magic bytes for file-type sniffing (Buffer — server-only, not in constants.ts)
export const PDF_MAGIC = Buffer.from([0x25, 0x50, 0x44, 0x46]); // %PDF
export const ZIP_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]); // PK local file header

export type ExtractedText = {
  text: string;
  truncated: boolean;
};

export type ExtractionError =
  | { code: "UNSUPPORTED_FORMAT"; message: string }
  | { code: "NO_TEXT"; message: string }
  | { code: "DECOMPRESSION_BOMB"; message: string }
  | { code: "ENCRYPTED"; message: string }
  | { code: "EXTRACTION_FAILED"; message: string };

export type ExtractionResult =
  | { success: true; data: ExtractedText }
  | { success: false; error: ExtractionError };

const CONTROL_CHARS_PATTERN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\ufeff\u200b-\u200d]/g;
const STANDALONE_PAGE_NUMBER_PATTERN =
  /^(?:[-—–\s]+\d{1,4}\s*(?:\/\s*\d{1,4})?[-—–\s]+|page\s+\d+(?:\s*(?:of|\/)\s*\d+)?|第\s*\d+\s*页(?:\s*共\s*\d+\s*页)?)$/i;
const MAX_XML_ENTRY_BYTES = 20 * 1024 * 1024;

export function sniffFileType(buf: Buffer): "pdf" | "docx" | null {
  if (buf.subarray(0, 4).equals(PDF_MAGIC)) return "pdf";
  if (buf.subarray(0, 4).equals(ZIP_MAGIC)) return "docx";
  return null;
}

// Career attachments accept images and PDFs. Kept separate from sniffFileType
// so resume uploads stay pdf/docx-only.
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);

export function sniffAttachmentFileType(buf: Buffer): "png" | "jpg" | "pdf" | null {
  if (buf.subarray(0, 4).equals(PDF_MAGIC)) return "pdf";
  if (buf.subarray(0, 4).equals(PNG_MAGIC)) return "png";
  if (buf.subarray(0, 3).equals(JPEG_MAGIC)) return "jpg";
  return null;
}

// Parse ZIP Central Directory to sum uncompressed sizes and count entries
export function preflightZip(buf: Buffer): { entries: number; uncompressedBytes: number } {
  const EOCD_SIG = 0x06054b50;
  const CD_SIG = 0x02014b50;

  let eocdOffset = -1;
  const searchStart = Math.max(0, buf.length - 22 - 65535);
  for (let i = buf.length - 22; i >= searchStart; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) throw new Error("Not a valid ZIP archive");

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  if (cdOffset >= buf.length) throw new Error("Not a valid ZIP archive");

  let offset = cdOffset;
  let uncompressedBytes = 0;
  let entries = 0;

  while (entries < totalEntries && offset + 46 <= buf.length) {
    if (buf.readUInt32LE(offset) !== CD_SIG) break;
    uncompressedBytes += buf.readUInt32LE(offset + 24);
    const filenameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    entries++;
    offset += 46 + filenameLen + extraLen + commentLen;
  }

  return { entries, uncompressedBytes };
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
    })
    .replace(/&#(\d+);/g, (_, dec: string) => {
      const cp = Number.parseInt(dec, 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
    });
}

function cleanResumeText(raw: string, options: { stripPageNumbers?: boolean } = {}): string {
  const normalized = raw
    .replace(/\r\n?/g, "\n")
    .replace(/\u00a0/g, " ")
    .replace(CONTROL_CHARS_PATTERN, "");

  const lines = normalized.split("\n").map((line) => line.replace(/[ \t]+/g, " ").trim());
  const filtered = options.stripPageNumbers
    ? lines.filter((line) => !line || !STANDALONE_PAGE_NUMBER_PATTERN.test(line))
    : lines;

  return filtered
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function stripTagsToSingleLine(htmlFragment: string): string {
  const text = htmlFragment
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/<\/(?:p|div|li|h[1-6])>/gi, " ")
    .replace(/<[^>]+>/g, "");
  return decodeHtmlEntities(text)
    .replace(CONTROL_CHARS_PATTERN, "")
    .replace(/\u00a0/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Deterministic zero-dependency HTML -> structured resume text converter.
 * Preserves table row grouping (cells joined with " | "), list items, and
 * heading/paragraph breaks so Chinese table-layout DOCX resumes keep reading order.
 */
export function htmlToStructuredResumeText(html: string): string {
  // Collapse table rows into clean pipe-delimited lines first.
  const withTables = html.replace(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi, (_, rowHtml: string) => {
    const cells: string[] = [];
    const cellRegex = /<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi;
    let match: RegExpExecArray | null;
    while ((match = cellRegex.exec(rowHtml)) !== null) {
      const cellText = stripTagsToSingleLine(match[1]);
      if (cellText) cells.push(cellText);
    }
    return cells.length > 0 ? `\n${cells.join(" | ")}\n` : "\n";
  });

  const blockFormatted = withTables
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:h[1-6]|p|div|li|section|article|header|footer|table)>/gi, "\n")
    .replace(/<(?:h[1-6]|ul|ol|table)\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, "");

  return cleanResumeText(decodeHtmlEntities(blockFormatted));
}

function readZipEntryText(buf: Buffer, targetName: string): string | null {
  const EOCD_SIG = 0x06054b50;
  const CD_SIG = 0x02014b50;
  const LFH_SIG = 0x04034b50;

  let eocdOffset = -1;
  const searchStart = Math.max(0, buf.length - 22 - 65535);
  for (let i = buf.length - 22; i >= searchStart; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) return null;

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  if (cdOffset >= buf.length) return null;

  let offset = cdOffset;
  for (let entry = 0; entry < totalEntries && offset + 46 <= buf.length; entry++) {
    if (buf.readUInt32LE(offset) !== CD_SIG) break;
    const compressionMethod = buf.readUInt16LE(offset + 10);
    const compressedSize = buf.readUInt32LE(offset + 20);
    const uncompressedSize = buf.readUInt32LE(offset + 24);
    const filenameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const localHeaderOffset = buf.readUInt32LE(offset + 42);
    const nameEnd = offset + 46 + filenameLen;
    if (nameEnd > buf.length) break;
    const filename = buf.subarray(offset + 46, nameEnd).toString("utf8");
    offset = nameEnd + extraLen + commentLen;

    if (filename !== targetName) continue;
    if (uncompressedSize > MAX_XML_ENTRY_BYTES) return null;
    if (localHeaderOffset + 30 > buf.length) return null;
    if (buf.readUInt32LE(localHeaderOffset) !== LFH_SIG) return null;

    const lfhNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const lfhExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lfhNameLen + lfhExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buf.length) return null;

    const rawSlice = buf.subarray(dataStart, dataEnd);
    if (compressionMethod === 0) {
      return rawSlice.toString("utf8");
    }
    if (compressionMethod === 8) {
      return inflateRawSync(rawSlice, { maxOutputLength: MAX_XML_ENTRY_BYTES }).toString("utf8");
    }
    return null;
  }
  return null;
}

type DocxTextboxPosition = {
  horizontalRelativeFrom: string | null;
  verticalRelativeFrom: string | null;
  horizontalOffset: number | null;
  verticalOffset: number | null;
  usesAlign: boolean;
};

type DocxTextbox = {
  id: number;
  xmlIndex: number;
  contentXml: string;
  position: DocxTextboxPosition | null;
};

type AlternateContentSpan = {
  start: number;
  end: number;
  choice: { start: number; end: number } | null;
  fallback: { start: number; end: number } | null;
};

function alternateContentSpans(xml: string): AlternateContentSpan[] {
  const spans: AlternateContentSpan[] = [];
  const alternateRegex = /<mc:AlternateContent\b[^>]*>[\s\S]*?<\/mc:AlternateContent>/gi;
  const branchRange = (block: string, blockStart: number, tag: string) => {
    const open = new RegExp(`<${tag}\\b[^>]*>`, "i").exec(block);
    if (!open) return null;
    const close = block.indexOf(`</${tag}>`, open.index + open[0].length);
    if (close < 0) return null;
    return {
      start: blockStart + open.index + open[0].length,
      end: blockStart + close,
    };
  };
  for (const match of xml.matchAll(alternateRegex)) {
    if (match.index === undefined) continue;
    spans.push({
      start: match.index,
      end: match.index + match[0].length,
      choice: branchRange(match[0], match.index, "mc:Choice"),
      fallback: branchRange(match[0], match.index, "mc:Fallback"),
    });
  }
  return spans;
}

function parsePositionAxis(fragment: string, axis: "H" | "V") {
  const axisMatch = new RegExp(`<wp:position${axis}\\b([^>]*)>([\\s\\S]*?)<\\/wp:position${axis}>`, "i").exec(fragment);
  if (!axisMatch) return null;
  const relativeFrom = /\brelativeFrom\s*=\s*["']([^"']+)["']/i.exec(axisMatch[1])?.[1] ?? null;
  const body = axisMatch[2];
  const offsetMatch = /<wp:posOffset\b[^>]*>\s*([+-]?\d+)\s*<\/wp:posOffset>/i.exec(body);
  return {
    relativeFrom,
    usesAlign: /<wp:align\b/i.test(body),
    offset: offsetMatch ? Number.parseInt(offsetMatch[1], 10) : null,
  };
}

type DocxAnchor = {
  start: number;
  end: number;
  position: DocxTextboxPosition;
};

/** Parse drawing anchors once so many textboxes cannot make scanning quadratic. */
function extractDocxAnchors(xml: string): DocxAnchor[] {
  const anchors: DocxAnchor[] = [];
  const anchorRegex = /<wp:anchor\b[^>]*>[\s\S]*?<\/wp:anchor>/gi;
  for (const match of xml.matchAll(anchorRegex)) {
    if (match.index === undefined) continue;
    const horizontal = parsePositionAxis(match[0], "H");
    const vertical = parsePositionAxis(match[0], "V");
    anchors.push({
      start: match.index,
      end: match.index + match[0].length,
      position: {
        horizontalRelativeFrom: horizontal?.relativeFrom ?? null,
        verticalRelativeFrom: vertical?.relativeFrom ?? null,
        horizontalOffset: horizontal?.offset ?? null,
        verticalOffset: vertical?.offset ?? null,
        usesAlign: Boolean(horizontal?.usesAlign || vertical?.usesAlign),
      },
    });
  }
  return anchors;
}

function enclosingAnchor(anchors: DocxAnchor[], xmlIndex: number): DocxAnchor | null {
  let low = 0;
  let high = anchors.length - 1;
  let nearestBefore: DocxAnchor | null = null;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const anchor = anchors[middle];
    if (anchor.start <= xmlIndex) {
      nearestBefore = anchor;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return nearestBefore && xmlIndex < nearestBefore.end ? nearestBefore : null;
}

/**
 * Collect logical floating textboxes. `mc:AlternateContent` commonly stores a
 * modern WPS `<mc:Choice>` and a legacy VML `<mc:Fallback>` copy of the SAME
 * box; consuming both duplicates the header. Pair them by order and prefer
 * Choice, while independent boxes at different positions remain independent.
 */
function collectLogicalDocxTextboxes(xml: string): DocxTextbox[] {
  const spans = alternateContentSpans(xml);
  const anchors = extractDocxAnchors(xml);
  type RawBox = {
    id: number;
    xmlIndex: number;
    contentXml: string;
    alternateIndex: number;
    branch: "choice" | "fallback" | "direct";
  };
  const rawBoxes: RawBox[] = [];
  const boxRegex = /<([A-Za-z][\w.-]*):txbxContent\b[^>]*>([\s\S]*?)<\/\1:txbxContent>/gi;
  let id = 0;
  for (const match of xml.matchAll(boxRegex)) {
    if (match.index === undefined) continue;
    let alternateIndex = -1;
    let branch: RawBox["branch"] = "direct";
    for (const [index, span] of spans.entries()) {
      if (match.index < span.start || match.index >= span.end) continue;
      alternateIndex = index;
      if (span.choice && match.index >= span.choice.start && match.index < span.choice.end) branch = "choice";
      else if (span.fallback && match.index >= span.fallback.start && match.index < span.fallback.end) branch = "fallback";
      break;
    }
    rawBoxes.push({
      id: id++,
      xmlIndex: match.index,
      contentXml: match[2],
      alternateIndex,
      branch,
    });
  }

  const logical: RawBox[] = [];
  for (const [alternateIndex] of spans.entries()) {
    const choices = rawBoxes
      .filter((box) => box.alternateIndex === alternateIndex && box.branch === "choice")
      .sort((a, b) => a.xmlIndex - b.xmlIndex);
    const fallbacks = rawBoxes
      .filter((box) => box.alternateIndex === alternateIndex && box.branch === "fallback")
      .sort((a, b) => a.xmlIndex - b.xmlIndex);
    const count = Math.max(choices.length, fallbacks.length);
    for (let index = 0; index < count; index++) {
      const chosen = choices[index] ?? fallbacks[index];
      if (chosen) logical.push(chosen);
    }
  }
  logical.push(...rawBoxes.filter((box) => box.alternateIndex < 0));

  return logical
    .sort((a, b) => a.xmlIndex - b.xmlIndex)
    .map((box) => ({
      id: box.id,
      xmlIndex: box.xmlIndex,
      contentXml: box.contentXml,
      position: enclosingAnchor(anchors, box.xmlIndex)?.position ?? null,
    }));
}

function extractDocxTextboxLines(contentXml: string): string[] {
  const lines: string[] = [];
  const paragraphRegex = /<([A-Za-z][\w.-]*):p\b[^>]*>([\s\S]*?)<\/\1:p>/gi;
  for (const paragraph of contentXml.matchAll(paragraphRegex)) {
    const runs: string[] = [];
    const textRegex = /<([A-Za-z][\w.-]*):t\b[^>]*>([\s\S]*?)<\/\1:t>/gi;
    for (const text of paragraph[2].matchAll(textRegex)) {
      runs.push(decodeHtmlEntities(text[2]));
    }
    const line = cleanResumeText(runs.join(""));
    if (line) lines.push(line);
  }
  return lines;
}

const DOCX_SECTION_HEADING_LINE = /^(?:教育(?:经历|背景)?|工作(?:经历|经验)?|实习(?:经历|经验)?|项目(?:经历|经验)?|科研(?:经历)?|论文(?:发表)?|出版(?:物|作品)?|奖项?|荣誉|技能(?:特长)?|专业技能|证书|自我评价|education(?:\s+background)?|work\s+experience|employment|internship(?:\s+experience)?|projects?(?:\s+experience)?|research(?:\s+experience)?|publications?|awards?|skills?|summary)$/i;
const DOCX_BASIC_INFO_HINT = /@|电话|手机|邮箱|email|phone|mobile|微信|wechat|地址|address|求职意向|姓名|linkedin|github|https?:\/\/|www\.|1[3-9]\d{9}|(?:\+\d[\d\s()+-]{5,}\d)/i;
const DOCX_PLAIN_BASIC_INFO_LINE = /^(?:[\p{Script=Han}·]{2,4}|[A-Z][a-z]+(?:\s+[A-Z][a-z]+){1,2}|[\p{Script=Han}A-Za-z\s/+]{2,30}(?:工程师|设计师|经理|实习生|顾问|分析师))$/u;

/**
 * Sorting is deliberately limited to a coherent header/contact textbox group.
 * At least one strong contact hint is required, and every other line must
 * still look like a plausible name/headline/contact line. Body bullets,
 * module entries, long prose, mixed anchors and align-based positioning all
 * keep the original XML order rather than inventing layout.
 */
function looksLikeBasicInfoTextboxGroup(lines: string[]): boolean {
  const substantive = lines.map((line) => line.trim()).filter(Boolean);
  if (substantive.length === 0 || substantive.length > 20) return false;
  if (substantive.some((line) => DOCX_SECTION_HEADING_LINE.test(line))) return false;
  if (substantive.some((line) => line.length > 80 || /[。；;]/.test(line) || /^[-•·▪●]/.test(line))) return false;
  if (!substantive.some((line) => DOCX_BASIC_INFO_HINT.test(line))) return false;
  return substantive.every((line) =>
    DOCX_BASIC_INFO_HINT.test(line) || DOCX_PLAIN_BASIC_INFO_LINE.test(line));
}

function positionComparable(position: DocxTextboxPosition | null): position is DocxTextboxPosition & {
  horizontalRelativeFrom: string;
  verticalRelativeFrom: string;
  horizontalOffset: number;
  verticalOffset: number;
} {
  return Boolean(
    position &&
    !position.usesAlign &&
    position.horizontalRelativeFrom &&
    position.verticalRelativeFrom &&
    position.horizontalOffset !== null &&
    position.verticalOffset !== null,
  );
}

function orderDocxTextboxes(boxes: DocxTextbox[], linesByBox: Map<number, string[]>): DocxTextbox[] {
  if (boxes.length <= 1) return boxes;
  const allLines = boxes.flatMap((box) => linesByBox.get(box.id) ?? []);
  if (!looksLikeBasicInfoTextboxGroup(allLines)) return boxes;
  if (!boxes.every((box) => positionComparable(box.position))) return boxes;
  const horizontalReference = boxes[0].position!.horizontalRelativeFrom;
  const verticalReference = boxes[0].position!.verticalRelativeFrom;
  if (!boxes.every((box) =>
    box.position!.horizontalRelativeFrom === horizontalReference &&
    box.position!.verticalRelativeFrom === verticalReference)) {
    return boxes;
  }
  return [...boxes].sort((a, b) =>
    a.position!.verticalOffset! - b.position!.verticalOffset! ||
    a.position!.horizontalOffset! - b.position!.horizontalOffset! ||
    a.xmlIndex - b.xmlIndex);
}

/**
 * Fallback scanner for Word floating textboxes (`<w:txbxContent>`), which
 * designed Chinese DOCX templates frequently use for headers/sidebars and
 * which mammoth can occasionally omit.
 */
function extractMissingDocxTextboxLines(buf: Buffer, existingText: string): string[] {
  try {
    const xml = readZipEntryText(buf, "word/document.xml");
    if (!xml || !xml.includes("txbxContent")) return [];

    const boxes = collectLogicalDocxTextboxes(xml);
    const linesByBox = new Map(boxes.map((box) => [box.id, extractDocxTextboxLines(box.contentXml)]));
    const ordered = orderDocxTextboxes(boxes, linesByBox);
    const normalizeForDedup = (value: string) =>
      value.normalize("NFKC").replace(/\s+/g, "");
    const existingNorm = normalizeForDedup(existingText);
    const countExistingOccurrences = (needle: string) => {
      if (!needle) return 0;
      let count = 0;
      let searchFrom = 0;
      while (searchFrom <= existingNorm.length - needle.length) {
        const index = existingNorm.indexOf(needle, searchFrom);
        if (index < 0) break;
        count++;
        searchFrom = index + needle.length;
      }
      return count;
    };
    const consumedExistingOccurrences = new Map<string, number>();
    const existingOccurrenceCounts = new Map<string, number>();
    const missing: string[] = [];

    for (const box of ordered) {
      for (const line of linesByBox.get(box.id) ?? []) {
        const normLine = normalizeForDedup(line);
        if (!normLine) continue;
        if (!existingOccurrenceCounts.has(normLine)) {
          existingOccurrenceCounts.set(normLine, countExistingOccurrences(normLine));
        }
        const consumed = consumedExistingOccurrences.get(normLine) ?? 0;
        if (consumed < (existingOccurrenceCounts.get(normLine) ?? 0)) {
          consumedExistingOccurrences.set(normLine, consumed + 1);
          continue;
        }
        missing.push(line);
      }
    }
    return missing;
  } catch {
    return [];
  }
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Extraction timed out")), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer!);
  }
}

async function extractPdf(buf: Buffer): Promise<ExtractedText> {
  const { getDocumentProxy, extractText: pdfExtractText } = await import("unpdf");
  const uint8 = new Uint8Array(buf);
  const pdf = await getDocumentProxy(uint8);
  const numPages = pdf.numPages;
  const pagesToRead = Math.min(numPages, APP_CONSTANTS.RESUME_IMPORT_MAX_PDF_PAGES);
  const truncated = numPages > APP_CONSTANTS.RESUME_IMPORT_MAX_PDF_PAGES;

  const { text: pages } = await pdfExtractText(pdf, { mergePages: false });
  const pageArray = Array.isArray(pages) ? pages : [pages as string];
  const text = cleanResumeText(pageArray.slice(0, pagesToRead).join("\n"), {
    stripPageNumbers: true,
  });

  if (!text) {
    throw Object.assign(new Error("NO_TEXT"), { code: "NO_TEXT" });
  }

  const final =
    text.length > APP_CONSTANTS.RESUME_IMPORT_MAX_EXTRACTED_CHARS
      ? text.slice(0, APP_CONSTANTS.RESUME_IMPORT_MAX_EXTRACTED_CHARS)
      : text;

  return {
    text: final,
    truncated: truncated || text.length > APP_CONSTANTS.RESUME_IMPORT_MAX_EXTRACTED_CHARS,
  };
}

async function extractDocx(buf: Buffer): Promise<ExtractedText> {
  // Decompression bomb pre-flight before handing to mammoth
  let preflightResult;
  try {
    preflightResult = preflightZip(buf);
  } catch {
    throw Object.assign(new Error("Invalid DOCX"), { code: "EXTRACTION_FAILED" });
  }

  if (preflightResult.entries > APP_CONSTANTS.RESUME_IMPORT_MAX_DOCX_ENTRIES) {
    throw Object.assign(
      new Error(`DOCX contains too many entries (${preflightResult.entries})`),
      { code: "DECOMPRESSION_BOMB" },
    );
  }
  if (preflightResult.uncompressedBytes > APP_CONSTANTS.RESUME_IMPORT_MAX_DOCX_UNCOMPRESSED_BYTES) {
    throw Object.assign(
      new Error("DOCX uncompressed content exceeds size limit"),
      { code: "DECOMPRESSION_BOMB" },
    );
  }

  const mammoth = await import("mammoth");
  let extracted = "";
  if (typeof mammoth.convertToHtml === "function") {
    const htmlResult = await mammoth.convertToHtml({ buffer: buf });
    if (htmlResult.value) {
      extracted = htmlToStructuredResumeText(htmlResult.value);
    }
  }
  if (!extracted && typeof mammoth.extractRawText === "function") {
    const rawResult = await mammoth.extractRawText({ buffer: buf });
    extracted = cleanResumeText(rawResult.value ?? "");
  }

  const textboxLines = extractMissingDocxTextboxLines(buf, extracted);
  if (textboxLines.length > 0) {
    extracted = [extracted, textboxLines.join("\n")].filter(Boolean).join("\n\n");
  }

  if (!extracted.trim()) {
    throw Object.assign(new Error("NO_TEXT"), { code: "NO_TEXT" });
  }

  const text =
    extracted.length > APP_CONSTANTS.RESUME_IMPORT_MAX_EXTRACTED_CHARS
      ? extracted.slice(0, APP_CONSTANTS.RESUME_IMPORT_MAX_EXTRACTED_CHARS)
      : extracted;

  return {
    text,
    truncated: extracted.length > APP_CONSTANTS.RESUME_IMPORT_MAX_EXTRACTED_CHARS,
  };
}

export async function extractText(buf: Buffer): Promise<ExtractionResult> {
  const type = sniffFileType(buf);

  if (!type) {
    return {
      success: false,
      error: {
        code: "UNSUPPORTED_FORMAT",
        message: "Only PDF and Word (.docx) files are supported.",
      },
    };
  }

  try {
    const extracted = await withTimeout(
      type === "pdf" ? extractPdf(buf) : extractDocx(buf),
      APP_CONSTANTS.RESUME_IMPORT_EXTRACT_TIMEOUT_MS,
    );
    return { success: true, data: extracted };
  } catch (err: any) {
    const code: string = err?.code ?? "";
    if (code === "NO_TEXT") {
      return {
        success: false,
        error: {
          code: "NO_TEXT",
          message:
            "Couldn't read any text from this document. It may be scanned or image-only (OCR isn't supported yet).",
        },
      };
    }
    if (code === "DECOMPRESSION_BOMB") {
      return {
        success: false,
        error: { code: "DECOMPRESSION_BOMB", message: err.message },
      };
    }
    if (err?.message?.includes("password") || err?.message?.includes("encrypt")) {
      return {
        success: false,
        error: {
          code: "ENCRYPTED",
          message: "This document appears to be password-protected.",
        },
      };
    }
    return {
      success: false,
      error: {
        code: "EXTRACTION_FAILED",
        message: `Failed to extract text: ${err?.message ?? "Unknown error"}`,
      },
    };
  }
}
