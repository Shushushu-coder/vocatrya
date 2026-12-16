import { readQuestionsChangedOutcome } from "@/lib/questions/questionsChangedEvent";

describe("readQuestionsChangedOutcome (AWR-S1.5)", () => {
  it("extracts the question id from a saved update with real changed fields", () => {
    expect(
      readQuestionsChangedOutcome({
        action: "update",
        status: "ok",
        saved: true,
        questionId: "q-1",
        noChanges: false,
        changedFields: ["answer"],
      }),
    ).toEqual({ updatedQuestionIds: ["q-1"], createdQuestionIds: [] });
  });

  it("treats a no-op update as no change at all", () => {
    expect(
      readQuestionsChangedOutcome({
        action: "update",
        status: "ok",
        saved: true,
        questionId: "q-1",
        noChanges: true,
        changedFields: [],
      }),
    ).toBeNull();
  });

  it("treats conflicts and failures as no persisted change", () => {
    expect(
      readQuestionsChangedOutcome({
        action: "update",
        status: "failed",
        saved: false,
        questionId: "q-1",
        conflictFields: ["answer"],
      }),
    ).toBeNull();
  });

  it("collects only created items from a mixed batch", () => {
    expect(
      readQuestionsChangedOutcome({
        action: "create",
        status: "partial",
        saved: true,
        items: [
          { index: 0, question: "a", status: "created", questionId: "q-new-1" },
          { index: 1, question: "b", status: "duplicate", existingQuestionId: "q-old" },
          { index: 2, question: "c", status: "failed" },
          { index: 3, question: "d", status: "created", questionId: "q-new-2" },
        ],
      }),
    ).toEqual({ updatedQuestionIds: [], createdQuestionIds: ["q-new-1", "q-new-2"] });
  });

  it("returns null for non-write shapes", () => {
    expect(readQuestionsChangedOutcome(null)).toBeNull();
    expect(readQuestionsChangedOutcome("saved")).toBeNull();
    expect(readQuestionsChangedOutcome({ action: "create", items: [] })).toBeNull();
  });
});
