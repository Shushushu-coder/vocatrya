import type { ExpressionRow, ItemRow, SectionRow, VersionGraph } from "./resumeEditorTypes";

export function isTemporaryResumeId(id: string): boolean {
  return id.startsWith("tmp-");
}

export function createTemporaryResumeId(kind: "expression" | "item"): string {
  const random = typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return `tmp-${kind}-${random}`;
}

function reindex<T extends { id: string; sortOrder: number }>(rows: T[]): T[] {
  return rows.map((row, index) => row.sortOrder === index ? row : { ...row, sortOrder: index });
}

export function orderRowsByIds<T extends { id: string; sortOrder: number }>(rows: T[], orderedIds: string[]): T[] {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const ordered = orderedIds.map((id) => byId.get(id)).filter((row): row is T => Boolean(row));
  const orderedSet = new Set(ordered.map((row) => row.id));
  return reindex([...ordered, ...rows.filter((row) => !orderedSet.has(row.id))]);
}

export function reorderSectionsInGraph(graph: VersionGraph, orderedIds: string[]): VersionGraph {
  return { ...graph, sections: orderRowsByIds(graph.sections, orderedIds) };
}

export function reorderItemsInGraph(graph: VersionGraph, sectionId: string, orderedIds: string[]): VersionGraph {
  return {
    ...graph,
    sections: graph.sections.map((section) => section.id === sectionId
      ? { ...section, items: orderRowsByIds(section.items, orderedIds) }
      : section),
  };
}

export function reorderExpressionsInGraph(graph: VersionGraph, itemId: string, orderedIds: string[]): VersionGraph {
  return updateItemInGraph(graph, itemId, (item) => ({ ...item, expressions: orderRowsByIds(item.expressions, orderedIds) }));
}

export function updateSectionInGraph(graph: VersionGraph, sectionId: string, updater: (section: SectionRow) => SectionRow): VersionGraph {
  return {
    ...graph,
    sections: graph.sections.map((section) => section.id === sectionId ? updater(section) : section),
  };
}

export function updateItemInGraph(graph: VersionGraph, itemId: string, updater: (item: ItemRow) => ItemRow): VersionGraph {
  return {
    ...graph,
    sections: graph.sections.map((section) => ({
      ...section,
      items: section.items.map((item) => item.id === itemId ? updater(item) : item),
    })),
  };
}

export function updateExpressionInGraph(graph: VersionGraph, expressionId: string, updater: (expression: ExpressionRow) => ExpressionRow): VersionGraph {
  return {
    ...graph,
    sections: graph.sections.map((section) => ({
      ...section,
      items: section.items.map((item) => ({
        ...item,
        expressions: item.expressions.map((expression) => expression.id === expressionId ? updater(expression) : expression),
      })),
    })),
  };
}

export function setResumeRowHiddenInGraph(graph: VersionGraph, kind: "section" | "item" | "expression", id: string, hidden: boolean): VersionGraph {
  const hiddenAt = hidden ? new Date().toISOString() : null;
  if (kind === "section") return updateSectionInGraph(graph, id, (section) => ({ ...section, hiddenAt }));
  if (kind === "item") return updateItemInGraph(graph, id, (item) => ({ ...item, hiddenAt }));
  return updateExpressionInGraph(graph, id, (expression) => ({ ...expression, hiddenAt }));
}

export function insertExpressionInGraph(graph: VersionGraph, itemId: string, expression: ExpressionRow, index?: number): VersionGraph {
  return updateItemInGraph(graph, itemId, (item) => {
    const insertAt = Math.max(0, Math.min(index ?? item.expressions.length, item.expressions.length));
    const expressions = [...item.expressions];
    expressions.splice(insertAt, 0, expression);
    return { ...item, expressions: reindex(expressions) };
  });
}

export function removeExpressionFromGraph(graph: VersionGraph, expressionId: string): {
  graph: VersionGraph;
  removed: ExpressionRow | null;
  itemId: string | null;
  index: number;
} {
  let removed: ExpressionRow | null = null;
  let parentItemId: string | null = null;
  let removedIndex = -1;
  const next = {
    ...graph,
    sections: graph.sections.map((section) => ({
      ...section,
      items: section.items.map((item) => {
        const index = item.expressions.findIndex((expression) => expression.id === expressionId);
        if (index < 0) return item;
        removed = item.expressions[index];
        parentItemId = item.id;
        removedIndex = index;
        return { ...item, expressions: reindex(item.expressions.filter((expression) => expression.id !== expressionId)) };
      }),
    })),
  };
  return { graph: next, removed, itemId: parentItemId, index: removedIndex };
}

export function replaceExpressionIdInGraph(graph: VersionGraph, temporaryId: string, replacement: ExpressionRow): VersionGraph {
  return updateExpressionInGraph(graph, temporaryId, (expression) => ({
    ...expression,
    ...replacement,
    evidenceLinks: replacement.evidenceLinks ?? expression.evidenceLinks,
    evidenceStatus: replacement.evidenceLinks ? replacement.evidenceStatus : expression.evidenceStatus,
  }));
}

export function removeItemFromGraph(graph: VersionGraph, itemId: string): {
  graph: VersionGraph;
  removed: ItemRow | null;
  sectionId: string | null;
  index: number;
} {
  let removed: ItemRow | null = null;
  let parentSectionId: string | null = null;
  let removedIndex = -1;
  const next = {
    ...graph,
    sections: graph.sections.map((section) => {
      const index = section.items.findIndex((item) => item.id === itemId);
      if (index < 0) return section;
      removed = section.items[index];
      parentSectionId = section.id;
      removedIndex = index;
      return { ...section, items: reindex(section.items.filter((item) => item.id !== itemId)) };
    }),
  };
  return { graph: next, removed, sectionId: parentSectionId, index: removedIndex };
}

export function insertItemInGraph(graph: VersionGraph, sectionId: string, item: ItemRow, index?: number): VersionGraph {
  return updateSectionInGraph(graph, sectionId, (section) => {
    const insertAt = Math.max(0, Math.min(index ?? section.items.length, section.items.length));
    const items = [...section.items];
    items.splice(insertAt, 0, item);
    return { ...section, items: reindex(items) };
  });
}

export function moveItemInGraph(graph: VersionGraph, itemId: string, targetSectionId: string, beforeItemId: string | null): VersionGraph {
  const removal = removeItemFromGraph(graph, itemId);
  if (!removal.removed) return graph;
  const target = removal.graph.sections.find((section) => section.id === targetSectionId);
  if (!target) return graph;
  const beforeIndex = beforeItemId ? target.items.findIndex((item) => item.id === beforeItemId) : -1;
  return insertItemInGraph(removal.graph, targetSectionId, removal.removed, beforeIndex >= 0 ? beforeIndex : target.items.length);
}


export function mergeTemporaryRowsIntoGraph(serverGraph: VersionGraph, currentGraph: VersionGraph, isReconciled: (id: string) => boolean): VersionGraph {
  return {
    ...serverGraph,
    sections: serverGraph.sections.map((section) => {
      const currentSection = currentGraph.sections.find((row) => row.id === section.id);
      if (!currentSection) return section;
      const items = [...section.items];
      for (const currentItem of currentSection.items) {
        if (isTemporaryResumeId(currentItem.id)) {
          if (!isReconciled(currentItem.id) && !items.some((row) => row.id === currentItem.id)) {
            const insertAt = Math.max(0, Math.min(currentItem.sortOrder, items.length));
            items.splice(insertAt, 0, currentItem);
          }
          continue;
        }
        const itemIndex = items.findIndex((row) => row.id === currentItem.id);
        if (itemIndex < 0) continue;
        const serverItem = items[itemIndex];
        const expressions = [...serverItem.expressions];
        for (const expression of currentItem.expressions) {
          if (!isTemporaryResumeId(expression.id) || isReconciled(expression.id) || expressions.some((row) => row.id === expression.id)) continue;
          const insertAt = Math.max(0, Math.min(expression.sortOrder, expressions.length));
          expressions.splice(insertAt, 0, expression);
        }
        items[itemIndex] = { ...serverItem, expressions: reindex(expressions) };
      }
      return { ...section, items: reindex(items) };
    }),
  };
}

export function expressionLocation(graph: VersionGraph, expressionId: string): { item: ItemRow; index: number; expression: ExpressionRow } | null {
  for (const section of graph.sections) {
    for (const item of section.items) {
      const index = item.expressions.findIndex((expression) => expression.id === expressionId);
      if (index >= 0) return { item, index, expression: item.expressions[index] };
    }
  }
  return null;
}

export function stripPastedBulletLines(text: string, maxItems = 20): string[] {
  if (!/\r?\n/.test(text)) return [];
  return text
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*(?:[-*•·▪●]|\d+[.、)])\s*/, "").trim())
    .filter(Boolean)
    .slice(0, maxItems);
}
