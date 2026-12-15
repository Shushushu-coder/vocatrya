import type { DeckTheme } from "./themes";
import type {
  DecisionTreeSlide,
  DeckSlide,
  RetroCompareSlide,
  StageFlowSlide,
  StarOverviewSlide,
  SwimlaneSopSlide,
} from "./schema";

export type SceneBox = {
  x: number;
  y: number;
  w: number;
  h: number;
};

export type ScenePoint = {
  x: number;
  y: number;
};

export type SceneShapeKind = "rect" | "roundRect" | "diamond" | "ellipse";
export type SceneColorRole =
  | "pageBackground"
  | "title"
  | "text"
  | "muted"
  | "faint"
  | "accent"
  | "accentSoft"
  | "accentText"
  | "panel"
  | "panelBorder"
  | "nodeFill"
  | "nodeBorder"
  | "nodeText"
  | "milestoneFill"
  | "headerFill"
  | "headerText"
  | "laneFill"
  | "laneText"
  | "conditionFill"
  | "line"
  | "before"
  | "rootCause"
  | "after"
  | "transparent";

export type SceneShape = {
  id: string;
  kind: SceneShapeKind;
  box: SceneBox;
  fillRole: SceneColorRole;
  lineRole: SceneColorRole;
  lineWidth?: number;
};

export type SceneText = {
  id: string;
  path?: string;
  text: string;
  box: SceneBox;
  fontSize: number;
  fontWeight: "regular" | "medium" | "bold";
  colorRole: SceneColorRole;
  align: "left" | "center" | "right";
  valign: "top" | "middle" | "bottom";
  lineHeight: number;
  editable: boolean;
};

export type SceneConnector = {
  id: string;
  points: ScenePoint[];
  colorRole: SceneColorRole;
  width: number;
  arrowEnd: boolean;
  dashed?: boolean;
};

export type LayoutScene = {
  width: number;
  height: number;
  shapes: SceneShape[];
  connectors: SceneConnector[];
  texts: SceneText[];
};

export type DeckSceneCopy = {
  contextTitle: string;
  solutionTitle: string;
  resultsTitle: string;
  keyMilestoneLabel: string;
  deliverableLabel: string;
  deliverySummaryTitle: string;
  triggerLabel: string;
  beforeTitle: string;
  rootCauseTitle: string;
  afterTitle: string;
  pageLabel: (page: number, total: number) => string;
};

const FALLBACK_COPY = {
  contextTitle: "Situation / Task",
  solutionTitle: "Action",
  resultsTitle: "Result",
  keyMilestoneLabel: "Key milestone",
  deliverableLabel: "Deliverable",
  deliverySummaryTitle: "Delivery summary",
  triggerLabel: "Trigger",
  beforeTitle: "Before: pain points",
  rootCauseTitle: "Root cause",
  afterTitle: "After: standard SOP",
};

function translateOrFallback(t: (key: string) => string, key: string): string {
  const value = t(key);
  const fallback = FALLBACK_COPY[key.replace(/^decks\.canvas\./, "") as keyof typeof FALLBACK_COPY];
  return value === key ? fallback : value;
}

export function createDeckSceneCopy(t: (key: string) => string): DeckSceneCopy {
  return {
    contextTitle: translateOrFallback(t, "decks.canvas.contextTitle"),
    solutionTitle: translateOrFallback(t, "decks.canvas.solutionTitle"),
    resultsTitle: translateOrFallback(t, "decks.canvas.resultsTitle"),
    keyMilestoneLabel: translateOrFallback(t, "decks.canvas.keyMilestoneLabel"),
    deliverableLabel: translateOrFallback(t, "decks.canvas.deliverableLabel"),
    deliverySummaryTitle: translateOrFallback(t, "decks.canvas.deliverySummaryTitle"),
    triggerLabel: translateOrFallback(t, "decks.canvas.triggerLabel"),
    beforeTitle: translateOrFallback(t, "decks.canvas.beforeTitle"),
    rootCauseTitle: translateOrFallback(t, "decks.canvas.rootCauseTitle"),
    afterTitle: translateOrFallback(t, "decks.canvas.afterTitle"),
    pageLabel: (page, total) => `${page} / ${total}`,
  };
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

function box(x: number, y: number, w: number, h: number): SceneBox {
  return { x: round(x), y: round(y), w: round(w), h: round(h) };
}

function estimateUnits(text: string): number {
  let units = 0;
  for (const char of text) {
    if (char === "\n") continue;
    // ASCII and punctuation are narrower than a CJK glyph. Using the broad
    // glyph as the unit keeps the worst case conservative for Chinese decks.
    units += char.charCodeAt(0) < 128 ? 0.56 : 1;
  }
  return units;
}

export function fitFontSize(
  text: string,
  target: SceneBox,
  baseSize: number,
  minSize = 8,
  lineHeight = 1.28,
): number {
  if (!text.trim()) return baseSize;
  const paragraphs = text.split(/\r?\n/);
  for (let size = baseSize; size >= minSize; size -= 0.5) {
    // D8 requires at least 15% spare room in both dimensions. Dividing the
    // available box by 1.15 reserves that slack before estimating wrapping.
    const widthBudget = target.w / 1.15;
    const unitsPerLine = Math.max(1, widthBudget / size);
    const lines = paragraphs.reduce(
      (sum, paragraph) => sum + Math.max(1, Math.ceil(estimateUnits(paragraph) / unitsPerLine)),
      0,
    );
    const heightWithSlack = lines * size * lineHeight * 1.15;
    if (heightWithSlack <= target.h) return Math.round(size * 10) / 10;
  }
  return minSize;
}

function addShape(
  scene: LayoutScene,
  id: string,
  kind: SceneShapeKind,
  shapeBox: SceneBox,
  fillRole: SceneColorRole,
  lineRole: SceneColorRole = "transparent",
  lineWidth = 1,
): void {
  scene.shapes.push({ id, kind, box: shapeBox, fillRole, lineRole, lineWidth });
}

function addConnector(
  scene: LayoutScene,
  id: string,
  points: ScenePoint[],
  arrowEnd = false,
  colorRole: SceneColorRole = "line",
  width = 1.5,
  dashed = false,
): void {
  scene.connectors.push({
    id,
    points: points.map((point) => ({ x: round(point.x), y: round(point.y) })),
    colorRole,
    width,
    arrowEnd,
    dashed,
  });
}

function addText(
  scene: LayoutScene,
  options: {
    id: string;
    path?: string;
    text: string;
    box: SceneBox;
    fontSize: number;
    fontWeight?: "regular" | "medium" | "bold";
    colorRole?: SceneColorRole;
    align?: "left" | "center" | "right";
    valign?: "top" | "middle" | "bottom";
    editable?: boolean;
    minFontSize?: number;
    lineHeight?: number;
  },
): void {
  const lineHeight = options.lineHeight ?? 1.28;
  scene.texts.push({
    id: options.id,
    path: options.path,
    text: options.text,
    box: options.box,
    fontSize: fitFontSize(
      options.text,
      options.box,
      options.fontSize,
      options.minFontSize ?? 8,
      lineHeight,
    ),
    fontWeight: options.fontWeight ?? "regular",
    colorRole: options.colorRole ?? "text",
    align: options.align ?? "left",
    valign: options.valign ?? "top",
    lineHeight,
    editable: options.editable ?? Boolean(options.path),
  });
}

function createScene(theme: DeckTheme): LayoutScene {
  return {
    width: theme.canvas.width,
    height: theme.canvas.height,
    shapes: [],
    connectors: [],
    texts: [],
  };
}

function addHeader(
  scene: LayoutScene,
  slide: DeckSlide,
  theme: DeckTheme,
  page: number,
  total: number,
  copy: DeckSceneCopy,
): void {
  const c = theme.canvas;
  const contentX = c.marginX;
  const contentWidth = c.width - c.marginX * 2;
  addShape(scene, "header-accent", "rect", box(c.marginX, c.titleY + 2, 6, 52), "accent");
  addText(scene, {
    id: "slide-title",
    path: "title",
    text: slide.title,
    box: box(contentX + 18, c.titleY, contentWidth - 190, 40),
    fontSize: 27,
    fontWeight: "bold",
    colorRole: "title",
    valign: "middle",
    minFontSize: 16,
  });
  addText(scene, {
    id: "slide-takeaway",
    path: "takeaway",
    text: slide.takeaway,
    box: box(contentX + 18, c.titleY + 42, contentWidth - 190, 24),
    fontSize: 13.5,
    colorRole: "muted",
    valign: "middle",
    minFontSize: 9,
  });
  addText(scene, {
    id: "slide-page",
    text: copy.pageLabel(page, total),
    box: box(c.width - c.marginX - 92, c.footerY, 92, 18),
    fontSize: 10,
    colorRole: "muted",
    align: "right",
    valign: "middle",
    editable: false,
  });
  addConnector(
    scene,
    "header-rule",
    [
      { x: c.marginX, y: c.contentY - 10 },
      { x: c.width - c.marginX, y: c.contentY - 10 },
    ],
    false,
    "faint",
    1,
  );
}

function buildStarOverview(
  scene: LayoutScene,
  slide: StarOverviewSlide,
  theme: DeckTheme,
  copy: DeckSceneCopy,
): void {
  const c = theme.canvas;
  const content = box(c.marginX, c.contentY, c.width - c.marginX * 2, c.contentHeight);
  const gap = 20;
  const colW = (content.w - gap * 2) / 3;
  const columns = [
    { title: copy.contextTitle, items: slide.contextItems, path: "contextItems" },
    { title: copy.solutionTitle, items: slide.solutionHighlights, path: "solutionHighlights" },
  ];

  columns.forEach((column, columnIndex) => {
    const x = content.x + columnIndex * (colW + gap);
    addShape(scene, `star-panel-${columnIndex}`, "roundRect", box(x, content.y, colW, content.h), "panel", "panelBorder");
    addText(scene, {
      id: `star-heading-${columnIndex}`,
      text: column.title,
      box: box(x + 16, content.y + 12, colW - 32, 28),
      fontSize: 15,
      fontWeight: "bold",
      colorRole: "accent",
      valign: "middle",
      editable: false,
    });
    const availableH = content.h - 62;
    const itemGap = 10;
    const rowH = (availableH - itemGap * (column.items.length - 1)) / column.items.length;
    column.items.forEach((item, index) => {
      const rowY = content.y + 50 + index * (rowH + itemGap);
      addShape(scene, `star-item-bg-${columnIndex}-${index}`, "roundRect", box(x + 12, rowY, colW - 24, rowH), "accentSoft", "transparent");
      addShape(scene, `star-item-dot-${columnIndex}-${index}`, "ellipse", box(x + 22, rowY + 12, 8, 8), "accent");
      addText(scene, {
        id: `star-item-${columnIndex}-${index}`,
        path: `${column.path}.${index}`,
        text: item,
        box: box(x + 38, rowY + 7, colW - 62, rowH - 14),
        fontSize: 13,
        colorRole: "text",
        valign: "middle",
      });
    });
  });

  const x = content.x + (colW + gap) * 2;
  addShape(scene, "star-metrics-panel", "roundRect", box(x, content.y, colW, content.h), "panel", "panelBorder");
  addText(scene, {
    id: "star-metrics-heading",
    text: copy.resultsTitle,
    box: box(x + 16, content.y + 12, colW - 32, 28),
    fontSize: 15,
    fontWeight: "bold",
    colorRole: "accent",
    valign: "middle",
    editable: false,
  });
  const innerX = x + 12;
  const innerW = colW - 24;
  const gridGap = 10;
  const rows = Math.ceil(slide.metrics.length / 2);
  const cardW = (innerW - gridGap) / 2;
  const cardH = (content.h - 62 - gridGap * (rows - 1)) / rows;
  slide.metrics.forEach((metric, index) => {
    const row = Math.floor(index / 2);
    const col = index % 2;
    const cardX = innerX + col * (cardW + gridGap);
    const cardY = content.y + 50 + row * (cardH + gridGap);
    addShape(scene, `metric-card-${index}`, "roundRect", box(cardX, cardY, cardW, cardH), "accentSoft", "transparent");
    addText(scene, {
      id: `metric-value-${index}`,
      path: `metrics.${index}.value`,
      text: metric.value,
      box: box(cardX + 10, cardY + 18, cardW - 20, 38),
      fontSize: 23,
      fontWeight: "bold",
      colorRole: "accent",
      align: "center",
      valign: "middle",
      minFontSize: 11,
    });
    addText(scene, {
      id: `metric-label-${index}`,
      path: `metrics.${index}.label`,
      text: metric.label,
      box: box(cardX + 10, cardY + 60, cardW - 20, 40),
      fontSize: 11.5,
      fontWeight: "medium",
      colorRole: "text",
      align: "center",
      valign: "middle",
    });
    if (metric.note !== undefined) {
      addText(scene, {
        id: `metric-note-${index}`,
        path: `metrics.${index}.note`,
        text: metric.note,
        box: box(cardX + 10, cardY + 102, cardW - 20, Math.max(24, cardH - 112)),
        fontSize: 9.5,
        colorRole: "muted",
        align: "center",
        valign: "top",
      });
    }
  });
}

function buildStageFlow(
  scene: LayoutScene,
  slide: StageFlowSlide,
  theme: DeckTheme,
  copy: DeckSceneCopy,
): void {
  const c = theme.canvas;
  const content = box(c.marginX, c.contentY, c.width - c.marginX * 2, c.contentHeight);
  const count = slide.stages.length;
  const gap = count >= 5 ? 12 : 18;
  const cardW = (content.w - gap * (count - 1)) / count;
  const cardH = 356;
  const cardY = content.y + 8;

  slide.stages.forEach((stage, index) => {
    const x = content.x + index * (cardW + gap);
    if (index < count - 1) {
      addConnector(
        scene,
        `stage-arrow-${index}`,
        [
          { x: x + cardW + 2, y: cardY + 166 },
          { x: x + cardW + gap - 2, y: cardY + 166 },
        ],
        true,
        "accent",
        2,
      );
    }
    addShape(
      scene,
      `stage-card-${index}`,
      "roundRect",
      box(x, cardY, cardW, cardH),
      stage.isKeyMilestone ? "accentSoft" : "panel",
      stage.isKeyMilestone ? "accent" : "panelBorder",
      stage.isKeyMilestone ? 2 : 1,
    );
    addShape(scene, `stage-number-bg-${index}`, "ellipse", box(x + 14, cardY + 14, 30, 30), "accent");
    addText(scene, {
      id: `stage-number-${index}`,
      text: `${index + 1}`,
      box: box(x + 14, cardY + 14, 30, 30),
      fontSize: 13,
      fontWeight: "bold",
      colorRole: "accentText",
      align: "center",
      valign: "middle",
      editable: false,
    });
    addText(scene, {
      id: `stage-title-${index}`,
      path: `stages.${index}.title`,
      text: stage.title,
      box: box(x + 54, cardY + 10, cardW - 68, 42),
      fontSize: 15,
      fontWeight: "bold",
      colorRole: "title",
      valign: "middle",
      minFontSize: 9,
    });
    if (stage.isKeyMilestone) {
      addText(scene, {
        id: `stage-key-${index}`,
        text: copy.keyMilestoneLabel,
        box: box(x + 14, cardY + 52, cardW - 28, 18),
        fontSize: 9,
        fontWeight: "medium",
        colorRole: "accent",
        editable: false,
      });
    }
    addText(scene, {
      id: `stage-summary-${index}`,
      path: `stages.${index}.summary`,
      text: stage.summary,
      box: box(x + 14, cardY + 76, cardW - 28, 158),
      fontSize: 12,
      colorRole: "text",
    });
    addText(scene, {
      id: `stage-deliverable-label-${index}`,
      text: copy.deliverableLabel,
      box: box(x + 14, cardY + 246, cardW - 28, 18),
      fontSize: 9.5,
      fontWeight: "bold",
      colorRole: "muted",
      editable: false,
    });
    addShape(scene, `stage-deliverable-bg-${index}`, "roundRect", box(x + 12, cardY + 268, cardW - 24, 72), "accentSoft", "transparent");
    addText(scene, {
      id: `stage-deliverable-${index}`,
      path: `stages.${index}.deliverable`,
      text: stage.deliverable ?? "",
      box: box(x + 20, cardY + 275, cardW - 40, 58),
      fontSize: 11.5,
      fontWeight: "medium",
      colorRole: "accent",
      valign: "middle",
    });
  });

  const summaryY = cardY + cardH + 24;
  const summaryH = content.y + content.h - summaryY;
  addShape(scene, "delivery-summary-bg", "roundRect", box(content.x, summaryY, content.w, summaryH), "accentSoft", "transparent");
  addText(scene, {
    id: "delivery-summary-title",
    text: copy.deliverySummaryTitle,
    box: box(content.x + 16, summaryY + 10, 150, 24),
    fontSize: 13,
    fontWeight: "bold",
    colorRole: "accent",
    valign: "middle",
    editable: false,
  });
  const chipGap = 8;
  const chipX = content.x + 174;
  const chipW = (content.w - 190 - chipGap * (count - 1)) / count;
  slide.stages.forEach((stage, index) => {
    const x = chipX + index * (chipW + chipGap);
    addShape(scene, `delivery-chip-${index}`, "roundRect", box(x, summaryY + 12, chipW, summaryH - 24), "panel", "panelBorder");
    addText(scene, {
      id: `delivery-chip-text-${index}`,
      text: stage.deliverable ?? stage.title,
      box: box(x + 8, summaryY + 18, chipW - 16, summaryH - 36),
      fontSize: 10.5,
      colorRole: "text",
      align: "center",
      valign: "middle",
      editable: false,
    });
  });
}

function nodeBoxFor(
  slide: SwimlaneSopSlide,
  node: SwimlaneSopSlide["nodes"][number],
  gridX: number,
  gridY: number,
  leftLabelW: number,
  headerH: number,
  laneH: number,
  colW: number,
): SceneBox {
  const laneIndex = slide.lanes.findIndex((lane) => lane.id === node.laneId);
  const nodeH = Math.min(92, laneH - 22);
  const nodeW = colW - 24;
  const x = gridX + leftLabelW + node.colIndex * colW + 12;
  const y = gridY + headerH + laneIndex * laneH + (laneH - nodeH) / 2;
  return box(x, y, nodeW, nodeH);
}

function buildSwimlaneSop(
  scene: LayoutScene,
  slide: SwimlaneSopSlide,
  theme: DeckTheme,
): void {
  const c = theme.canvas;
  const gridX = c.marginX;
  const gridY = c.contentY + 2;
  const gridW = c.width - c.marginX * 2;
  const gridH = c.contentHeight - 8;
  const leftLabelW = 112;
  const headerH = 44;
  const laneH = (gridH - headerH) / slide.lanes.length;
  const colW = (gridW - leftLabelW) / slide.columns.length;

  addShape(scene, "swimlane-frame", "roundRect", box(gridX, gridY, gridW, gridH), "panel", "panelBorder");
  slide.columns.forEach((column, columnIndex) => {
    const x = gridX + leftLabelW + columnIndex * colW;
    addShape(scene, `swimlane-header-${columnIndex}`, "rect", box(x, gridY, colW, headerH), "headerFill", "panelBorder");
    addText(scene, {
      id: `swimlane-column-${columnIndex}`,
      path: `columns.${columnIndex}.title`,
      text: column.title,
      box: box(x + 8, gridY + 7, colW - 16, headerH - 14),
      fontSize: 12.5,
      fontWeight: "bold",
      colorRole: "headerText",
      align: "center",
      valign: "middle",
    });
  });
  slide.lanes.forEach((lane, laneIndex) => {
    const y = gridY + headerH + laneIndex * laneH;
    addShape(scene, `swimlane-lane-${laneIndex}`, "rect", box(gridX, y, leftLabelW, laneH), "laneFill", "panelBorder");
    addText(scene, {
      id: `swimlane-lane-title-${laneIndex}`,
      path: `lanes.${laneIndex}.title`,
      text: lane.title,
      box: box(gridX + 8, y + 8, leftLabelW - 16, laneH - 16),
      fontSize: 12.5,
      fontWeight: "bold",
      colorRole: "laneText",
      align: "center",
      valign: "middle",
    });
    addConnector(scene, `swimlane-row-line-${laneIndex}`, [
      { x: gridX, y },
      { x: gridX + gridW, y },
    ], false, "panelBorder", 1);
  });
  for (let columnIndex = 0; columnIndex <= slide.columns.length; columnIndex += 1) {
    const x = gridX + leftLabelW + columnIndex * colW;
    addConnector(scene, `swimlane-col-line-${columnIndex}`, [
      { x, y: gridY },
      { x, y: gridY + gridH },
    ], false, "panelBorder", 1);
  }

  const nodeBoxes = new Map<string, SceneBox>();
  slide.nodes.forEach((node) => {
    nodeBoxes.set(node.id, nodeBoxFor(slide, node, gridX, gridY, leftLabelW, headerH, laneH, colW));
  });
  slide.nodes.forEach((node) => {
    const source = nodeBoxes.get(node.id);
    if (!source) return;
    node.nextIds.forEach((nextId, connectorIndex) => {
      const target = nodeBoxes.get(nextId);
      if (!target || nextId === node.id) return;
      addConnector(
        scene,
        `swimlane-edge-${node.id}-${connectorIndex}`,
        [
          { x: source.x + source.w, y: source.y + source.h / 2 },
          { x: target.x, y: target.y + target.h / 2 },
        ],
        true,
        "line",
        1.6,
      );
    });
  });

  slide.nodes.forEach((node, nodeIndex) => {
    const nodeBox = nodeBoxes.get(node.id);
    if (!nodeBox) return;
    addShape(scene, `swimlane-node-${nodeIndex}`, "roundRect", nodeBox, "nodeFill", "nodeBorder", 1.4);
    addText(scene, {
      id: `swimlane-node-title-${nodeIndex}`,
      path: `nodes.${nodeIndex}.title`,
      text: node.title,
      box: box(nodeBox.x + 9, nodeBox.y + 7, nodeBox.w - 18, 28),
      fontSize: 11.5,
      fontWeight: "bold",
      colorRole: "nodeText",
      align: "center",
      valign: "middle",
      minFontSize: 8,
    });
    addText(scene, {
      id: `swimlane-node-detail-${nodeIndex}`,
      path: `nodes.${nodeIndex}.detail`,
      text: node.detail ?? "",
      box: box(nodeBox.x + 9, nodeBox.y + 38, nodeBox.w - 18, nodeBox.h - 46),
      fontSize: 9.5,
      colorRole: "muted",
      align: "center",
      valign: "top",
      minFontSize: 7.5,
    });
  });
}

function buildDecisionTree(
  scene: LayoutScene,
  slide: DecisionTreeSlide,
  theme: DeckTheme,
  copy: DeckSceneCopy,
): void {
  const c = theme.canvas;
  const content = box(c.marginX, c.contentY, c.width - c.marginX * 2, c.contentHeight);
  const triggerBox = box(content.x, content.y + 208, 218, 132);
  const conditionBox = box(content.x + 292, content.y + 166, 210, 210);
  const branchX = content.x + 584;
  const branchW = content.x + content.w - branchX;
  const branchGap = 16;
  const branchH = (content.h - branchGap * (slide.branches.length - 1)) / slide.branches.length;

  addShape(scene, "decision-trigger-bg", "roundRect", triggerBox, "panel", "panelBorder");
  addText(scene, {
    id: "decision-trigger-label",
    text: copy.triggerLabel,
    box: box(triggerBox.x + 14, triggerBox.y + 10, triggerBox.w - 28, 20),
    fontSize: 10,
    fontWeight: "bold",
    colorRole: "muted",
    editable: false,
  });
  addText(scene, {
    id: "decision-trigger",
    path: "trigger",
    text: slide.trigger,
    box: box(triggerBox.x + 14, triggerBox.y + 36, triggerBox.w - 28, triggerBox.h - 48),
    fontSize: 12,
    fontWeight: "medium",
    colorRole: "text",
    valign: "middle",
    align: "center",
  });

  addConnector(scene, "decision-trigger-edge", [
    { x: triggerBox.x + triggerBox.w, y: triggerBox.y + triggerBox.h / 2 },
    { x: conditionBox.x + 8, y: conditionBox.y + conditionBox.h / 2 },
  ], true, "line", 1.8);

  addShape(scene, "decision-condition", "diamond", conditionBox, "conditionFill", "accent", 1.8);
  addText(scene, {
    id: "decision-condition-text",
    path: "condition",
    text: slide.condition,
    box: box(conditionBox.x + 42, conditionBox.y + 60, conditionBox.w - 84, conditionBox.h - 120),
    fontSize: 12.5,
    fontWeight: "bold",
    colorRole: "title",
    align: "center",
    valign: "middle",
    minFontSize: 8,
  });

  slide.branches.forEach((branch, branchIndex) => {
    const y = content.y + branchIndex * (branchH + branchGap);
    const branchBox = box(branchX, y, branchW, branchH);
    addConnector(scene, `decision-branch-edge-${branchIndex}`, [
      { x: conditionBox.x + conditionBox.w - 8, y: conditionBox.y + conditionBox.h / 2 },
      { x: branchBox.x, y: branchBox.y + branchBox.h / 2 },
    ], true, "line", 1.8);
    addShape(scene, `decision-branch-${branchIndex}`, "roundRect", branchBox, "panel", "panelBorder");
    addShape(scene, `decision-label-bg-${branchIndex}`, "roundRect", box(branchBox.x + 12, branchBox.y + 12, 112, 30), "accentSoft", "transparent");
    addText(scene, {
      id: `decision-label-${branchIndex}`,
      path: `branches.${branchIndex}.conditionLabel`,
      text: branch.conditionLabel,
      box: box(branchBox.x + 18, branchBox.y + 16, 100, 22),
      fontSize: 10.5,
      fontWeight: "bold",
      colorRole: "accent",
      align: "center",
      valign: "middle",
      minFontSize: 8,
    });
    addText(scene, {
      id: `decision-action-${branchIndex}`,
      path: `branches.${branchIndex}.actionTitle`,
      text: branch.actionTitle,
      box: box(branchBox.x + 138, branchBox.y + 10, branchBox.w - 152, 34),
      fontSize: 13.5,
      fontWeight: "bold",
      colorRole: "title",
      valign: "middle",
      minFontSize: 8,
    });

    const columns = branch.steps.length > 3 ? 2 : 1;
    const rows = Math.ceil(branch.steps.length / columns);
    const stepGap = 6;
    const stepsX = branchBox.x + 138;
    const stepsW = branchBox.w - 152;
    const stepW = (stepsW - stepGap * (columns - 1)) / columns;
    const stepsY = branchBox.y + 50;
    const stepsH = branchBox.y + branchBox.h - stepsY - 10;
    const stepH = (stepsH - stepGap * (rows - 1)) / rows;
    branch.steps.forEach((step, stepIndex) => {
      const row = Math.floor(stepIndex / columns);
      const col = stepIndex % columns;
      const x = stepsX + col * (stepW + stepGap);
      const stepY = stepsY + row * (stepH + stepGap);
      addShape(scene, `decision-step-dot-${branchIndex}-${stepIndex}`, "ellipse", box(x, stepY + Math.max(4, stepH / 2 - 3), 6, 6), "accent");
      addText(scene, {
        id: `decision-step-${branchIndex}-${stepIndex}`,
        path: `branches.${branchIndex}.steps.${stepIndex}`,
        text: step,
        box: box(x + 10, stepY, stepW - 10, stepH),
        fontSize: 10.5,
        colorRole: "text",
        valign: "middle",
        minFontSize: 7.5,
      });
    });
  });
}

function buildRetroCompare(
  scene: LayoutScene,
  slide: RetroCompareSlide,
  theme: DeckTheme,
  copy: DeckSceneCopy,
): void {
  const c = theme.canvas;
  const content = box(c.marginX, c.contentY, c.width - c.marginX * 2, c.contentHeight);
  const gap = 24;
  const colW = (content.w - gap * 2) / 3;
  const columns = [
    { title: copy.beforeTitle, items: slide.beforeItems, path: "beforeItems", role: "before" as SceneColorRole },
    { title: copy.rootCauseTitle, items: slide.rootCauses, path: "rootCauses", role: "rootCause" as SceneColorRole },
    { title: copy.afterTitle, items: slide.afterSopItems, path: "afterSopItems", role: "after" as SceneColorRole },
  ];

  columns.forEach((column, columnIndex) => {
    const x = content.x + columnIndex * (colW + gap);
    if (columnIndex < columns.length - 1) {
      addConnector(scene, `retro-arrow-${columnIndex}`, [
        { x: x + colW + 3, y: content.y + content.h / 2 },
        { x: x + colW + gap - 3, y: content.y + content.h / 2 },
      ], true, "line", 2);
    }
    addShape(scene, `retro-panel-${columnIndex}`, "roundRect", box(x, content.y, colW, content.h), "panel", "panelBorder");
    addShape(scene, `retro-header-${columnIndex}`, "roundRect", box(x + 12, content.y + 12, colW - 24, 44), column.role, "transparent");
    addText(scene, {
      id: `retro-heading-${columnIndex}`,
      text: column.title,
      box: box(x + 22, content.y + 19, colW - 44, 30),
      fontSize: 13.5,
      fontWeight: "bold",
      colorRole: "accentText",
      align: "center",
      valign: "middle",
      editable: false,
    });
    const availableH = content.h - 82;
    const itemGap = 10;
    const rowH = (availableH - itemGap * (column.items.length - 1)) / column.items.length;
    column.items.forEach((item, itemIndex) => {
      const y = content.y + 70 + itemIndex * (rowH + itemGap);
      addShape(scene, `retro-item-bg-${columnIndex}-${itemIndex}`, "roundRect", box(x + 14, y, colW - 28, rowH), "accentSoft", "transparent");
      addText(scene, {
        id: `retro-item-${columnIndex}-${itemIndex}`,
        path: `${column.path}.${itemIndex}`,
        text: item,
        box: box(x + 24, y + 7, colW - 48, rowH - 14),
        fontSize: 12,
        colorRole: "text",
        valign: "middle",
        align: "center",
      });
    });
  });
}

export function buildSlideScene(
  slide: DeckSlide,
  theme: DeckTheme,
  copy: DeckSceneCopy,
  page = 1,
  total = 1,
): LayoutScene {
  const scene = createScene(theme);
  if (slide.layout === "star_overview") buildStarOverview(scene, slide, theme, copy);
  if (slide.layout === "stage_flow") buildStageFlow(scene, slide, theme, copy);
  if (slide.layout === "swimlane_sop") buildSwimlaneSop(scene, slide, theme);
  if (slide.layout === "decision_tree") buildDecisionTree(scene, slide, theme, copy);
  if (slide.layout === "retro_compare") buildRetroCompare(scene, slide, theme, copy);
  addHeader(scene, slide, theme, page, total, copy);
  return scene;
}

export function buildDeckScenes(
  slides: DeckSlide[],
  theme: DeckTheme,
  copy: DeckSceneCopy,
): LayoutScene[] {
  return slides.map((slide, index) => buildSlideScene(slide, theme, copy, index + 1, slides.length));
}
