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
  /^(?:[-—–\s]*\d+\s*(?:\/\s*\d+)?[-—–\s]*|page\s+\d+(?:\s*(?:of|\/)\s*\d+)?|第\s*\d+\s*页(?:\s*共\s*\d+\s*页)?)$/i;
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

/**
 * Fallback scanner for Word floating textboxes (`<w:txbxContent>`), which
 * designed Chinese DOCX templates frequently use for headers/sidebars and
 * which mammoth can occasionally omit.
 */
function extractMissingDocxTextboxLines(buf: Buffer, existingText: string): string[] {
  try {
    const xml = readZipEntryText(buf, "word/document.xml");
    if (!xml || !xml.includes("txbxContent")) return [];

    const normalizeForDedup = (value: string) =>
      value.normalize("NFKC").replace(/\s+/g, "");
    const existingNorm = normalizeForDedup(existingText);
    const seen = new Set<string>();
    const missing: string[] = [];

    const boxRegex = /<w:txbxContent\b[^>]*>([\s\S]*?)<\/w:txbxContent>/g;
    let boxMatch: RegExpExecArray | null;
    while ((boxMatch = boxRegex.exec(xml)) !== null) {
      const pRegex = /<w:p\b[^>]*>([\s\S]*?)<\/w:p>/g;
      let pMatch: RegExpExecArray | null;
      while ((pMatch = pRegex.exec(boxMatch[1])) !== null) {
        const runs: string[] = [];
        const tRegex = /<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g;
        let tMatch: RegExpExecArray | null;
        while ((tMatch = tRegex.exec(pMatch[1])) !== null) {
          runs.push(decodeHtmlEntities(tMatch[1]));
        }
        const line = cleanResumeText(runs.join(""));
        if (!line) continue;
        const normLine = normalizeForDedup(line);
        if (!normLine || existingNorm.includes(normLine) || seen.has(normLine)) continue;
        seen.add(normLine);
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
