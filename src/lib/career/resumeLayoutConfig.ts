export type ResumeLayoutTemplate = "compact-cn" | "standard";
export type ResumeLayoutDensity = "compact" | "normal" | "comfortable";
export type ResumeLayoutMarginMm = 10 | 12 | 15;

export type ResumeLayoutConfig = {
  template: ResumeLayoutTemplate;
  pageTarget: 1 | 2 | null;
  density: ResumeLayoutDensity;
  marginMm: ResumeLayoutMarginMm;
  exportFileNamePattern: string | null;
};

export const DEFAULT_EXPORT_FILE_NAME_PATTERN = "{fullName}-{targetRoleOrVariant}-{phone}";

const LEGACY_FALLBACK: ResumeLayoutConfig = {
  template: "standard",
  pageTarget: null,
  density: "normal",
  marginMm: 15,
  exportFileNamePattern: null,
};

export function defaultResumeLayoutConfig(): ResumeLayoutConfig {
  return { ...LEGACY_FALLBACK, template: "compact-cn", density: "compact", marginMm: 12, pageTarget: 1 };
}

export type ResumeLayoutTypography = {
  fontSizePx: number;
  lineHeight: number;
  sectionGapPx: number;
  itemGapPx: number;
  docxFontHalfPoints: number;
  docxLineTwentieths: number;
};

/** One shared typography table consumed by browser preview, print pagination, and DOCX. */
export function resumeLayoutTypography(config: Pick<ResumeLayoutConfig, "density">): ResumeLayoutTypography {
  if (config.density === "compact") {
    return { fontSizePx: 12.5, lineHeight: 1.35, sectionGapPx: 10, itemGapPx: 6, docxFontHalfPoints: 19, docxLineTwentieths: 240 };
  }
  if (config.density === "comfortable") {
    return { fontSizePx: 15, lineHeight: 1.6, sectionGapPx: 22, itemGapPx: 14, docxFontHalfPoints: 22, docxLineTwentieths: 320 };
  }
  return { fontSizePx: 14, lineHeight: 20 / 14, sectionGapPx: 20, itemGapPx: 12, docxFontHalfPoints: 21, docxLineTwentieths: 276 };
}

function readConfig(value: unknown): ResumeLayoutConfig {
  const config = (value && typeof value === "object" && !Array.isArray(value)
    ? ((value as Record<string, unknown>).builder ?? value)
    : null) as Record<string, unknown> | null;
  return {
    template: config?.template === "compact-cn" || config?.template === "standard" ? config.template : LEGACY_FALLBACK.template,
    pageTarget: config?.pageTarget === 1 || config?.pageTarget === 2 ? config.pageTarget : null,
    density: config?.density === "compact" || config?.density === "normal" || config?.density === "comfortable" ? config.density : LEGACY_FALLBACK.density,
    marginMm: config?.marginMm === 10 || config?.marginMm === 12 || config?.marginMm === 15 ? config.marginMm : LEGACY_FALLBACK.marginMm,
    exportFileNamePattern: typeof config?.exportFileNamePattern === "string" && config.exportFileNamePattern.trim()
      ? config.exportFileNamePattern.trim().slice(0, 160)
      : null,
  };
}

/** Missing or pre-Phase-2 JSON intentionally falls back to the legacy standard layout. */
export function parseResumeLayoutConfig(raw: string | null | undefined): ResumeLayoutConfig {
  try {
    return readConfig(JSON.parse(raw ?? "null"));
  } catch {
    return { ...LEGACY_FALLBACK };
  }
}

/** Preserve migration provenance and other historical metadata alongside our namespace. */
export function serializeResumeLayoutConfig(previous: string | null, config: ResumeLayoutConfig): string {
  let old: Record<string, unknown> = {};
  try {
    const value = JSON.parse(previous ?? "null");
    if (value && typeof value === "object" && !Array.isArray(value)) old = value as Record<string, unknown>;
  } catch {}
  return JSON.stringify({ ...old, builder: config });
}

export function mergeResumeLayoutConfig(previousRaw: string | null, patch: Partial<ResumeLayoutConfig>): { raw: string; config: ResumeLayoutConfig } {
  const config = { ...parseResumeLayoutConfig(previousRaw) };
  if (patch.template === "compact-cn" || patch.template === "standard") config.template = patch.template;
  if (patch.pageTarget === 1 || patch.pageTarget === 2 || patch.pageTarget === null) config.pageTarget = patch.pageTarget;
  if (patch.density === "compact" || patch.density === "normal" || patch.density === "comfortable") config.density = patch.density;
  if (patch.marginMm === 10 || patch.marginMm === 12 || patch.marginMm === 15) config.marginMm = patch.marginMm;
  if (patch.exportFileNamePattern !== undefined) {
    config.exportFileNamePattern = typeof patch.exportFileNamePattern === "string" && patch.exportFileNamePattern.trim()
      ? patch.exportFileNamePattern.trim().slice(0, 160)
      : null;
  }
  return { raw: serializeResumeLayoutConfig(previousRaw, config), config };
}

function cleanFilePart(value: unknown): string {
  if (typeof value !== "string") return "";
  return value
    .trim()
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_")
    .replace(/\s+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 80);
}

function parseHeaderField(raw: string | null | undefined, key: string): string {
  if (!raw) return "";
  try {
    const value = JSON.parse(raw) as Record<string, unknown> | null;
    return cleanFilePart(value?.[key]);
  } catch {
    return "";
  }
}

export function resolveResumeExportFileBaseName(input: {
  headerSnapshot?: string | null;
  variantName?: string | null;
  pattern?: string | null;
}): string {
  const fullName = parseHeaderField(input.headerSnapshot, "fullName");
  const targetRole = parseHeaderField(input.headerSnapshot, "targetRole");
  const variantName = cleanFilePart(input.variantName);
  const phone = parseHeaderField(input.headerSnapshot, "phone");
  const tokens: Record<string, string> = {
    fullName,
    targetRole,
    variantName,
    targetRoleOrVariant: targetRole || variantName,
    phone,
  };
  const pattern = input.pattern?.trim() || DEFAULT_EXPORT_FILE_NAME_PATTERN;
  let rendered = pattern.replace(/\{(fullName|targetRoleOrVariant|targetRole|variantName|phone)\}/g, (_, key: string) => tokens[key] ?? "");
  rendered = rendered
    .split(/[-–—]+/)
    .map((part) => cleanFilePart(part))
    .filter(Boolean)
    .join("-")
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_")
    .replace(/[-_. ]+$/g, "")
    .slice(0, 120)
    .replace(/[\uD800-\uDBFF]$/u, "");
  let base = rendered || cleanFilePart(input.variantName) || "resume";
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(base)) base = `_${base}`;
  return base;
}
