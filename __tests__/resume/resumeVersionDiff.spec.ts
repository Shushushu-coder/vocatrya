import { buildResumeDiffModel, diffInlineText, diffResumeVersions, tokenizeInlineText, type DiffGraph } from "@/lib/career/resumeVersionDiff";

function graph(meta: { primaryTitle: string | null; secondaryTitle?: string | null }, options: { itemSortOrder?: number; content?: string; hidden?: boolean } = {}): DiffGraph {
  return {
    headerSnapshot: null,
    layoutConfig: null,
    sections: [{
      id: "sec-1",
      originRefId: "sec-origin",
      title: "经历",
      systemKind: null,
      sortOrder: 0,
      items: [{
        id: "item-1",
        originRefId: "item-origin",
        careerMaterialItemId: null,
        itemKind: "MANUAL",
        materialTitleSnapshot: "订单系统",
        itemMetaSnapshot: JSON.stringify({
          primaryTitle: meta.primaryTitle,
          secondaryTitle: meta.secondaryTitle ?? null,
          dateRangeText: "2025.03 – 2025.06",
          locationText: null,
          summaryLine: null,
        }),
        sortOrder: options.itemSortOrder ?? 0,
        expressions: [{
          id: "exp-1",
          originRefId: "exp-origin",
          kind: "BULLET",
          content: options.content ?? "负责订单查询接口",
          sortOrder: 0,
          hiddenAt: options.hidden ? new Date("2026-01-01T00:00:00Z") : null,
          evidenceLinks: [],
        }],
      }],
    }],
  };
}

describe("resume version inline diff", () => {
  it("tokenizes Latin text as words and CJK text as characters without dependencies", () => {
    expect(tokenizeInlineText("Built compiler 编译 PostgreSQL 查询")).toEqual([
      "Built", " ", "compiler", " ", "编", "译", " ", "PostgreSQL", " ", "查", "询",
    ]);
  });

  it("highlights English word-level replacements inline", () => {
    expect(diffInlineText("Built compiler for 300 users", "Built compiler for 500 users")).toEqual([
      { type: "equal", text: "Built compiler for " },
      { type: "removed", text: "300" },
      { type: "added", text: "500" },
      { type: "equal", text: " users" },
    ]);
  });

  it("highlights Chinese character insertions inline", () => {
    expect(diffInlineText("负责订单系统并提升稳定性", "负责订单系统并显著提升稳定性")).toEqual([
      { type: "equal", text: "负责订单系统并" },
      { type: "added", text: "显著" },
      { type: "equal", text: "提升稳定性" },
    ]);
  });

  it("includes itemMetaSnapshot five-tuple changes in the structural diff", () => {
    const changes = diffResumeVersions(
      graph({ primaryTitle: "订单系统" }),
      graph({ primaryTitle: "订单中台", secondaryTitle: "后端负责人" }),
    );
    expect(changes.some((change) => change.path.endsWith("/itemMeta/primaryTitle") && change.before === "订单系统" && change.after === "订单中台")).toBe(true);
    expect(changes.some((change) => change.path.endsWith("/itemMeta/secondaryTitle") && change.after === "后端负责人")).toBe(true);
  });

  it("matches cloned rows by stable originRefId even when database ids change", () => {
    const before = graph({ primaryTitle: "订单系统" }, { content: "负责订单查询接口" });
    const after = graph({ primaryTitle: "订单系统" }, { content: "负责订单查询接口并优化性能" });
    after.sections[0].id = "sec-cloned";
    after.sections[0].items[0].id = "item-cloned";
    after.sections[0].items[0].expressions[0].id = "exp-cloned";

    const changes = diffResumeVersions(before, after);
    const contentChange = changes.find((change) => change.path.endsWith("/content"));
    expect(contentChange).toMatchObject({
      path: "sections/sec-origin/item-origin/exp-origin/content",
      matched: "origin",
      type: "changed",
    });

    const model = buildResumeDiffModel(changes, before, after);
    const itemGroup = model.find((group) => group.itemTitle === "订单系统");
    expect(itemGroup?.entries.find((entry) => entry.field === "content")?.inlineSegments).toEqual([
      { type: "equal", text: "负责订单查询接口" },
      { type: "added", text: "并优化性能" },
    ]);
  });

  it("summarizes evidence-link changes as readable counts", () => {
    const before = graph({ primaryTitle: "订单系统" });
    const after = graph({ primaryTitle: "订单系统" });
    before.sections[0].items[0].expressions[0].evidenceLinks = [{ careerEvidenceId: "ev-1" }];
    after.sections[0].items[0].expressions[0].evidenceLinks = [{ careerEvidenceId: "ev-1" }, { careerEvidenceId: "ev-2" }];

    const changes = diffResumeVersions(before, after);
    const model = buildResumeDiffModel(changes, before, after);
    const evidence = model.flatMap((group) => group.entries).find((entry) => entry.field === "evidence");
    expect(evidence).toMatchObject({ evidenceBeforeCount: 1, evidenceAfterCount: 2 });
    expect(evidence?.beforeText).not.toContain("careerEvidenceId");
  });

  it("groups changes by section and item with readable ordering and hidden semantics", () => {
    const before = graph({ primaryTitle: "订单系统" }, { itemSortOrder: 1, content: "负责订单查询接口" });
    before.sections[0].items.unshift({
      id: "item-first",
      originRefId: "item-first-origin",
      careerMaterialItemId: null,
      itemKind: "MANUAL",
      materialTitleSnapshot: "另一个项目",
      itemMetaSnapshot: null,
      sortOrder: 0,
      expressions: [],
    });
    const after = graph({ primaryTitle: "订单系统" }, { itemSortOrder: 0, content: "负责订单查询接口并优化性能", hidden: true });
    after.sections[0].items.push({ ...before.sections[0].items[0], sortOrder: 1 });
    const changes = diffResumeVersions(before, after);
    const model = buildResumeDiffModel(changes, before, after);
    const itemGroup = model.find((group) => group.itemTitle === "订单系统");
    expect(itemGroup).toBeTruthy();
    const moved = itemGroup!.entries.find((entry) => entry.field === "order");
    expect(moved).toMatchObject({ fromPosition: 2, toPosition: 1 });
    const hidden = itemGroup!.entries.find((entry) => entry.field === "hidden");
    expect(hidden?.hiddenAfter).toBe(true);
    const content = itemGroup!.entries.find((entry) => entry.field === "content");
    expect(content?.inlineSegments).toEqual([
      { type: "equal", text: "负责订单查询接口" },
      { type: "added", text: "并优化性能" },
    ]);
    expect(JSON.stringify(model)).not.toContain("sortOrder");
  });
});
