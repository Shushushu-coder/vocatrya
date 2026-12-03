import { z, ZodError } from "zod";

const text = z.string().min(1).max(50000);
const optionalText = z.string().max(500).nullable();
export const importProfileFields = ["fullName", "headline", "email", "phone", "address", "linksData"] as const;
export const ImportProfileSchema = z.object({
  fullName: optionalText, headline: optionalText, email: optionalText,
  phone: optionalText, address: optionalText, linksData: optionalText,
}).strict();
export const ImportFieldsSchema = z.object({
  organization: optionalText, role: optionalText, institution: optionalText,
  degree: optionalText, fieldOfStudy: optionalText, location: optionalText,
  startDate: optionalText, endDate: optionalText, url: optionalText,
  venue: optionalText, authors: optionalText, issuer: optionalText,
  skillName: optionalText, proficiency: optionalText,
}).strict();
export const ImportItemSchema = z.object({
  type: z.enum(["EDUCATION", "INTERNSHIP", "EMPLOYMENT", "PROJECT", "RESEARCH", "PUBLICATION", "AWARD", "SKILL", "CUSTOM"]),
  title: z.string().min(1).max(500), sourceText: text,
  structuredFields: ImportFieldsSchema,
  evidenceCandidates: z.array(z.object({
    content: text,
    kind: z.enum(["RESPONSIBILITY", "ACTION", "ACHIEVEMENT", "METRIC", "SKILL_USAGE", "OUTPUT", "OTHER"]),
    expressionIndex: z.number().int().min(0),
  }).strict()).max(100),
  expressions: z.array(text).min(1).max(100),
  uncertainty: z.string().max(500).nullable(),
}).strict();
export const ParsedResumeImportSchema = z.object({
  profile: ImportProfileSchema,
  profileSourceText: text.nullable(),
  sections: z.array(z.object({
    title: z.string().min(1).max(500), items: z.array(ImportItemSchema).min(1).max(100),
  }).strict()).min(1).max(30),
}).strict();
export type ParsedResumeImport = z.infer<typeof ParsedResumeImportSchema>;
export type ResumeImportItem = z.infer<typeof ImportItemSchema>;

export type ResumeImportValidationReport = {
  parsed: ParsedResumeImport;
  /** Substantive source segments not assigned to any parsed section/item. */
  uncoveredSegments: string[];
  /** Fraction of substantive source characters covered by the parsed output (0..1). */
  coverageRatio: number;
};

export const IMPORT_VALIDATION_ERROR_CODES = new Set<string>([
  "IMPORT_SCHEMA_INVALID",
  "IMPORT_SOURCE_MISMATCH",
  "IMPORT_SOURCE_ORDER",
  "IMPORT_EXPRESSION_INCOMPLETE",
  "IMPORT_EVIDENCE_INDEX",
  "IMPORT_SOURCE_INCOMPLETE",
  "IMPORT_VALIDATION_FAILED",
]);

const MIN_DOCUMENT_COVERAGE_RATIO = 0.7;
const MIN_ITEM_EXPRESSION_COVERAGE_RATIO = 0.8;
const MAX_UNCOVERED_SEGMENTS = 20;

const DASH_PATTERN = /[–—―−～~－‐‑]/g;
const DOUBLE_QUOTE_PATTERN = /[“”「」『』]/g;
const SINGLE_QUOTE_PATTERN = /[‘’]/g;
const BULLET_AND_TABLE_SEP_PATTERN = /[•·▪▫●○◆◇■□►▸★☆➢➤✓✔❖‣∙|｜]/g;
const PAGE_NUMBER_LINE_PATTERN =
  /^(?:[-—–\s]*\d+\s*(?:\/\s*\d+)?[-—–\s]*|page\s+\d+(?:\s*(?:of|\/)\s*\d+)?|第\s*\d+\s*页(?:\s*共\s*\d+\s*页)?)$/i;

/**
 * Normalize punctuation width, dashes, quotes, CJK full-stop/enumeration marks,
 * bullet/table markers and whitespace while preserving every letter, digit,
 * date separator and CJK character verbatim.
 */
export function normalizeImportMatchText(input: string): string {
  return input
    .normalize("NFKC")
    .replace(/。/g, ".")
    .replace(/、/g, ",")
    .replace(DASH_PATTERN, "-")
    .replace(DOUBLE_QUOTE_PATTERN, '"')
    .replace(SINGLE_QUOTE_PATTERN, "'")
    .replace(BULLET_AND_TABLE_SEP_PATTERN, "")
    .replace(/\s+/g, "");
}

function isNoiseSourceLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return true;
  if (!/[\p{L}\p{N}]/u.test(trimmed)) return true;
  return PAGE_NUMBER_LINE_PATTERN.test(trimmed);
}

function containsNormalized(normHaystack: string, fragment: string | null): boolean {
  if (fragment === null) return true;
  const needle = normalizeImportMatchText(fragment);
  if (!needle) return true;
  return normHaystack.includes(needle);
}

function containsBlockNormalized(normHaystack: string, block: string | null): boolean {
  if (block === null) return true;
  const full = normalizeImportMatchText(block);
  if (!full) return true;
  if (normHaystack.includes(full)) return true;
  const lines = block.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length <= 1) return false;
  let checked = 0;
  for (const line of lines) {
    if (isNoiseSourceLine(line)) continue;
    const normLine = normalizeImportMatchText(line);
    if (!normLine) continue;
    checked++;
    if (!normHaystack.includes(normLine)) return false;
  }
  return checked > 0;
}

function markRange(mask: Uint8Array, start: number, length: number): void {
  const end = Math.min(mask.length, start + length);
  for (let i = Math.max(0, start); i < end; i++) mask[i] = 1;
}

function markFragmentCoverage(
  normHaystack: string,
  mask: Uint8Array,
  fragment: string | null,
  preferredStart = 0,
): number {
  if (!fragment) return preferredStart;
  const needle = normalizeImportMatchText(fragment);
  if (!needle) return preferredStart;
  let pos = normHaystack.indexOf(needle, preferredStart);
  if (pos < 0) pos = normHaystack.indexOf(needle);
  if (pos >= 0) {
    markRange(mask, pos, needle.length);
    return pos + needle.length;
  }
  let cursor = preferredStart;
  for (const line of fragment.split(/\r?\n/)) {
    const lineNeedle = normalizeImportMatchText(line);
    if (!lineNeedle) continue;
    let linePos = normHaystack.indexOf(lineNeedle, cursor);
    if (linePos < 0) linePos = normHaystack.indexOf(lineNeedle);
    if (linePos >= 0) {
      markRange(mask, linePos, lineNeedle.length);
      cursor = linePos + lineNeedle.length;
    }
  }
  return cursor;
}

export function extractImportValidationCode(error: unknown): string | null {
  if (error instanceof ZodError) return "IMPORT_SCHEMA_INVALID";
  if (error instanceof Error && IMPORT_VALIDATION_ERROR_CODES.has(error.message)) {
    return error.message;
  }
  return null;
}

export function isImportValidationError(error: unknown): boolean {
  return extractImportValidationCode(error) !== null;
}

/**
 * Validate parsed resume output against the extracted source text using
 * punctuation/whitespace-normalized fidelity checks and a document coverage
 * threshold, collecting minor uncovered source lines for user review instead
 * of failing the entire import over stray bullets or headers.
 */
export function validateResumeImportWithReport(
  value: unknown,
  rawText: string,
): ResumeImportValidationReport {
  const parsed = ParsedResumeImportSchema.parse(value);
  const rawLines = rawText.split(/\r?\n/);
  const lineSpans: Array<{ raw: string; start: number; length: number; noise: boolean }> = [];
  let normRaw = "";
  for (const rawLine of rawLines) {
    const normLine = normalizeImportMatchText(rawLine);
    lineSpans.push({
      raw: rawLine,
      start: normRaw.length,
      length: normLine.length,
      noise: isNoiseSourceLine(rawLine),
    });
    normRaw += normLine;
  }

  for (const field of importProfileFields) {
    if (!containsNormalized(normRaw, parsed.profile[field])) {
      throw new Error("IMPORT_SOURCE_MISMATCH");
    }
  }
  if (!containsBlockNormalized(normRaw, parsed.profileSourceText)) {
    throw new Error("IMPORT_SOURCE_MISMATCH");
  }

  const rawMask = new Uint8Array(normRaw.length);
  markFragmentCoverage(normRaw, rawMask, parsed.profileSourceText, 0);
  for (const field of importProfileFields) {
    markFragmentCoverage(normRaw, rawMask, parsed.profile[field], 0);
  }

  let sectionCursor = 0;
  for (const section of parsed.sections) {
    const normTitle = normalizeImportMatchText(section.title);
    if (!normTitle || !normRaw.includes(normTitle)) {
      throw new Error("IMPORT_SOURCE_MISMATCH");
    }
    const sectionPos = normRaw.indexOf(normTitle, sectionCursor);
    if (sectionPos < 0) throw new Error("IMPORT_SOURCE_ORDER");
    markRange(rawMask, sectionPos, normTitle.length);
    sectionCursor = sectionPos + normTitle.length;

    let itemCursor = sectionPos;
    for (const item of section.items) {
      if (!containsBlockNormalized(normRaw, item.sourceText)) {
        throw new Error("IMPORT_SOURCE_MISMATCH");
      }
      itemCursor = markFragmentCoverage(normRaw, rawMask, item.sourceText, itemCursor);

      const normItemSource = normalizeImportMatchText(item.sourceText);
      if (!containsNormalized(normItemSource, item.title)) {
        throw new Error("IMPORT_SOURCE_MISMATCH");
      }
      for (const field of Object.values(item.structuredFields)) {
        if (!containsNormalized(normItemSource, field)) {
          throw new Error("IMPORT_SOURCE_MISMATCH");
        }
      }

      const itemMask = new Uint8Array(normItemSource.length);
      let expressionCursor = 0;
      for (const expression of item.expressions) {
        const normExpression = normalizeImportMatchText(expression);
        if (!normExpression) throw new Error("IMPORT_SOURCE_MISMATCH");
        let exprPos = normItemSource.indexOf(normExpression, expressionCursor);
        if (exprPos < 0) exprPos = normItemSource.indexOf(normExpression);
        if (exprPos < 0) throw new Error("IMPORT_SOURCE_MISMATCH");
        markRange(itemMask, exprPos, normExpression.length);
        expressionCursor = exprPos + normExpression.length;
        markFragmentCoverage(normRaw, rawMask, expression, sectionPos);
      }

      let itemCovered = 0;
      for (let i = 0; i < itemMask.length; i++) itemCovered += itemMask[i];
      if (normItemSource.length > 0 && itemCovered / normItemSource.length < MIN_ITEM_EXPRESSION_COVERAGE_RATIO) {
        throw new Error("IMPORT_EXPRESSION_INCOMPLETE");
      }

      for (const evidence of item.evidenceCandidates) {
        const expression = item.expressions[evidence.expressionIndex];
        if (!expression) throw new Error("IMPORT_EVIDENCE_INDEX");
        if (!containsNormalized(normalizeImportMatchText(expression), evidence.content)) {
          throw new Error("IMPORT_SOURCE_MISMATCH");
        }
      }
    }
  }

  let totalSubstantiveChars = 0;
  let totalCoveredChars = 0;
  const uncoveredSegments: string[] = [];
  let currentSegment: string[] = [];
  const flushSegment = () => {
    if (currentSegment.length === 0) return;
    if (uncoveredSegments.length < MAX_UNCOVERED_SEGMENTS) {
      uncoveredSegments.push(currentSegment.join("\n"));
    }
    currentSegment = [];
  };

  for (const span of lineSpans) {
    if (span.noise || span.length === 0) {
      if (!span.raw.trim()) flushSegment();
      continue;
    }
    let lineCovered = 0;
    for (let i = span.start; i < span.start + span.length; i++) lineCovered += rawMask[i];
    totalSubstantiveChars += span.length;
    totalCoveredChars += lineCovered;
    if (lineCovered / span.length < 0.5) {
      currentSegment.push(span.raw.trim());
    } else {
      flushSegment();
    }
  }
  flushSegment();

  const coverageRatio =
    totalSubstantiveChars === 0 ? 1 : totalCoveredChars / totalSubstantiveChars;
  if (coverageRatio < MIN_DOCUMENT_COVERAGE_RATIO) {
    throw new Error("IMPORT_SOURCE_INCOMPLETE");
  }

  return { parsed, uncoveredSegments, coverageRatio };
}

/** Reject invented/reworded facts rather than trusting a parser's confidence. */
export function validateResumeImport(value: unknown, rawText: string): ParsedResumeImport {
  return validateResumeImportWithReport(value, rawText).parsed;
}

export function safeImportName(filename: string): string {
  return filename.split(/[\\/]/).pop()?.replace(/\.(pdf|docx)$/i, "")
    .replace(/[\u0000-\u001f\u007f<>:"|?*]/g, "").trim().slice(0, 120) || "Imported Resume";
}

/** Only full calendar dates can occupy DateTime without inventing precision. */
export function importDate(source: string | null): Date | null {
  if (!source || !/^\d{4}[-/.]\d{2}[-/.]\d{2}$/.test(source)) return null;
  const normalized = source.replace(/[/.]/g, "-");
  const date = new Date(`${normalized}T00:00:00Z`);
  return Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== normalized ? null : date;
}
