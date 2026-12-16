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

export const IMPORT_VALIDATION_DIAGNOSTIC_LOCATIONS = [
  "schema",
  "profile_field",
  "profile_source_block",
  "section_title",
  "item_source",
  "item_title",
  "structured_field",
  "expression",
  "evidence",
  "item_expression_coverage",
  "document_coverage",
] as const;
export type ResumeImportValidationDiagnosticLocation = typeof IMPORT_VALIDATION_DIAGNOSTIC_LOCATIONS[number];
export type ResumeImportValidationDiagnosticField =
  | (typeof importProfileFields)[number]
  | keyof z.infer<typeof ImportFieldsSchema>;

/**
 * Positional, enum-only validation metadata safe for backend diagnostics.
 * It deliberately carries no field values, source text, filenames, model output,
 * credentials, or zod issue payloads.
 */
export type ResumeImportValidationDiagnostic = {
  location: ResumeImportValidationDiagnosticLocation;
  field?: ResumeImportValidationDiagnosticField;
  sectionIndex?: number;
  itemIndex?: number;
  expressionIndex?: number;
  evidenceIndex?: number;
  coverageRatio?: number;
  requiredCoverageRatio?: number;
};

const diagnosticLocationSet = new Set<string>(IMPORT_VALIDATION_DIAGNOSTIC_LOCATIONS);
const diagnosticFieldSet = new Set<string>([
  ...importProfileFields,
  ...Object.keys(ImportFieldsSchema.shape),
]);

function diagnosticIndex(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 10000
    ? value
    : undefined;
}

function diagnosticRatio(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1
    ? Math.round(value * 10000) / 10000
    : undefined;
}

export function sanitizeImportValidationDiagnostic(input: unknown): ResumeImportValidationDiagnostic | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const raw = input as Record<string, unknown>;
  if (typeof raw.location !== "string" || !diagnosticLocationSet.has(raw.location)) return null;
  const diagnostic: ResumeImportValidationDiagnostic = {
    location: raw.location as ResumeImportValidationDiagnosticLocation,
  };
  if (typeof raw.field === "string" && diagnosticFieldSet.has(raw.field)) {
    diagnostic.field = raw.field as ResumeImportValidationDiagnosticField;
  }
  for (const key of ["sectionIndex", "itemIndex", "expressionIndex", "evidenceIndex"] as const) {
    const value = diagnosticIndex(raw[key]);
    if (value !== undefined) diagnostic[key] = value;
  }
  for (const key of ["coverageRatio", "requiredCoverageRatio"] as const) {
    const value = diagnosticRatio(raw[key]);
    if (value !== undefined) diagnostic[key] = value;
  }
  return diagnostic;
}

/** Error message remains the legacy stable code for existing callers and tests. */
export class ResumeImportValidationError extends Error {
  readonly code: string;
  readonly diagnostic: ResumeImportValidationDiagnostic;

  constructor(code: string, diagnostic: ResumeImportValidationDiagnostic) {
    super(code);
    this.name = "ResumeImportValidationError";
    this.code = code;
    this.diagnostic = sanitizeImportValidationDiagnostic(diagnostic) ?? { location: "schema" };
  }
}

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

/**
 * Lines that may be skipped while establishing contiguity. Bare digits are
 * deliberately NOT included: `2021` can be a real year just as easily as a
 * page number, so only explicit page labels or punctuation-only decorations
 * are safe to ignore. Unidentified numeric lines remain substantive evidence.
 */
function isSkippableSourceLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return true;
  if (!/[\p{L}\p{N}]/u.test(trimmed)) return true;
  if (/^page\s+\d+(?:\s*(?:of|\/)\s*\d+)?$/i.test(trimmed)) return true;
  if (/^第\s*\d+\s*页(?:\s*共\s*\d+\s*页)?$/.test(trimmed)) return true;
  return /^[-—–\s]+\d{1,4}\s*(?:\/\s*\d{1,4})?[-—–\s]+$/.test(trimmed);
}

type SourceLine = {
  raw: string;
  norm: string;
  skippable: boolean;
  rawStart: number;
  matchStart: number;
  matchEnd: number;
};

type SourceDocument = {
  lines: SourceLine[];
  /** Non-skippable lines in document order; decoration/page-label lines never interrupt contiguity. */
  contentLines: SourceLine[];
  /** Normalized substantive text with line boundaries erased but safely skippable lines removed. */
  matchText: string;
  /** Normalized text including noise punctuation, used only for legacy-compatible coverage positions. */
  normRaw: string;
};

type FragmentMatch = {
  start: number;
  end: number;
  startLine: number;
  endLine: number;
};

/**
 * Build a positional normalized view of the extracted text. Newlines are not
 * semantic characters after whitespace normalization, but every normalized
 * character still remembers the original line it came from. That line mapping
 * is what prevents split digits or fragments from different experiences being
 * silently stitched into a new fact.
 */
function buildSourceDocument(rawText: string): SourceDocument {
  const lines: SourceLine[] = [];
  const contentLines: SourceLine[] = [];
  let normRaw = "";
  let matchText = "";
  for (const rawLine of rawText.split(/\r?\n/)) {
    const norm = normalizeImportMatchText(rawLine);
    const skippable = isSkippableSourceLine(rawLine);
    const line: SourceLine = {
      raw: rawLine,
      norm,
      skippable,
      rawStart: normRaw.length,
      matchStart: matchText.length,
      matchEnd: matchText.length,
    };
    normRaw += norm;
    if (!skippable && norm.length > 0) {
      matchText += norm;
      line.matchEnd = matchText.length;
      contentLines.push(line);
    }
    lines.push(line);
  }
  return { lines, contentLines, matchText, normRaw };
}

/** Multi-line fragments use the same skippable-line-free normalization as the source document. */
function normalizeFragmentForMatch(fragment: string): string {
  const lines = fragment.split(/\r?\n/);
  if (lines.length === 1) return normalizeImportMatchText(fragment);
  return lines
    .filter((line) => !isSkippableSourceLine(line))
    .map((line) => normalizeImportMatchText(line))
    .join("");
}

function lineIndexAtMatchPosition(doc: SourceDocument, position: number): number {
  let low = 0;
  let high = doc.contentLines.length - 1;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const line = doc.contentLines[middle];
    if (position < line.matchStart) {
      high = middle - 1;
    } else if (position >= line.matchEnd) {
      low = middle + 1;
    } else {
      return middle;
    }
  }
  return -1;
}

type TextSpan = { start: number; end: number };

function mergeOverlappingSpans(spans: TextSpan[]): TextSpan[] {
  const sorted = [...spans].sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: TextSpan[] = [];
  for (const span of sorted) {
    const previous = merged[merged.length - 1];
    if (previous && span.start <= previous.end) {
      previous.end = Math.max(previous.end, span.end);
    } else {
      merged.push({ ...span });
    }
  }
  return merged;
}

/**
 * Digit-bearing facts must be copied from one original fragment. The numeric
 * token pattern intentionally includes date/phone separators so a line break
 * between `2025.` and `03` (or the classic `20` / `21` split) is not treated
 * as one contiguous date/year merely because whitespace was normalized away.
 */
function criticalFactSpans(normalizedFragment: string): TextSpan[] {
  const spans: TextSpan[] = [];
  const emailPattern = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/giu;
  for (const match of normalizedFragment.matchAll(emailPattern)) {
    if (match.index !== undefined) spans.push({ start: match.index, end: match.index + match[0].length });
  }
  const numericPattern = /\+?\p{N}[\p{N}+./()（）\-年月日]*/gu;
  for (const match of normalizedFragment.matchAll(numericPattern)) {
    if (match.index !== undefined) spans.push({ start: match.index, end: match.index + match[0].length });
  }
  return mergeOverlappingSpans(spans);
}

function criticalFactsStayWithinOriginalLines(
  doc: SourceDocument,
  match: Omit<FragmentMatch, "startLine" | "endLine">,
  normalizedFragment: string,
): boolean {
  for (const span of criticalFactSpans(normalizedFragment)) {
    if (span.end <= span.start) continue;
    const startLine = lineIndexAtMatchPosition(doc, match.start + span.start);
    const endLine = lineIndexAtMatchPosition(doc, match.start + span.end - 1);
    if (startLine < 0 || startLine !== endLine) return false;
  }
  return true;
}

function toFragmentMatch(
  doc: SourceDocument,
  start: number,
  end: number,
): FragmentMatch | null {
  if (end <= start) return null;
  const startLine = lineIndexAtMatchPosition(doc, start);
  const endLine = lineIndexAtMatchPosition(doc, end - 1);
  if (startLine < 0 || endLine < 0) return null;
  return { start, end, startLine, endLine };
}

function findFragmentMatches(
  doc: SourceDocument,
  fragment: string,
  scopeStart = 0,
  scopeEnd = doc.matchText.length,
  options: { requireSingleLine?: boolean } = {},
): FragmentMatch[] {
  const needle = normalizeFragmentForMatch(fragment);
  if (!needle) return [];
  const matches: FragmentMatch[] = [];
  let searchFrom = Math.max(0, scopeStart);
  while (searchFrom <= scopeEnd - needle.length) {
    const start = doc.matchText.indexOf(needle, searchFrom);
    if (start < 0 || start + needle.length > scopeEnd) break;
    const end = start + needle.length;
    const match = toFragmentMatch(doc, start, end);
    if (match && criticalFactsStayWithinOriginalLines(doc, match, needle)) {
      if (!options.requireSingleLine || match.startLine === match.endLine) {
        matches.push(match);
      }
    }
    searchFrom = start + 1;
  }
  return matches;
}

function rangesOverlap(a: TextSpan, b: TextSpan): boolean {
  return a.start < b.end && b.start < a.end;
}

/**
 * An item source block owns complete substantive lines. Because only safely
 * skippable lines stay out of `matchText`, blank/decorative/explicit-page
 * lines may be skipped, while even one omitted substantive character makes
 * the block non-contiguous.
 */
function alignedBlockMatches(
  doc: SourceDocument,
  block: string,
  scopeStart: number,
  scopeEnd: number,
): FragmentMatch[] {
  return findFragmentMatches(doc, block, scopeStart, scopeEnd)
    .filter((match) => {
      const first = doc.contentLines[match.startLine];
      const last = doc.contentLines[match.endLine];
      if (!first || !last) return false;
      return match.start === first.matchStart && match.end === last.matchEnd;
    });
}

function firstSubstantiveLineNorm(block: string): string {
  for (const line of block.split(/\r?\n/)) {
    if (isSkippableSourceLine(line)) continue;
    const norm = normalizeImportMatchText(line);
    if (norm) return norm;
  }
  return "";
}

/**
 * A contiguous item range is still misattributed when it swallows another
 * item's heading line. Exact first-line comparison keeps legitimate repeated
 * items assignable while rejecting the duplicate-copy escape hatch.
 */
function blockCrossesAnotherItemHeading(
  doc: SourceDocument,
  match: FragmentMatch,
  items: ResumeImportItem[],
  itemIndex: number,
): boolean {
  const currentFirstLine = firstSubstantiveLineNorm(items[itemIndex]?.sourceText ?? "");
  for (const [otherIndex, otherItem] of items.entries()) {
    if (otherIndex === itemIndex) continue;
    const otherFirstLine = firstSubstantiveLineNorm(otherItem.sourceText);
    if (!otherFirstLine || otherFirstLine === currentFirstLine) continue;
    for (let lineIndex = match.startLine; lineIndex <= match.endLine; lineIndex++) {
      if (doc.contentLines[lineIndex]?.norm === otherFirstLine) return true;
    }
  }
  return false;
}

function markRange(mask: Uint8Array, start: number, length: number): void {
  const end = Math.min(mask.length, start + length);
  for (let i = Math.max(0, start); i < end; i++) mask[i] = 1;
}

function markMatchRangeInRawMask(
  doc: SourceDocument,
  mask: Uint8Array,
  match: TextSpan,
): void {
  for (const line of doc.contentLines) {
    const start = Math.max(match.start, line.matchStart);
    const end = Math.min(match.end, line.matchEnd);
    if (start >= end) continue;
    const rawStart = line.rawStart + (start - line.matchStart);
    markRange(mask, rawStart, end - start);
  }
}

export function extractImportValidationCode(error: unknown): string | null {
  if (error instanceof ResumeImportValidationError) return error.code;
  if (error instanceof ZodError) return "IMPORT_SCHEMA_INVALID";
  if (error instanceof Error && IMPORT_VALIDATION_ERROR_CODES.has(error.message)) {
    return error.message;
  }
  return null;
}

export function extractImportValidationDiagnostic(error: unknown): ResumeImportValidationDiagnostic | null {
  return error instanceof ResumeImportValidationError ? error.diagnostic : null;
}

function failValidation(
  code: string,
  diagnostic: ResumeImportValidationDiagnostic,
): never {
  throw new ResumeImportValidationError(code, diagnostic);
}

export function isImportValidationError(error: unknown): boolean {
  return extractImportValidationCode(error) !== null;
}

type SectionTitleMatch = { start: number; end: number };

function locateSectionTitles(
  doc: SourceDocument,
  sections: ParsedResumeImport["sections"],
): SectionTitleMatch[] {
  const positions: SectionTitleMatch[] = [];
  let cursor = 0;
  for (const [sectionIndex, section] of sections.entries()) {
    const normTitle = normalizeFragmentForMatch(section.title);
    if (!normTitle || !doc.matchText.includes(normTitle)) {
      failValidation("IMPORT_SOURCE_MISMATCH", { location: "section_title", sectionIndex });
    }
    const start = doc.matchText.indexOf(normTitle, cursor);
    if (start < 0) {
      failValidation("IMPORT_SOURCE_ORDER", { location: "section_title", sectionIndex });
    }
    const end = start + normTitle.length;
    positions.push({ start, end });
    cursor = end;
  }
  return positions;
}

/**
 * Match the profile block exactly first, then retain the legacy line-by-line
 * fallback for headers whose extraction order is imperfect. The fallback still
 * allocates distinct source positions, so the same email/phone/name line cannot
 * be reused twice to manufacture a block that is not present.
 */
function matchProfileSourceBlock(
  doc: SourceDocument,
  block: string,
  profileEnd: number): FragmentMatch[] | null {
  const exact = findFragmentMatches(doc, block, 0, profileEnd);
  if (exact.length > 0) return [exact[0]];

  const matches: FragmentMatch[] = [];
  const lines = block.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length <= 1) return null;
  for (const line of lines) {
    if (isSkippableSourceLine(line)) continue;
    const normalizedLine = normalizeImportMatchText(line);
    if (!normalizedLine) continue;
    // The reorder fallback may only allocate complete original lines. Short
    // fragments and substrings of longer lines still have the exact contiguous
    // path, but they cannot be reordered into a synthetic header block.
    if (normalizedLine.length < 2) return null;
    const chosen = findFragmentMatches(doc, line, 0, profileEnd)
      .filter((candidate) => {
        if (candidate.startLine !== candidate.endLine) return false;
        const sourceLine = doc.contentLines[candidate.startLine];
        return candidate.start === sourceLine?.matchStart && candidate.end === sourceLine.matchEnd;
      })
      .find((candidate) => !matches.some((used) => rangesOverlap(used, candidate)));
    if (!chosen) return null;
    matches.push(chosen);
  }
  return matches.length > 0 ? matches : null;
}

const SINGLE_LINE_PROFILE_FIELDS = new Set<string>(["email", "phone"]);
const SINGLE_LINE_STRUCTURED_FIELDS = new Set<string>(["startDate", "endDate"]);

function validateItemContents(
  item: ResumeImportItem,
  sectionIndex: number,
  itemIndex: number,
): void {
  const itemDoc = buildSourceDocument(item.sourceText);
  if (!findFragmentMatches(itemDoc, item.title).length) {
    failValidation("IMPORT_SOURCE_MISMATCH", { location: "item_title", sectionIndex, itemIndex });
  }
  for (const [field, value] of Object.entries(item.structuredFields)) {
    const matches = findFragmentMatches(itemDoc, value ?? "", 0, itemDoc.matchText.length, {
      requireSingleLine: SINGLE_LINE_STRUCTURED_FIELDS.has(field),
    });
    if ((value ?? "") && matches.length === 0) {
      failValidation("IMPORT_SOURCE_MISMATCH", {
        location: "structured_field",
        field: field as ResumeImportValidationDiagnosticField,
        sectionIndex,
        itemIndex,
      });
    }
  }

  const itemMask = new Uint8Array(itemDoc.matchText.length);
  let expressionCursor = 0;
  for (const [expressionIndex, expression] of item.expressions.entries()) {
    if (!normalizeFragmentForMatch(expression)) {
      failValidation("IMPORT_SOURCE_MISMATCH", { location: "expression", sectionIndex, itemIndex, expressionIndex });
    }
    const match = findFragmentMatches(itemDoc, expression, expressionCursor)[0];
    if (!match) {
      failValidation("IMPORT_SOURCE_MISMATCH", { location: "expression", sectionIndex, itemIndex, expressionIndex });
    }
    markRange(itemMask, match.start, match.end - match.start);
    expressionCursor = match.end;
  }

  let itemCovered = 0;
  for (let i = 0; i < itemMask.length; i++) itemCovered += itemMask[i];
  const itemCoverageRatio = itemDoc.matchText.length === 0 ? 1 : itemCovered / itemDoc.matchText.length;
  if (itemDoc.matchText.length > 0 && itemCoverageRatio < MIN_ITEM_EXPRESSION_COVERAGE_RATIO) {
    failValidation("IMPORT_EXPRESSION_INCOMPLETE", {
      location: "item_expression_coverage",
      sectionIndex,
      itemIndex,
      coverageRatio: itemCoverageRatio,
      requiredCoverageRatio: MIN_ITEM_EXPRESSION_COVERAGE_RATIO,
    });
  }

  for (const [evidenceIndex, evidence] of item.evidenceCandidates.entries()) {
    const expression = item.expressions[evidence.expressionIndex];
    if (!expression) {
      failValidation("IMPORT_EVIDENCE_INDEX", {
        location: "evidence",
        sectionIndex,
        itemIndex,
        evidenceIndex,
        expressionIndex: evidence.expressionIndex,
      });
    }
    const expressionDoc = buildSourceDocument(expression);
    if (!findFragmentMatches(expressionDoc, evidence.content).length) {
      failValidation("IMPORT_SOURCE_MISMATCH", {
        location: "evidence",
        sectionIndex,
        itemIndex,
        evidenceIndex,
        expressionIndex: evidence.expressionIndex,
      });
    }
  }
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
  let parsed: ParsedResumeImport;
  try {
    parsed = ParsedResumeImportSchema.parse(value);
  } catch (error) {
    if (error instanceof ZodError) {
      failValidation("IMPORT_SCHEMA_INVALID", { location: "schema" });
    }
    throw error;
  }

  const doc = buildSourceDocument(rawText);
  const sectionPositions = locateSectionTitles(doc, parsed.sections);
  const profileEnd = sectionPositions[0]?.start ?? doc.matchText.length;
  const rawMask = new Uint8Array(doc.normRaw.length);

  const allocatedProfileSpans: TextSpan[] = [];
  for (const field of importProfileFields) {
    const value = parsed.profile[field];
    if (!value) continue;
    const matches = findFragmentMatches(doc, value, 0, profileEnd, {
      requireSingleLine: SINGLE_LINE_PROFILE_FIELDS.has(field),
    });
    const chosen = matches.find((candidate) =>
      !allocatedProfileSpans.some((used) => rangesOverlap(used, candidate)));
    if (!chosen) {
      failValidation("IMPORT_SOURCE_MISMATCH", { location: "profile_field", field });
    }
    allocatedProfileSpans.push(chosen);
    markMatchRangeInRawMask(doc, rawMask, chosen);
  }

  if (parsed.profileSourceText) {
    const profileMatches = matchProfileSourceBlock(doc, parsed.profileSourceText, profileEnd);
    if (!profileMatches) {
      failValidation("IMPORT_SOURCE_MISMATCH", { location: "profile_source_block" });
    }
    for (const match of profileMatches) markMatchRangeInRawMask(doc, rawMask, match);
  }

  for (const [sectionIndex, section] of parsed.sections.entries()) {
    const sectionPos = sectionPositions[sectionIndex];
    const sectionEnd = sectionPositions[sectionIndex + 1]?.start ?? doc.matchText.length;
    markMatchRangeInRawMask(doc, rawMask, sectionPos);

    let itemCursor = sectionPos.end;
    for (const [itemIndex, item] of section.items.entries()) {
      const candidates = alignedBlockMatches(doc, item.sourceText, sectionPos.end, sectionEnd)
        .filter((candidate) => candidate.start >= itemCursor);
      const itemMatch = candidates[0];
      if (!itemMatch) {
        failValidation("IMPORT_SOURCE_MISMATCH", { location: "item_source", sectionIndex, itemIndex });
      }
      if (blockCrossesAnotherItemHeading(doc, itemMatch, section.items, itemIndex)) {
        failValidation("IMPORT_SOURCE_MISMATCH", { location: "item_source", sectionIndex, itemIndex });
      }
      itemCursor = itemMatch.end;
      markMatchRangeInRawMask(doc, rawMask, itemMatch);
      validateItemContents(item, sectionIndex, itemIndex);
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

  for (const span of doc.lines) {
    // Only lines we can positively identify as decoration/page labels are
    // excluded from coverage. A bare numeric line is ambiguous (`2021` may be
    // a real year), so it remains substantive even though it is short.
    if (span.skippable || span.norm.length === 0) {
      if (!span.raw.trim()) flushSegment();
      continue;
    }
    let lineCovered = 0;
    for (let i = span.rawStart; i < span.rawStart + span.norm.length; i++) lineCovered += rawMask[i];
    totalSubstantiveChars += span.norm.length;
    totalCoveredChars += lineCovered;
    if (lineCovered / span.norm.length < 0.5) {
      currentSegment.push(span.raw.trim());
    } else {
      flushSegment();
    }
  }
  flushSegment();

  const coverageRatio =
    totalSubstantiveChars === 0 ? 1 : totalCoveredChars / totalSubstantiveChars;
  if (coverageRatio < MIN_DOCUMENT_COVERAGE_RATIO) {
    failValidation("IMPORT_SOURCE_INCOMPLETE", {
      location: "document_coverage",
      coverageRatio,
      requiredCoverageRatio: MIN_DOCUMENT_COVERAGE_RATIO,
    });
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
