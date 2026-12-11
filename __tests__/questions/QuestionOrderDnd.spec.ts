import {
  questionFolderDropId,
  resolveQuestionDrop,
} from "@/components/questions/QuestionOrderDnd";

const rows = [
  { id: "q1", folderId: null },
  { id: "q2", folderId: null },
  { id: "q3", folderId: "folder-1" },
  { id: "q4", folderId: "folder-1" },
];

function resolve(overId: string, activeId = "q1", canReorder = true, pageSize = 25) {
  return resolveQuestionDrop({ questions: rows, activeId, overId, canReorder, pageSize });
}

describe("resolveQuestionDrop", () => {
  it("moves a card dropped on a real folder or Unfiled navigation target", () => {
    expect(resolve(questionFolderDropId("folder-2"))).toEqual({
      type: "move",
      questionId: "q1",
      targetFolderId: "folder-2",
    });
    expect(resolve(questionFolderDropId("unfiled"), "q3")).toEqual({
      type: "move",
      questionId: "q3",
      targetFolderId: null,
    });
  });

  it("does not write for All questions or the card's original folder", () => {
    expect(resolve(questionFolderDropId("all"))).toBeNull();
    expect(resolve(questionFolderDropId("unfiled"), "q1")).toBeNull();
    expect(resolve(questionFolderDropId("folder-1"), "q3")).toBeNull();
  });

  it("resolves same-page card drops as reorder writes only in manual-order mode", () => {
    expect(resolve("q2", "q1", true, 2)).toEqual({
      type: "reorder",
      questionId: "q1",
      afterQuestionId: "q2",
    });
    expect(resolve("q2", "q1", false, 2)).toBeNull();
  });

  it("rejects cross-page card drops instead of overwriting the global order", () => {
    expect(resolve("q3", "q1", true, 2)).toBeNull();
  });
});
