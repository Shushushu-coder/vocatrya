import { parseResumeHeaderSnapshot } from "./resumeHeaderSnapshot";
import { parseResumeLayoutConfig } from "./resumeLayoutConfig";
import { resolveResumeItemMeta } from "./resumeItemMeta";

type Row = { id: string; originRefId?: string | null; hiddenAt?: Date | string | null; sortOrder: number };
type Expression = Row & { kind: string; content: string; evidenceLinks: { careerEvidenceId: string; evidenceContentSnapshot?: string; evidenceHashSnapshot?: string }[] };
type Item = Row & { careerMaterialItemId: string | null; itemKind: string; materialTitleSnapshot: string | null; itemMetaSnapshot?: string | null; expressions: Expression[] };
type Section = Row & { title: string; systemKind: string | null; items: Item[] };
export type DiffGraph = { headerSnapshot: string | null; layoutConfig: string | null; sections: Section[] };
export type ResumeDiffChange = { path: string; type: "added" | "removed" | "changed" | "moved"; before?: unknown; after?: unknown; matched: "origin" | "fallback" };

export type InlineDiffSegment = { type: "equal" | "added" | "removed"; text: string };

export type ResumeDiffEntityKind = "version" | "section" | "item" | "expression";
export type ResumeReadableDiffChange = {
  type: ResumeDiffChange["type"];
  matched: ResumeDiffChange["matched"];
  entityKind: ResumeDiffEntityKind;
  field: string;
  label: string;
  sectionTitle: string | null;
  itemTitle: string | null;
  beforeText: string;
  afterText: string;
  inlineSegments?: InlineDiffSegment[];
  fromPosition?: number;
  toPosition?: number;
  hiddenAfter?: boolean;
  evidenceBeforeCount?: number;
  evidenceAfterCount?: number;
};
export type ResumeDiffGroup = {
  key: string;
  sectionTitle: string | null;
  itemTitle: string | null;
  entries: ResumeReadableDiffChange[];
};

const normalize = (s: string) => s.trim().replace(/\s+/g, " ");
const ITEM_META_DIFF_FIELDS = ["primaryTitle", "secondaryTitle", "dateRangeText", "locationText", "summaryLine"] as const;

function isCjkCodePoint(code: number): boolean {
  return (
    (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0x20000 && code <= 0x2a6df) ||
    (code >= 0x2a700 && code <= 0x2b73f) ||
    (code >= 0x2b740 && code <= 0x2b81f) ||
    (code >= 0x2b820 && code <= 0x2ceaf)
  );
}

function isLatinWordChar(char: string | undefined): boolean {
  return Boolean(char && /^[\p{Script=Latin}\p{Number}_]$/u.test(char));
}

/**
 * Deterministic lightweight tokenizer: Latin script and numbers stay word-level,
 * while CJK text is compared character-by-character because no dictionary dependency
 * is available in this local-first package.
 */
export function tokenizeInlineText(value: string): string[] {
  const chars = [...value];
  const tokens: string[] = [];
  let index = 0;
  while (index < chars.length) {
    const char = chars[index];
    if (/\s/u.test(char)) {
      let end = index + 1;
      while (end < chars.length && /\s/u.test(chars[end])) end += 1;
      tokens.push(chars.slice(index, end).join(""));
      index = end;
      continue;
    }
    const code = char.codePointAt(0) ?? 0;
    if (isCjkCodePoint(code)) {
      tokens.push(char);
      index += 1;
      continue;
    }
    if (isLatinWordChar(char)) {
      let end = index + 1;
      while (end < chars.length) {
        const next = chars[end];
        if (isLatinWordChar(next)) {
          end += 1;
          continue;
        }
        if ((next === "-" || next === "'" || next === "’") && isLatinWordChar(chars[end + 1])) {
          end += 2;
          continue;
        }
        break;
      }
      tokens.push(chars.slice(index, end).join(""));
      index = end;
      continue;
    }
    tokens.push(char);
    index += 1;
  }
  return tokens;
}

function mergeInlineSegments(parts: InlineDiffSegment[]): InlineDiffSegment[] {
  const merged: InlineDiffSegment[] = [];
  for (const part of parts) {
    if (!part.text) continue;
    const previous = merged[merged.length - 1];
    if (previous?.type === part.type) previous.text += part.text;
    else merged.push({ ...part });
  }
  return merged;
}

function fallbackInlineDiff(beforeTokens: string[], afterTokens: string[]): InlineDiffSegment[] {
  let prefix = 0;
  while (prefix < beforeTokens.length && prefix < afterTokens.length && beforeTokens[prefix] === afterTokens[prefix]) prefix += 1;
  let beforeEnd = beforeTokens.length;
  let afterEnd = afterTokens.length;
  while (beforeEnd > prefix && afterEnd > prefix && beforeTokens[beforeEnd - 1] === afterTokens[afterEnd - 1]) {
    beforeEnd -= 1;
    afterEnd -= 1;
  }
  return mergeInlineSegments([
    { type: "equal", text: beforeTokens.slice(0, prefix).join("") },
    { type: "removed", text: beforeTokens.slice(prefix, beforeEnd).join("") },
    { type: "added", text: afterTokens.slice(prefix, afterEnd).join("") },
    { type: "equal", text: beforeTokens.slice(beforeEnd).join("") },
  ]);
}

/** Word-level for Latin text and character-level for CJK text, with deterministic LCS backtracking. */
export function diffInlineText(before: string, after: string): InlineDiffSegment[] {
  if (before === after) return before ? [{ type: "equal", text: before }] : [];
  const beforeTokens = tokenizeInlineText(before);
  const afterTokens = tokenizeInlineText(after);
  if (!beforeTokens.length) return afterTokens.length ? [{ type: "added", text: after }] : [];
  if (!afterTokens.length) return [{ type: "removed", text: before }];
  const rows = beforeTokens.length + 1;
  const columns = afterTokens.length + 1;
  if (rows * columns > 250_000) return fallbackInlineDiff(beforeTokens, afterTokens);

  const dp: Uint32Array[] = Array.from({ length: rows }, () => new Uint32Array(columns));
  for (let i = beforeTokens.length - 1; i >= 0; i -= 1) {
    for (let j = afterTokens.length - 1; j >= 0; j -= 1) {
      dp[i][j] = beforeTokens[i] === afterTokens[j]
        ? dp[i + 1][j + 1] + 1
        : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }

  const parts: InlineDiffSegment[] = [];
  let i = 0;
  let j = 0;
  while (i < beforeTokens.length && j < afterTokens.length) {
    if (beforeTokens[i] === afterTokens[j]) {
      parts.push({ type: "equal", text: beforeTokens[i] });
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      parts.push({ type: "removed", text: beforeTokens[i] });
      i += 1;
    } else {
      parts.push({ type: "added", text: afterTokens[j] });
      j += 1;
    }
  }
  while (i < beforeTokens.length) parts.push({ type: "removed", text: beforeTokens[i++] });
  while (j < afterTokens.length) parts.push({ type: "added", text: afterTokens[j++] });
  return mergeInlineSegments(parts);
}

/** Both graphs must be loaded through the same user's service and belong to the same variant. */
export function diffResumeVersions(before: DiffGraph, after: DiffGraph, mode: "audit" | "projection" = "audit"): ResumeDiffChange[] {
  if (mode === "projection") {
    const project = (graph: DiffGraph): DiffGraph => ({ ...graph, sections: graph.sections.filter((s) => !s.hiddenAt).map((s) => ({ ...s, items: s.items.filter((i) => !i.hiddenAt).map((i) => ({ ...i, expressions: i.expressions.filter((e) => !e.hiddenAt) })) })) });
    before = project(before); after = project(after);
  }
  const changes: ResumeDiffChange[] = [];
  const changed = (path: string, a: unknown, b: unknown, matched: "origin" | "fallback" = "origin") => {
    if (JSON.stringify(a) !== JSON.stringify(b)) changes.push({ path, type: "changed", before: a, after: b, matched });
  };
  changed("header", parseResumeHeaderSnapshot(before.headerSnapshot), parseResumeHeaderSnapshot(after.headerSnapshot));
  changed("layout", parseResumeLayoutConfig(before.layoutConfig), parseResumeLayoutConfig(after.layoutConfig));
  function rows<T extends Row>(a: T[], b: T[], path: string, fallback: (row: T) => string, compare: (a: T, b: T, path: string, matched: "origin" | "fallback") => void) {
    a = a.filter((x) => mode === "audit" || !x.hiddenAt);
    b = b.filter((x) => mode === "audit" || !x.hiddenAt);
    const used = new Set<string>();
    const pairs = new Map<string, T>();
    // id fallback is the lineage assigned to clones of pre-feature rows.
    for (const old of a) {
      const next = b.find((x) => !used.has(x.id) && (x.originRefId ?? x.id) === (old.originRefId ?? old.id));
      if (next) { pairs.set(old.id, next); used.add(next.id); }
    }
    const oldRest = a.filter((x) => !pairs.has(x.id));
    const newRest = b.filter((x) => !used.has(x.id));
    const fallbackPairs = new Set<string>();
    for (const key of new Set(oldRest.map(fallback))) {
      const olds = oldRest.filter((x) => fallback(x) === key);
      const news = newRest.filter((x) => fallback(x) === key);
      if (olds.length !== news.length) continue;
      olds.forEach((old, i) => { if (old.originRefId && news[i].originRefId) return; pairs.set(old.id, news[i]); used.add(news[i].id); fallbackPairs.add(old.id); });
    }
    for (const old of a) {
      const next = pairs.get(old.id), itemPath = `${path}/${old.originRefId ?? old.id}`;
      if (!next) { changes.push({ path: itemPath, type: "removed", before: old, matched: "fallback" }); continue; }
      const matched = fallbackPairs.has(old.id) ? "fallback" : "origin";
      if (old.sortOrder !== next.sortOrder) changes.push({ path: itemPath, type: "moved", before: old.sortOrder, after: next.sortOrder, matched });
      if (mode === "audit") changed(`${itemPath}/hidden`, Boolean(old.hiddenAt), Boolean(next.hiddenAt), matched);
      compare(old, next, itemPath, matched);
    }
    for (const next of b) if (!used.has(next.id)) changes.push({ path: `${path}/${next.originRefId ?? next.id}`, type: "added", after: next, matched: "fallback" });
  }
  rows(before.sections, after.sections, "sections", (x) => x.systemKind ?? normalize(x.title), (a, b, path, matched) => {
    changed(`${path}/title`, a.title, b.title, matched); changed(`${path}/kind`, a.systemKind, b.systemKind, matched);
    rows(a.items, b.items, path, (x) => x.careerMaterialItemId ?? `${x.itemKind}:${x.expressions.map((e) => normalize(e.content)).join("|")}`, (a, b, path, matched) => {
      changed(`${path}/material`, [a.careerMaterialItemId, a.itemKind, a.materialTitleSnapshot], [b.careerMaterialItemId, b.itemKind, b.materialTitleSnapshot], matched);
      const beforeMeta = resolveResumeItemMeta(a);
      const afterMeta = resolveResumeItemMeta(b);
      for (const field of ITEM_META_DIFF_FIELDS) changed(`${path}/itemMeta/${field}`, beforeMeta[field], afterMeta[field], matched);
      rows(a.expressions, b.expressions, path, (x) => x.evidenceLinks.map((l) => l.careerEvidenceId).sort().join("|") || `${x.kind}:${normalize(x.content)}`, (a, b, path, matched) => {
        changed(`${path}/content`, a.content, b.content, matched); changed(`${path}/kind`, a.kind, b.kind, matched);
        const links = (e: Expression) => e.evidenceLinks.map((l) => [l.careerEvidenceId, l.evidenceHashSnapshot ?? l.evidenceContentSnapshot]).sort((a,b) => String(a[0]).localeCompare(String(b[0])));
        changed(`${path}/evidence`, links(a), links(b), matched);
      });
    });
  });
  return changes;
}

type IndexedEntity = {
  kind: "section" | "item" | "expression";
  key: string;
  label: string;
  sectionKey: string;
  itemKey?: string;
  sectionTitle: string;
  itemTitle?: string | null;
  position: number;
  row: Row;
};

function compactText(value: string | null | undefined, maxLength = 90): string {
  const text = normalize(value ?? "");
  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text;
}

function itemLabel(item: Item): string {
  const meta = resolveResumeItemMeta(item);
  return compactText([meta.primaryTitle, meta.secondaryTitle].filter(Boolean).join(" · ") || item.materialTitleSnapshot || item.expressions[0]?.content || "Untitled item");
}

function entityKeys(row: Row): string[] {
  return [...new Set([row.id, row.originRefId].filter((value): value is string => Boolean(value)))];
}

function indexGraph(graph: DiffGraph | null | undefined): Map<string, IndexedEntity> {
  const index = new Map<string, IndexedEntity>();
  if (!graph) return index;
  for (const [sectionIndex, section] of graph.sections.entries()) {
    const sectionEntity: IndexedEntity = {
      kind: "section",
      key: section.originRefId ?? section.id,
      label: compactText(section.title),
      sectionKey: section.originRefId ?? section.id,
      sectionTitle: section.title,
      position: sectionIndex + 1,
      row: section,
    };
    for (const key of entityKeys(section)) if (!index.has(key)) index.set(key, sectionEntity);
    for (const [itemIndex, item] of section.items.entries()) {
      const label = itemLabel(item);
      const itemEntity: IndexedEntity = {
        kind: "item",
        key: item.originRefId ?? item.id,
        label,
        sectionKey: sectionEntity.key,
        itemKey: item.originRefId ?? item.id,
        sectionTitle: section.title,
        itemTitle: label,
        position: itemIndex + 1,
        row: item,
      };
      for (const key of entityKeys(item)) if (!index.has(key)) index.set(key, itemEntity);
      for (const [expressionIndex, expression] of item.expressions.entries()) {
        const expressionEntity: IndexedEntity = {
          kind: "expression",
          key: expression.originRefId ?? expression.id,
          label: compactText(expression.content) || "Resume wording",
          sectionKey: sectionEntity.key,
          itemKey: itemEntity.key,
          sectionTitle: section.title,
          itemTitle: label,
          position: expressionIndex + 1,
          row: expression,
        };
        for (const key of entityKeys(expression)) if (!index.has(key)) index.set(key, expressionEntity);
      }
    }
  }
  return index;
}

function rowKeys(value: unknown): string[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  const row = value as Row;
  return entityKeys(row);
}

function lookupEntity(indexes: Map<string, IndexedEntity>[], key: string | undefined, change: ResumeDiffChange): IndexedEntity | null {
  if (!key) return null;
  for (const index of indexes) {
    const direct = index.get(key);
    if (direct) return direct;
  }
  for (const side of [change.before, change.after]) {
    for (const rowKey of rowKeys(side)) {
      if (rowKey !== key) continue;
      for (const index of indexes) {
        const direct = index.get(rowKey);
        if (direct) return direct;
      }
    }
  }
  return null;
}

function printableValue(value: unknown): string {
  if (value == null) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) {
    if (value.every((entry) => Array.isArray(entry))) return `${value.length}`;
    return value.map(printableValue).filter(Boolean).join("\n");
  }
  if (typeof value === "object") {
    const row = value as Record<string, unknown>;
    if ("content" in row && typeof row.content === "string") return row.content;
    if ("expressions" in row) {
      const meta = resolveResumeItemMeta(row as { itemMetaSnapshot?: string | null; materialTitleSnapshot?: string | null });
      const title = [meta.primaryTitle, meta.secondaryTitle].filter(Boolean).join(" · ") || printableValue(row.materialTitleSnapshot);
      const expressions = Array.isArray(row.expressions) ? row.expressions.map(printableValue).filter(Boolean).join("\n") : "";
      return [title, expressions].filter(Boolean).join("\n");
    }
    if ("items" in row) {
      const items = Array.isArray(row.items) ? row.items.map(printableValue).filter(Boolean).join("\n") : "";
      return [printableValue(row.title), items].filter(Boolean).join("\n");
    }
    return Object.entries(row)
      .filter(([key]) => !key.toLowerCase().endsWith("id") && !["sortOrder", "hiddenAt", "originRefId", "itemMetaSnapshot"].includes(key))
      .map(([key, entry]) => `${key}: ${printableValue(entry)}`)
      .filter((entry) => !entry.endsWith(": "))
      .join("\n");
  }
  return "";
}

function evidenceCount(value: unknown): number | undefined {
  return Array.isArray(value) ? value.length : undefined;
}

/**
 * Build the UI-facing, grouped representation of a raw structural diff. The raw
 * change list remains compatible for audit callers; this model removes internal
 * paths and turns ordering/hidden/text edits into presentation-ready semantics.
 */
export function buildResumeDiffModel(
  changes: ResumeDiffChange[],
  beforeGraph?: DiffGraph | null,
  afterGraph?: DiffGraph | null,
): ResumeDiffGroup[] {
  const beforeIndex = indexGraph(beforeGraph);
  const afterIndex = indexGraph(afterGraph);
  const preferredIndexes = (change: ResumeDiffChange) => change.type === "removed" ? [beforeIndex, afterIndex] : [afterIndex, beforeIndex];
  const groups = new Map<string, ResumeDiffGroup>();

  for (const change of changes) {
    const parts = change.path.split("/");
    const indexes = preferredIndexes(change);
    let entityKind: ResumeDiffEntityKind = "version";
    let entity: IndexedEntity | null = null;
    let entityDepth = 0;
    if (parts[0] === "sections") {
      const expression = lookupEntity(indexes, parts[3], change);
      const item = lookupEntity(indexes, parts[2], change);
      const section = lookupEntity(indexes, parts[1], change);
      if (expression?.kind === "expression") {
        entity = expression;
        entityKind = "expression";
        entityDepth = 4;
      } else if (item?.kind === "item") {
        entity = item;
        entityKind = "item";
        entityDepth = 3;
      } else if (section?.kind === "section") {
        entity = section;
        entityKind = "section";
        entityDepth = 2;
      }
    }

    const tail = entityDepth ? parts.slice(entityDepth) : [];
    let field = tail.length ? tail.join("/") : "entry";
    if (tail[0] === "itemMeta") field = `itemMeta.${tail[1] ?? "entry"}`;
    if (change.type === "moved") field = "order";
    if (change.path === "header") field = "header";
    if (change.path === "layout") field = "layout";

    const beforeEntity = lookupEntity([beforeIndex, afterIndex], parts[entityDepth - 1], change);
    const afterEntity = lookupEntity([afterIndex, beforeIndex], parts[entityDepth - 1], change);
    const beforeText = printableValue(change.before);
    const afterText = printableValue(change.after);
    const inlineComparable = ["content", "title"].includes(field) || field.startsWith("itemMeta.");
    const inlineSegments = inlineComparable && change.type === "changed"
      ? diffInlineText(typeof change.before === "string" ? change.before : "", typeof change.after === "string" ? change.after : "")
      : undefined;
    const numericPosition = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value + 1 : undefined;
    const entry: ResumeReadableDiffChange = {
      type: change.type,
      matched: change.matched,
      entityKind,
      field,
      label: entity?.label ?? (change.path === "header" ? "Personal information" : change.path === "layout" ? "Layout" : "Resume entry"),
      sectionTitle: entity?.sectionTitle ?? null,
      itemTitle: entity?.itemTitle ?? null,
      beforeText,
      afterText,
      inlineSegments,
      fromPosition: change.type === "moved" ? beforeEntity?.position ?? numericPosition(change.before) : undefined,
      toPosition: change.type === "moved" ? afterEntity?.position ?? numericPosition(change.after) : undefined,
      hiddenAfter: field === "hidden" && typeof change.after === "boolean" ? change.after : undefined,
      evidenceBeforeCount: field === "evidence" ? evidenceCount(change.before) : undefined,
      evidenceAfterCount: field === "evidence" ? evidenceCount(change.after) : undefined,
    };

    const groupKey = entity ? `${entity.sectionKey}/${entity.itemKey ?? ""}` : "version";
    const existing = groups.get(groupKey);
    if (existing) existing.entries.push(entry);
    else groups.set(groupKey, {
      key: groupKey,
      sectionTitle: entity?.sectionTitle ?? null,
      itemTitle: entity?.itemTitle ?? null,
      entries: [entry],
    });
  }
  return [...groups.values()];
}
