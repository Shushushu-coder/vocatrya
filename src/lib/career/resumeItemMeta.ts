import type { ResumeImportItem } from "./resumeImportContract";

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
