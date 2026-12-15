import { normalizeImportMatchText, type ResumeImportItem } from "./resumeImportContract";

export type ResumeItemMetaSnapshot = {
  primaryTitle: string | null;
  secondaryTitle: string | null;
  dateRangeText: string | null;
  locationText: string | null;
  summaryLine: string | null;
};

const EMPTY_ITEM_META: ResumeItemMetaSnapshot = {
  primaryTitle: null,
  secondaryTitle: null,
  dateRangeText: null,
  locationText: null,
  summaryLine: null,
};

function optionalText(value: unknown, maxLength = 300): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().replace(/\s+/g, " ");
  if (!trimmed) return null;
  return trimmed.slice(0, maxLength);
}

function cleanMeta(meta: Partial<ResumeItemMetaSnapshot> | null | undefined): ResumeItemMetaSnapshot {
  return {
    primaryTitle: optionalText(meta?.primaryTitle),
    secondaryTitle: optionalText(meta?.secondaryTitle),
    dateRangeText: optionalText(meta?.dateRangeText, 120),
    locationText: optionalText(meta?.locationText, 160),
    summaryLine: optionalText(meta?.summaryLine),
  };
}

export function emptyResumeItemMeta(): ResumeItemMetaSnapshot {
  return { ...EMPTY_ITEM_META };
}

export function parseResumeItemMetaSnapshot(raw: string | null | undefined): ResumeItemMetaSnapshot {
  if (raw == null || raw.trim() === "") return emptyResumeItemMeta();
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return emptyResumeItemMeta();
    return cleanMeta(parsed as Partial<ResumeItemMetaSnapshot>);
  } catch {
    return emptyResumeItemMeta();
  }
}

export function serializeResumeItemMetaSnapshot(meta: Partial<ResumeItemMetaSnapshot>): string {
  return JSON.stringify(cleanMeta(meta));
}

export function resumeItemMetaMirrorTitle(meta: Partial<ResumeItemMetaSnapshot>): string | null {
  const cleaned = cleanMeta(meta);
  return [cleaned.primaryTitle, cleaned.secondaryTitle].filter(Boolean).join(" · ") || null;
}

/** Uniform read path: pre-Phase-2 rows only have the legacy flat title snapshot. */
export function resolveResumeItemMeta(item: {
  itemMetaSnapshot?: string | null;
  materialTitleSnapshot?: string | null;
}): ResumeItemMetaSnapshot {
  const parsed = parseResumeItemMetaSnapshot(item.itemMetaSnapshot);
  if (Object.values(parsed).some(Boolean)) return parsed;
  return {
    ...parsed,
    primaryTitle: optionalText(item.materialTitleSnapshot),
  };
}

function joinParts(parts: unknown[], separator = " · "): string | null {
  const values = parts.map((part) => optionalText(part)).filter((part): part is string => Boolean(part));
  return values.length ? values.join(separator) : null;
}

function formatMonth(value: Date | string | null | undefined): string | null {
  if (value == null || value === "") return null;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    return value.toISOString().slice(0, 7).replace("-", ".");
  }
  const text = value.trim();
  if (!text) return null;
  const match = /^(\d{4})(?:[-/.年](\d{1,2}))?/.exec(text);
  if (match) {
    return match[2] ? `${match[1]}.${match[2].padStart(2, "0")}` : match[1];
  }
  return optionalText(text, 40);
}

export function formatResumeItemDateRange(
  start: Date | string | null | undefined,
  end: Date | string | null | undefined,
  isCurrent?: boolean | null,
): string | null {
  const startText = formatMonth(start);
  const endText = isCurrent ? "至今" : formatMonth(end);
  if (startText && endText) return `${startText} – ${endText}`;
  return startText ?? endText;
}

type ImportedDisplayItem = Pick<ResumeImportItem, "type" | "structuredFields">;
type DisplayFactRole = "title" | "date" | "location" | "summary";
type DisplayFact = { text: string; role: DisplayFactRole; date?: boolean; primary?: boolean };
type TextSpan = { start: number; end: number };
type SelectedFactSpan = TextSpan & { role: DisplayFactRole; primary?: boolean };

const DISPLAY_ATOM_PATTERN = /[^\s|｜·•●▪,，;；、。\/\\:：\-–—]+/g;
const DISPLAY_EDGE_SEPARATOR_PATTERN = /^[\s|｜·•●▪,，;；、。\/\\:：\-–—]+|[\s|｜·•●▪,，;；、。\/\\:：\-–—]+$/g;
const MAX_DISPLAY_FACT_ATOMS = 64;

function comparableDisplayFact(value: string, date = false): string {
  const base = normalizeImportMatchText(value);
  if (!date) return base.replace(/[-\/,.，:：;；、()（）]/g, "");
  return base
    .replace(/至今|现在|present|current/gi, "present")
    .replace(/(\d{4})[./\/年-](\d{1,2})月?(?!\d)/g, (_, year: string, month: string) => `${year}.${month.padStart(2, "0")}`)
    .replace(/(\d{4})年(?!\d)/g, "$1")
    .replace(/至/g, "-")
    .replace(/-?present/g, "present")
    .replace(/[/,()（）]/g, "");
}

function splitDisplayFactVariants(value: string | null): string[] {
  const trimmed = value?.trim();
  if (!trimmed) return [];
  const variants = [trimmed];
  for (const part of trimmed.split(/\s*·\s*/)) {
    const text = part.trim();
    if (text) variants.push(text);
  }
  return [...new Set(variants)];
}

function pushDisplayFact(facts: DisplayFact[], text: string | null, role: DisplayFactRole, date = false, primary = false): void {
  const trimmed = text?.trim();
  if (!trimmed || !comparableDisplayFact(trimmed, date)) return;
  facts.push({ text: trimmed, role, date, primary });
}

function sortAndDedupeDisplayFacts(facts: DisplayFact[]): DisplayFact[] {
  const seen = new Set<string>();
  return facts
    .sort((a, b) => comparableDisplayFact(b.text, b.date).length - comparableDisplayFact(a.text, a.date).length)
    .filter((fact) => {
      const key = `${fact.role}:${comparableDisplayFact(fact.text, fact.date)}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

function headingDisplayFacts(item: ImportedDisplayItem, meta: ResumeItemMetaSnapshot): DisplayFact[] {
  const facts: DisplayFact[] = [];
  pushDisplayFact(facts, meta.primaryTitle, "title", false, true);
  for (const part of splitDisplayFactVariants(meta.secondaryTitle)) pushDisplayFact(facts, part, "title");
  pushDisplayFact(facts, meta.dateRangeText, "date", true);
  pushDisplayFact(facts, item.structuredFields.startDate, "date", true);
  pushDisplayFact(facts, item.structuredFields.endDate, "date", true);
  for (const part of splitDisplayFactVariants(meta.locationText)) pushDisplayFact(facts, part, "location");
  return sortAndDedupeDisplayFacts(facts);
}

function summaryDisplayFacts(meta: ResumeItemMetaSnapshot): DisplayFact[] {
  const facts: DisplayFact[] = [];
  for (const part of splitDisplayFactVariants(meta.summaryLine)) {
    if (comparableDisplayFact(part).length >= 4) pushDisplayFact(facts, part, "summary");
  }
  return sortAndDedupeDisplayFacts(facts);
}

function displayAtoms(line: string): TextSpan[] {
  const atoms: TextSpan[] = [];
  for (const match of line.matchAll(DISPLAY_ATOM_PATTERN)) {
    if (match.index !== undefined) atoms.push({ start: match.index, end: match.index + match[0].length });
  }
  return atoms;
}

function findDisplayFactSpans(line: string, atoms: TextSpan[], fact: DisplayFact): TextSpan[] {
  const target = comparableDisplayFact(fact.text, fact.date);
  if (!target || atoms.length === 0) return [];
  const matches = new Map<string, TextSpan>();
  for (let first = 0; first < atoms.length; first++) {
    const lastBoundary = Math.min(atoms.length, first + MAX_DISPLAY_FACT_ATOMS);
    for (let last = first; last < lastBoundary; last++) {
      const start = atoms[first].start;
      const end = atoms[last].end;
      const comparable = comparableDisplayFact(line.slice(start, end), fact.date);
      if (comparable === target) {
        matches.set(`${start}:${end}`, { start, end });
      }
      if (comparable.length >= target.length) break;
    }
  }
  return [...matches.values()];
}

function spansOverlap(a: TextSpan, b: TextSpan): boolean {
  return a.start < b.end && b.start < a.end;
}

function selectDisplayFactSpans(line: string, facts: DisplayFact[]): SelectedFactSpan[] {
  const atoms = displayAtoms(line);
  const selected: SelectedFactSpan[] = [];
  for (const fact of facts) {
    const matches = findDisplayFactSpans(line, atoms, fact)
      .filter((span) => !selected.some((existing) => spansOverlap(existing, span)));
    if (matches.length === 1) {
      selected.push({ ...matches[0], role: fact.role, primary: fact.primary });
    }
  }
  return selected;
}

function removeDisplayFactSpans(line: string, spans: TextSpan[]): string {
  const ordered = [...spans].sort((a, b) => a.start - b.start);
  let remainder = "";
  let cursor = 0;
  for (const span of ordered) {
    remainder += line.slice(cursor, span.start);
    cursor = Math.max(cursor, span.end);
  }
  remainder += line.slice(cursor);
  const cleaned = remainder
    .replace(DISPLAY_EDGE_SEPARATOR_PATTERN, "")
    .replace(/\s{2,}/g, " ")
    .trim();
  return /[\p{L}\p{N}]/u.test(cleaned) ? cleaned : "";
}

function stripHeadingDisplayFacts(line: string, item: ImportedDisplayItem, meta: ResumeItemMetaSnapshot): string {
  const selected = selectDisplayFactSpans(line, headingDisplayFacts(item, meta));
  if (!selected.some((span) => span.role === "title" && span.primary)) return line;
  return removeDisplayFactSpans(line, selected);
}

function stripSummaryDisplayFacts(line: string, meta: ResumeItemMetaSnapshot): string {
  const facts = summaryDisplayFacts(meta);
  if (facts.length === 0 || !line.trim()) return line;
  const comparableLine = comparableDisplayFact(line);
  if (facts.some((fact) => comparableDisplayFact(fact.text) === comparableLine)) return "";
  const selected = selectDisplayFactSpans(line, facts);
  if (selected.length === 0) return line;
  return removeDisplayFactSpans(line, selected);
}

function comparableImportHeading(value: string | null) {
  return normalizeImportMatchText(value ?? "")
    .replace(/(\d{4})[./年-](\d{1,2})月?(?!\d)/g, (_, year, month) => `${year}.${month.padStart(2, "0")}`)
    .replace(/至(?=\d{4})/g, "-")
    .replace(/[/,()]/g, "");
}

function stripLegacyImportedHeading(content: string, type: ImportedDisplayItem["type"], meta: ResumeItemMetaSnapshot) {
  const firstLine = content.split(/\r?\n/, 1)[0];
  const primary = comparableImportHeading(meta.primaryTitle);
  if (!primary) return content;
  const title = primary + comparableImportHeading(meta.secondaryTitle);
  const datedTitle = title + comparableImportHeading(meta.dateRangeText);
  const heading = comparableImportHeading(firstLine);
  if ([primary, title, datedTitle, datedTitle + comparableImportHeading(meta.locationText)].includes(heading)) {
    return content.slice(firstLine.length).trimStart();
  }
  if (type === "SKILL") {
    const colon = firstLine.search(/[:：]/);
    if (colon >= 0 && normalizeImportMatchText(firstLine.slice(0, colon)) === normalizeImportMatchText(meta.primaryTitle ?? "")) {
      return content.slice(colon + 1).trimStart();
    }
  }
  return content;
}

/**
 * Display-only dedupe for newly imported drafts. Material sourceText and the
 * signed parse remain verbatim; this only avoids repeating complete meta facts
 * already shown in the five-field header. Education/project heading cleanup is
 * limited to the first line, while summary cleanup requires exact line or
 * separator-bounded fragment matches inside the same item.
 */
export function buildImportedDisplayBody(
  content: string,
  item: ImportedDisplayItem,
  meta: ResumeItemMetaSnapshot,
  isFirstExpression: boolean,
): string {
  if (item.type !== "EDUCATION" && item.type !== "PROJECT") {
    return isFirstExpression ? stripLegacyImportedHeading(content, item.type, meta) : content;
  }
  const lines = content.split(/\r?\n/);
  const processed = lines.map((line, index) => {
    let next = line;
    if (isFirstExpression && index === 0) {
      next = stripHeadingDisplayFacts(next, item, meta);
    }
    return stripSummaryDisplayFacts(next, meta);
  });
  return processed
    .filter((line, index) => line.trim() || !lines[index].trim())
    .join("\n")
    .trim();
}

type DetailRecord = Record<string, unknown> & { structuredData?: unknown };
type MaterialMetaSource = {
  type?: string | null;
  title?: string | null;
  startDate?: Date | string | null;
  endDate?: Date | string | null;
  isCurrent?: boolean | null;
  notes?: string | null;
  internshipDetail?: DetailRecord | null;
  employmentDetail?: DetailRecord | null;
  projectDetail?: DetailRecord | null;
  researchDetail?: DetailRecord | null;
  publicationDetail?: DetailRecord | null;
  competitionDetail?: DetailRecord | null;
  campusActivityDetail?: DetailRecord | null;
  educationDetail?: DetailRecord | null;
  awardDetail?: DetailRecord | null;
  skillDetail?: (DetailRecord & { tag?: { label?: string | null } | null }) | null;
  certificationDetail?: DetailRecord | null;
  customDetail?: DetailRecord | null;
  languageDetail?: DetailRecord | null;
};

function detailText(detail: DetailRecord | null | undefined, key: string): string | null {
  return optionalText(detail?.[key]);
}

function detailNumber(detail: DetailRecord | null | undefined, key: string): number | null {
  const value = detail?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function storedImportFields(material: MaterialMetaSource): Record<string, unknown> {
  for (const detail of [
    material.educationDetail,
    material.internshipDetail,
    material.employmentDetail,
    material.projectDetail,
    material.researchDetail,
    material.publicationDetail,
    material.competitionDetail,
    material.campusActivityDetail,
    material.awardDetail,
    material.skillDetail,
    material.certificationDetail,
    material.customDetail,
    material.languageDetail,
  ]) {
    if (!detail?.structuredData || typeof detail.structuredData !== "string") continue;
    try {
      const parsed = JSON.parse(detail.structuredData) as { fields?: unknown };
      if (parsed.fields && typeof parsed.fields === "object" && !Array.isArray(parsed.fields)) {
        return parsed.fields as Record<string, unknown>;
      }
    } catch {
      // Older or user-created rows do not carry import provenance fields.
    }
  }
  return {};
}

function stripListMarker(line: string): string {
  return line.replace(/^\s*(?:[-*•·▪●]|\d+[.、)])\s*/, "").trim();
}

function matchingSourceLines(source: string | null | undefined, pattern: RegExp, limit = 2): string[] {
  if (!source) return [];
  return source
    .split(/\r?\n/)
    .map(stripListMarker)
    .filter((line) => line && pattern.test(line))
    .slice(0, limit);
}

function educationSummaryFromText(source: string | null | undefined): string | null {
  const lines = matchingSourceLines(source, /(?:gpa|绩点|排名|rank)/i, 2);
  return lines.length ? lines.join(" · ") : null;
}

function techStackSummaryFromText(source: string | null | undefined): string | null {
  if (!source) return null;
  const inline = /(?:技术栈|技术栈要求|核心技术)\s*[:：]\s*([^\n。；;]+)/.exec(source);
  if (inline?.[1]) return `技术栈：${inline[1].trim()}`;
  const line = matchingSourceLines(source, /技术栈/, 1)[0];
  return line ? (line.includes("：") || line.includes(":") ? line : `技术栈：${line}`) : null;
}

function materialDateRange(material: MaterialMetaSource, fallbackStart?: unknown, fallbackEnd?: unknown): string | null {
  const imported = storedImportFields(material);
  return formatResumeItemDateRange(
    material.startDate ?? optionalText(imported.startDate) ?? optionalText(fallbackStart),
    material.endDate ?? optionalText(imported.endDate) ?? optionalText(fallbackEnd),
    material.isCurrent || optionalText(imported.endDate) === "至今",
  );
}

function educationSummary(detail: DetailRecord | null | undefined, notes?: string | null): string | null {
  const value = detailNumber(detail, "gpaValue");
  const scale = detailNumber(detail, "gpaScale");
  const gpa = value != null ? `GPA ${scale != null ? `${value}/${scale}` : value}` : null;
  const rank = detailText(detail, "rankText") ?? detailText(detail, "rankMajorText") ?? detailText(detail, "rankClassText");
  return joinParts([gpa, rank]) ?? educationSummaryFromText(notes);
}

/** Build the complete five-field snapshot for every supported CareerMaterialItem type. */
export function buildResumeItemMetaFromMaterial(material: MaterialMetaSource): ResumeItemMetaSnapshot {
  const type = material.type ?? "CUSTOM";
  const title = optionalText(material.title);
  const dateRangeText = materialDateRange(material);
  let meta: ResumeItemMetaSnapshot = {
    primaryTitle: title,
    secondaryTitle: null,
    dateRangeText,
    locationText: null,
    summaryLine: null,
  };
  if (type === "EDUCATION") {
    const detail = material.educationDetail;
    meta = {
      primaryTitle: detailText(detail, "institution") ?? title,
      secondaryTitle: joinParts([detailText(detail, "degree"), detailText(detail, "fieldOfStudy")]),
      dateRangeText,
      locationText: detailText(detail, "locationText") ?? detailText(detail, "currentStudyLocation"),
      summaryLine: educationSummary(detail, material.notes),
    };
  } else if (type === "INTERNSHIP" || type === "EMPLOYMENT") {
    const detail = type === "INTERNSHIP" ? material.internshipDetail : material.employmentDetail;
    const organization = detailText(detail, "organizationName");
    meta = {
      primaryTitle: organization ?? title,
      secondaryTitle: detailText(detail, "roleTitle") ?? (organization ? title : null),
      dateRangeText,
      locationText: joinParts([detailText(detail, "locationText"), detailText(detail, "department")]),
      summaryLine: null,
    };
  } else if (type === "PROJECT") {
    const detail = material.projectDetail;
    meta = {
      primaryTitle: title,
      secondaryTitle: detailText(detail, "roleTitle") ?? detailText(detail, "organizationName"),
      dateRangeText,
      locationText: null,
      summaryLine: detailText(detail, "techStack") ? `技术栈：${detailText(detail, "techStack")}` : techStackSummaryFromText(material.notes),
    };
  } else if (type === "RESEARCH") {
    const detail = material.researchDetail;
    meta = {
      primaryTitle: detailText(detail, "institution") ?? title,
      secondaryTitle: detailText(detail, "roleTitle") ?? detailText(detail, "field"),
      dateRangeText,
      locationText: null,
      summaryLine: detailText(detail, "roleTitle") && detailText(detail, "field") ? detailText(detail, "field") : null,
    };
  } else if (type === "PUBLICATION") {
    const detail = material.publicationDetail;
    meta = {
      primaryTitle: title,
      secondaryTitle: detailText(detail, "venue"),
      dateRangeText: dateRangeText ?? formatResumeItemDateRange(detail?.publishedAt as Date | string | null, null),
      locationText: detailText(detail, "venueLevel"),
      summaryLine: joinParts([detailText(detail, "authors"), detailText(detail, "authorRole")]),
    };
  } else if (type === "COMPETITION") {
    const detail = material.competitionDetail;
    meta = {
      primaryTitle: title,
      secondaryTitle: detailText(detail, "organizer"),
      dateRangeText,
      locationText: null,
      summaryLine: joinParts([detailText(detail, "awardLevel"), detailText(detail, "result")]),
    };
  } else if (type === "CAMPUS_ACTIVITY") {
    const detail = material.campusActivityDetail;
    const organization = detailText(detail, "organizationName");
    meta = {
      primaryTitle: organization ?? title,
      secondaryTitle: detailText(detail, "roleTitle") ?? (organization ? title : null),
      dateRangeText,
      locationText: null,
      summaryLine: null,
    };
  } else if (type === "AWARD") {
    const detail = material.awardDetail;
    meta = {
      primaryTitle: title,
      secondaryTitle: detailText(detail, "issuer"),
      dateRangeText: dateRangeText ?? formatResumeItemDateRange(detail?.awardedAt as Date | string | null, null),
      locationText: null,
      summaryLine: joinParts([detailText(detail, "awardType"), detailText(detail, "awardLevel"), detailText(detail, "awardScope")]),
    };
  } else if (type === "SKILL") {
    const detail = material.skillDetail;
    meta = {
      primaryTitle: optionalText(detail?.tag?.label) ?? detailText(detail, "skillName") ?? title,
      secondaryTitle: detailText(detail, "proficiency"),
      dateRangeText,
      locationText: null,
      summaryLine: null,
    };
  } else if (type === "CERTIFICATION") {
    const detail = material.certificationDetail;
    meta = {
      primaryTitle: title,
      secondaryTitle: detailText(detail, "organization"),
      dateRangeText: dateRangeText ?? formatResumeItemDateRange(detail?.issueDate as Date | string | null, detail?.expirationDate as Date | string | null),
      locationText: null,
      summaryLine: detailText(detail, "credentialId"),
    };
  } else if (type === "LANGUAGE") {
    const detail = material.languageDetail;
    meta = {
      primaryTitle: detailText(detail, "language") ?? title,
      secondaryTitle: detailText(detail, "examOrLevel"),
      dateRangeText: dateRangeText ?? formatResumeItemDateRange(detailText(detail, "obtainedOn"), null),
      locationText: null,
      summaryLine: detailText(detail, "score") ? `成绩：${detailText(detail, "score")}` : null,
    };
  }
  return cleanMeta(meta);
}

/** Import rows carry partial dates as source text, so prefer structuredFields over the lossy DateTime columns. */
export function buildResumeItemMetaFromImport(item: Pick<ResumeImportItem, "type" | "title" | "sourceText" | "structuredFields">): ResumeItemMetaSnapshot {
  const f = item.structuredFields;
  const dateRangeText = formatResumeItemDateRange(f.startDate, f.endDate, /^(至今|现在|Present|Current)$/i.test(f.endDate ?? ""));
  const base = {
    primaryTitle: optionalText(item.title),
    secondaryTitle: null as string | null,
    dateRangeText,
    locationText: optionalText(f.location),
    summaryLine: null as string | null,
  };
  if (item.type === "EDUCATION") {
    return cleanMeta({
      ...base,
      primaryTitle: optionalText(f.institution) ?? optionalText(item.title),
      secondaryTitle: joinParts([f.degree, f.fieldOfStudy]),
      summaryLine: educationSummaryFromText(item.sourceText),
    });
  }
  if (item.type === "INTERNSHIP" || item.type === "EMPLOYMENT") {
    return cleanMeta({
      ...base,
      primaryTitle: optionalText(f.organization) ?? optionalText(item.title),
      secondaryTitle: optionalText(f.role) ?? (optionalText(f.organization) ? optionalText(item.title) : null),
    });
  }
  if (item.type === "PROJECT") {
    return cleanMeta({
      ...base,
      secondaryTitle: optionalText(f.role) ?? optionalText(f.organization),
      summaryLine: techStackSummaryFromText(item.sourceText),
    });
  }
  if (item.type === "RESEARCH") {
    return cleanMeta({ ...base, primaryTitle: optionalText(f.institution) ?? optionalText(item.title), secondaryTitle: optionalText(f.role) ?? optionalText(f.fieldOfStudy) });
  }
  if (item.type === "PUBLICATION") {
    return cleanMeta({ ...base, secondaryTitle: optionalText(f.venue), summaryLine: optionalText(f.authors) });
  }
  if (item.type === "AWARD") {
    return cleanMeta({ ...base, secondaryTitle: optionalText(f.issuer) });
  }
  if (item.type === "SKILL") {
    return cleanMeta({ ...base, primaryTitle: optionalText(f.skillName) ?? optionalText(item.title), secondaryTitle: optionalText(f.proficiency) });
  }
  return cleanMeta(base);
}

/** Natural-paragraph seed used only when a material has no unarchived evidence rows. */
export function splitMaterialNotesIntoBullets(notes: string | null | undefined, maxItems = 20): string[] {
  const source = notes?.trim();
  if (!source) return [];
  return source
    .split(/\r?\n/)
    .map(stripListMarker)
    .filter(Boolean)
    .slice(0, maxItems);
}
