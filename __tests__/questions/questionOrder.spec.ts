import {
  insertQuestionAfter,
  orderQuestionRowsForDisplay,
  resolveAfterQuestionId,
  resolvePageAfterQuestionId,
} from "@/lib/questions/questionOrder";

const row = (id: string, createdAt: string, folderSortOrder: number | null = null) => ({
  id,
  createdAt: new Date(createdAt),
  folderId: null,
  folderSortOrder,
});

describe("question ordering helpers", () => {
  it("shows unpositioned newest-first rows before positioned rows", () => {
    const ordered = orderQuestionRowsForDisplay([
      row("positioned-old", "2026-01-01", 0),
      row("new-unpositioned", "2026-01-03"),
      row("older-unpositioned", "2026-01-02"),
      row("positioned-new", "2026-01-04", 1),
    ]);

    expect(ordered.map((item) => item.id)).toEqual([
      "new-unpositioned",
      "older-unpositioned",
      "positioned-old",
      "positioned-new",
    ]);
  });

  it("maps upward and downward drops to insert-after anchors", () => {
    const ids = ["a", "b", "c", "d"];

    expect(resolveAfterQuestionId(ids, "b", "d")).toBe("d");
    expect(resolveAfterQuestionId(ids, "d", "b")).toBe("a");
    expect(resolveAfterQuestionId(ids, "c", "a")).toBeNull();
    expect(resolveAfterQuestionId(ids, "a", "a")).toBeUndefined();
    expect(resolveAfterQuestionId(ids, "missing", "a")).toBeUndefined();
  });

  it("keeps manual drag reorder inside the active loaded API page", () => {
    const rows = ["a", "b", "c", "d", "e"].map((id) => ({ id }));

    expect(resolvePageAfterQuestionId(rows, "c", "d", 2)).toBe("d");
    expect(resolvePageAfterQuestionId(rows, "d", "c", 2)).toBe("b");
    expect(resolvePageAfterQuestionId(rows, "c", "a", 2)).toBeUndefined();
    expect(resolvePageAfterQuestionId(rows, "a", "b", 2)).toBe("b");
  });

  it("optimistically inserts at front or after a target", () => {
    const rows = ["a", "b", "c"].map((id) => ({ id }));

    expect(insertQuestionAfter(rows, "c", null).map((item) => item.id)).toEqual(["c", "a", "b"]);
    expect(insertQuestionAfter(rows, "a", "c").map((item) => item.id)).toEqual(["b", "c", "a"]);
  });
});
