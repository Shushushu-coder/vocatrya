import { describe, expect, it } from "vitest";
import { buildDeckScenes, createDeckSceneCopy, fitFontSize, type LayoutScene } from "@/lib/decks/layout";
import {
  createEmptySlide,
  getValueAtPath,
  parseDeckSlides,
  serializeDeckSlides,
  type DeckSlide,
} from "@/lib/decks/schema";
import { getDeckTheme } from "@/lib/decks/themes";

function sampleSlides(): DeckSlide[] {
  const star = createEmptySlide("star_overview", "slide-star");
  if (star.layout === "star_overview") {
    star.title = "项目复盘总览";
    star.takeaway = "用统一工作台降低跨系统协作成本";
    star.contextItems = ["职位、简历、面试数据分散，复盘材料需要重复整理", "答辩准备依赖人工摘录，口径容易不一致"];
    star.solutionHighlights = ["建立结构化 Deck 数据模型并复用统一画布", "通过原生 PPTX/PDF 双导出保证线下答辩可用"];
    star.metrics = [
      { id: "m1", value: "-60%", label: "材料整理时间", note: "从重复复制转为一次维护" },
      { id: "m2", value: "5", label: "核心版式", note: "覆盖项目、SOP 与复盘" },
      { id: "m3", value: "2", label: "离线导出格式" },
    ];
  }

  const stage = createEmptySlide("stage_flow", "slide-stage");
  if (stage.layout === "stage_flow") {
    stage.title = "项目实施阶段";
    stage.takeaway = "以里程碑交付物控制节奏";
    stage.stages = [
      { id: "s1", title: "诊断", summary: "梳理现状、约束与关键干系人", deliverable: "问题清单", isKeyMilestone: false },
      { id: "s2", title: "设计", summary: "确定结构、版式与备份兼容契约", deliverable: "方案评审记录", isKeyMilestone: true },
      { id: "s3", title: "交付", summary: "实现编辑器、导出与回归验证", deliverable: "可演示 Deck", isKeyMilestone: false },
    ];
  }

  const swimlane = createEmptySlide("swimlane_sop", "slide-swimlane");
  if (swimlane.layout === "swimlane_sop") {
    swimlane.title = "跨角色 SOP";
    swimlane.takeaway = "明确系统、运营与用户的交接节点";
    swimlane.lanes = [
      { id: swimlane.lanes[0].id, title: "用户" },
      { id: swimlane.lanes[1].id, title: "系统" },
    ];
    swimlane.columns = [
      { id: "c1", title: "准备" },
      { id: "c2", title: "执行" },
      { id: "c3", title: "验收" },
    ];
    const [laneA, laneB] = swimlane.lanes;
    swimlane.nodes = [
      { id: "n1", laneId: laneA.id, colIndex: 0, title: "填写素材", detail: "确认项目背景", nextIds: ["n2"] },
      { id: "n2", laneId: laneB.id, colIndex: 1, title: "生成结构", detail: "校验容量与引用", nextIds: ["n3"] },
      { id: "n3", laneId: laneA.id, colIndex: 2, title: "演练导出", detail: "检查备注与文件", nextIds: [] },
    ];
  }

  const decision = createEmptySlide("decision_tree", "slide-decision");
  if (decision.layout === "decision_tree") {
    decision.title = "异常处理决策";
    decision.takeaway = "失败时优先保证用户数据可恢复";
    decision.trigger = "导出或恢复过程中出现失败";
    decision.condition = "源数据是否完整？";
    decision.branches = [
      { id: "b1", conditionLabel: "完整", actionTitle: "继续转换", steps: ["重新校验结构", "重试导出"] },
      { id: "b2", conditionLabel: "缺失", actionTitle: "降级提示", steps: ["保留原 Deck", "标出缺失字段", "引导用户补充"] },
    ];
  }

  const retro = createEmptySlide("retro_compare", "slide-retro");
  if (retro.layout === "retro_compare") {
    retro.title = "Before / After 复盘";
    retro.takeaway = "把临时经验沉淀为标准流程";
    retro.beforeItems = ["材料分散在多个工具", "版本口径依赖人工确认"];
    retro.rootCauses = ["缺少单一结构化载体", "导出与编辑模型不一致"];
    retro.afterSopItems = ["统一在 Deck 中维护", "导出前执行几何与备份校验"];
  }

  return [star, stage, swimlane, decision, retro];
}

function expectValidScene(scene: LayoutScene, slide: DeckSlide): void {
  expect(scene.width).toBe(1280);
  expect(scene.height).toBe(720);
  for (const shape of scene.shapes) {
    for (const value of [shape.box.x, shape.box.y, shape.box.w, shape.box.h]) {
      expect(Number.isFinite(value), `${shape.id} finite`).toBe(true);
    }
    expect(shape.box.w, `${shape.id} width`).toBeGreaterThan(0);
    expect(shape.box.h, `${shape.id} height`).toBeGreaterThan(0);
    expect(shape.box.x, `${shape.id} x`).toBeGreaterThanOrEqual(0);
    expect(shape.box.y, `${shape.id} y`).toBeGreaterThanOrEqual(0);
    expect(shape.box.x + shape.box.w, `${shape.id} right`).toBeLessThanOrEqual(scene.width);
    expect(shape.box.y + shape.box.h, `${shape.id} bottom`).toBeLessThanOrEqual(scene.height);
  }
  for (const text of scene.texts) {
    expect(text.box.w, `${text.id} width`).toBeGreaterThan(0);
    expect(text.box.h, `${text.id} height`).toBeGreaterThan(0);
    expect(text.box.x, `${text.id} x`).toBeGreaterThanOrEqual(0);
    expect(text.box.y, `${text.id} y`).toBeGreaterThanOrEqual(0);
    expect(text.box.x + text.box.w, `${text.id} right`).toBeLessThanOrEqual(scene.width);
    expect(text.box.y + text.box.h, `${text.id} bottom`).toBeLessThanOrEqual(scene.height);
    expect(text.fontSize, `${text.id} font`).toBeGreaterThanOrEqual(7);
    if (text.path) {
      expect(getValueAtPath(slide, text.path), `${text.id} path`).not.toBeUndefined();
    }
  }
  for (const connector of scene.connectors) {
    expect(connector.points.length).toBeGreaterThanOrEqual(2);
    for (const point of connector.points) {
      expect(point.x, `${connector.id} point x`).toBeGreaterThanOrEqual(0);
      expect(point.y, `${connector.id} point y`).toBeGreaterThanOrEqual(0);
      expect(point.x, `${connector.id} point right`).toBeLessThanOrEqual(scene.width);
      expect(point.y, `${connector.id} point bottom`).toBeLessThanOrEqual(scene.height);
    }
  }
}

function overlap(a: { x: number; y: number; w: number; h: number }, b: { x: number; y: number; w: number; h: number }): boolean {
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
}

describe("Deck slide schema", () => {
  it("round-trips all five frozen layout types", () => {
    const slides = sampleSlides();
    const serialized = serializeDeckSlides(slides);
    expect(parseDeckSlides(serialized)).toEqual(slides);
  });

  it("rejects swimlane references that cannot be rendered safely", () => {
    const slide = createEmptySlide("swimlane_sop", "bad-swimlane");
    if (slide.layout !== "swimlane_sop") throw new Error("unexpected layout");
    slide.nodes[0].nextIds = ["missing-node"];
    expect(() => serializeDeckSlides([slide])).toThrow(/missing node/i);
    slide.nodes[0].nextIds = [];
    slide.nodes[0].colIndex = slide.columns.length;
    expect(() => serializeDeckSlides([slide])).toThrow(/column index/i);
  });

  it("reserves the D8 fifteen percent text-box slack when fitting text", () => {
    const target = { x: 0, y: 0, w: 120, h: 40 };
    const fitted = fitFontSize("这是一个非常非常长的中文标题，需要自动缩小以避免 WPS 或 PowerPoint 溢出", target, 16, 8);
    expect(fitted).toBeLessThan(16);
    expect(fitted).toBeGreaterThanOrEqual(8);
  });
});

describe("Deck geometry engine", () => {
  it("keeps every primitive inside the 16:9 canvas for all five layouts", () => {
    const slides = sampleSlides();
    const scenes = buildDeckScenes(slides, getDeckTheme("slate-navy"), createDeckSceneCopy((key) => key));
    expect(scenes).toHaveLength(5);
    scenes.forEach((scene, index) => expectValidScene(scene, slides[index]));
  });

  it("lays out stage cards as non-overlapping ordered columns", () => {
    const slide = sampleSlides()[1];
    const scene = buildDeckScenes([slide], getDeckTheme("minimal-ink"), createDeckSceneCopy((key) => key))[0];
    const cards = scene.shapes.filter((shape) => shape.id.startsWith("stage-card-"));
    expect(cards).toHaveLength(3);
    for (let index = 1; index < cards.length; index += 1) {
      expect(cards[index].box.x).toBeGreaterThan(cards[index - 1].box.x + cards[index - 1].box.w);
      expect(overlap(cards[index].box, cards[index - 1].box)).toBe(false);
    }
    expect(scene.connectors.some((connector) => connector.id.startsWith("stage-arrow-") && connector.arrowEnd)).toBe(true);
  });

  it("creates visible swimlane nodes and connectors for each declared edge", () => {
    const slide = sampleSlides()[2];
    const scene = buildDeckScenes([slide], getDeckTheme("teal-ops"), createDeckSceneCopy((key) => key))[0];
    expect(scene.shapes.filter((shape) => shape.id.startsWith("swimlane-node-"))).toHaveLength(3);
    expect(scene.connectors.filter((connector) => connector.id.startsWith("swimlane-edge-"))).toHaveLength(2);
  });

  it("keeps decision branch panels separated", () => {
    const slide = sampleSlides()[3];
    const scene = buildDeckScenes([slide], getDeckTheme("amber-retro"), createDeckSceneCopy((key) => key))[0];
    const branches = scene.shapes.filter((shape) => shape.id.startsWith("decision-branch-"));
    expect(branches).toHaveLength(2);
    expect(overlap(branches[0].box, branches[1].box)).toBe(false);
    expect(scene.shapes.some((shape) => shape.kind === "diamond")).toBe(true);
  });
});
