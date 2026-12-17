import {
  getQuestionsList,
  getQuestionById,
  createQuestion,
  updateQuestion,
  deleteQuestion,
  getTagsWithQuestionCounts,
  getQuestionFolders,
  createQuestionFolder,
} from "@/actions/question.actions";
import { getCurrentUser } from "@/utils/user.utils";
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

vi.mock("@prisma/client", () => {
  const mPrismaClient: any = {
    question: {
      findMany: vi.fn(),
      findFirst: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
      delete: vi.fn(),
      count: vi.fn(),
      groupBy: vi.fn(),
    },
    tag: {
      findMany: vi.fn(),
    },
    questionFolder: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
    },
  };
  mPrismaClient.$transaction = vi.fn((callback: any) => callback(mPrismaClient));
  return { PrismaClient: vi.fn(function() { return mPrismaClient; }) };
});

vi.mock("@/utils/user.utils", () => ({
  getCurrentUser: vi.fn(),
}));

describe("Question Actions", () => {
  const mockUser = { id: "user-id" };

  const mockQuestion = {
    id: "q-1",
    question: "What is React?",
    answer: "<p>A JS library</p>",
    createdBy: mockUser.id,
    tags: [{ id: "tag-1", label: "React", value: "react" }],
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  // getQuestionsList
  describe("getQuestionsList", () => {
    it("should return paginated questions", async () => {
      (getCurrentUser as any).mockResolvedValue(mockUser);
      (prisma.question.findMany as any).mockResolvedValue([mockQuestion]);
      (prisma.question.count as any).mockResolvedValue(1);

      const result = await getQuestionsList(1, 10);

      expect(result).toEqual({ success: true, data: [mockQuestion], total: 1 });
      expect(prisma.question.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { createdBy: mockUser.id, deletedAt: null, isActive: true },
          skip: 0,
          take: 10,
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          include: { tags: true, folder: { select: { id: true, name: true } } },
        }),
      );
    });

    it("rejects out-of-range pagination before querying the database", async () => {
      (getCurrentUser as any).mockResolvedValue(mockUser);

      const result = await getQuestionsList(1, 101);

      expect(result?.success).toBe(false);
      expect(result?.message).toContain("limit must be an integer");
      expect(prisma.question.findMany).not.toHaveBeenCalled();
    });

    it("should use manual sparse ordering for an unfiltered folder scope", async () => {
      (getCurrentUser as any).mockResolvedValue(mockUser);
      const positioned = {
        id: "positioned",
        createdAt: new Date("2026-01-01T00:00:00Z"),
        folderId: null,
        folderSortOrder: 0,
      };
      const unpositioned = {
        id: "unpositioned",
        createdAt: new Date("2026-01-02T00:00:00Z"),
        folderId: null,
        folderSortOrder: null,
      };
      (prisma.question.findMany as any).mockReset();
      (prisma.question.findMany as any)
        .mockResolvedValueOnce([positioned, unpositioned])
        .mockResolvedValueOnce([
          { ...mockQuestion, id: "positioned" },
          { ...mockQuestion, id: "unpositioned" },
        ]);

      const result = await getQuestionsList(1, 10, undefined, undefined, null);

      expect(result?.data.map((row: any) => row.id)).toEqual(["unpositioned", "positioned"]);
      expect(result?.total).toBe(2);
      expect(prisma.question.findMany).toHaveBeenNthCalledWith(1, {
        where: { createdBy: mockUser.id, deletedAt: null, isActive: true, folderId: null },
        select: { id: true, createdAt: true, folderId: true, folderSortOrder: true },
      });
    });

    it("should reject a folder scope that is absent or owned by another user", async () => {
      (getCurrentUser as any).mockResolvedValue(mockUser);
      (prisma.questionFolder.findFirst as any).mockResolvedValue(null);

      const result = await getQuestionsList(1, 10, undefined, undefined, "other-folder");

      expect(result?.success).toBe(false);
      expect(prisma.question.findMany).not.toHaveBeenCalled();
    });

    it("should calculate offset for page 2", async () => {
      (getCurrentUser as any).mockResolvedValue(mockUser);
      (prisma.question.findMany as any).mockResolvedValue([]);
      (prisma.question.count as any).mockResolvedValue(0);

      await getQuestionsList(2, 10);

      expect(prisma.question.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ skip: 10, take: 10 }),
      );
    });

    it("should filter by tag when filter is provided", async () => {
      (getCurrentUser as any).mockResolvedValue(mockUser);
      (prisma.question.findMany as any).mockResolvedValue([]);
      (prisma.question.count as any).mockResolvedValue(0);

      await getQuestionsList(1, 10, "tag-1");

      expect(prisma.question.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            createdBy: mockUser.id,
            deletedAt: null,
            isActive: true,
            tags: { some: { id: "tag-1" } },
          },
        }),
      );
    });

    it("should search by question and answer content", async () => {
      (getCurrentUser as any).mockResolvedValue(mockUser);
      (prisma.question.findMany as any).mockResolvedValue([]);
      (prisma.question.count as any).mockResolvedValue(0);

      await getQuestionsList(1, 10, undefined, "react");

      expect(prisma.question.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            createdBy: mockUser.id,
            deletedAt: null,
            isActive: true,
            OR: [
              { question: { contains: "react" } },
              { answer: { contains: "react" } },
            ],
          },
        }),
      );
    });

    it("should combine folder scope with filters as a subsequence of the scope order", async () => {
      (getCurrentUser as any).mockResolvedValue(mockUser);
      (prisma.questionFolder.findFirst as any).mockResolvedValue({ id: "folder-1", name: "Folder", nameKey: "folder" });
      const positioned = {
        id: "positioned",
        createdAt: new Date("2026-01-03T00:00:00Z"),
        folderId: "folder-1",
        folderSortOrder: 1,
      };
      const unpositioned = {
        id: "unpositioned",
        createdAt: new Date("2026-01-01T00:00:00Z"),
        folderId: "folder-1",
        folderSortOrder: null,
      };
      (prisma.question.findMany as any).mockReset();
      (prisma.question.findMany as any)
        .mockResolvedValueOnce([positioned, unpositioned])
        .mockResolvedValueOnce([
          { ...mockQuestion, id: "positioned" },
          { ...mockQuestion, id: "unpositioned" },
        ]);

      const result = await getQuestionsList(1, 10, "tag-1", "react", "folder-1");

      expect(result?.data.map((row: any) => row.id)).toEqual(["unpositioned", "positioned"]);
      expect(result?.total).toBe(2);
      expect(prisma.question.findMany).toHaveBeenNthCalledWith(1, {
        where: {
          createdBy: mockUser.id,
          deletedAt: null,
          isActive: true,
          folderId: "folder-1",
          tags: { some: { id: "tag-1" } },
          OR: [
            { question: { contains: "react" } },
            { answer: { contains: "react" } },
          ],
        },
        select: { id: true, createdAt: true, folderId: true, folderSortOrder: true },
      });
      expect(prisma.question.count).not.toHaveBeenCalled();
    });

    it("should apply both filter and search together", async () => {
      (getCurrentUser as any).mockResolvedValue(mockUser);
      (prisma.question.findMany as any).mockResolvedValue([]);
      (prisma.question.count as any).mockResolvedValue(0);

      await getQuestionsList(1, 10, "tag-1", "react");

      expect(prisma.question.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            createdBy: mockUser.id,
            deletedAt: null,
            isActive: true,
            tags: { some: { id: "tag-1" } },
            OR: [
              { question: { contains: "react" } },
              { answer: { contains: "react" } },
            ],
          },
        }),
      );
    });

    it("should return error for unauthenticated user", async () => {
      (getCurrentUser as any).mockResolvedValue(null);

      const result = await getQuestionsList(1, 10);

      expect(result).toEqual({
        success: false,
        message: "Not authenticated",
      });
      expect(prisma.question.findMany).not.toHaveBeenCalled();
    });

    it("should handle database errors", async () => {
      (getCurrentUser as any).mockResolvedValue(mockUser);
      (prisma.question.findMany as any).mockRejectedValue(
        new Error("DB error"),
      );

      const result = await getQuestionsList(1, 10);

      expect(result).toEqual({ success: false, message: "DB error" });
    });
  });

  // getQuestionById
  describe("getQuestionById", () => {
    it("should return question by id", async () => {
      (getCurrentUser as any).mockResolvedValue(mockUser);
      (prisma.question.findFirst as any).mockResolvedValue(mockQuestion);

      const result = await getQuestionById("q-1");

      expect(result).toEqual({ success: true, data: mockQuestion });
      expect(prisma.question.findFirst).toHaveBeenCalledWith({
        where: { id: "q-1", createdBy: mockUser.id, deletedAt: null, isActive: true },
        include: { tags: true, folder: { select: { id: true, name: true } } },
      });
    });

    it("should return not found when question does not exist", async () => {
      (getCurrentUser as any).mockResolvedValue(mockUser);
      (prisma.question.findFirst as any).mockResolvedValue(null);

      const result = await getQuestionById("nonexistent");

      expect(result).toEqual({
        success: false,
        message: "Question not found",
      });
    });

    it("should return error for unauthenticated user", async () => {
      (getCurrentUser as any).mockResolvedValue(null);

      const result = await getQuestionById("q-1");

      expect(result).toEqual({
        success: false,
        message: "Not authenticated",
      });
      expect(prisma.question.findFirst).not.toHaveBeenCalled();
    });

    it("should handle database errors", async () => {
      (getCurrentUser as any).mockResolvedValue(mockUser);
      (prisma.question.findFirst as any).mockRejectedValue(
        new Error("DB error"),
      );

      const result = await getQuestionById("q-1");

      expect(result).toEqual({ success: false, message: "DB error" });
    });
  });

  // createQuestion
  describe("createQuestion", () => {
    it("should create a question with tags", async () => {
      (getCurrentUser as any).mockResolvedValue(mockUser);
      (prisma.question.create as any).mockResolvedValue(mockQuestion);

      const result = await createQuestion({
        question: "What is React?",
        answer: "<p>A JS library</p>",
        tagIds: ["tag-1"],
      });

      expect(result).toEqual({ success: true, data: mockQuestion });
      expect(prisma.question.create).toHaveBeenCalledWith({
        data: {
          question: "What is React?",
          answer: "<p>A JS library</p>",
          createdBy: mockUser.id,
          folderId: null,
          tags: { connect: [{ id: "tag-1" }] },
        },
        include: { tags: true, folder: { select: { id: true, name: true } } },
      });
    });

    it("should validate and persist a selected folder on create", async () => {
      (getCurrentUser as any).mockResolvedValue(mockUser);
      (prisma.questionFolder.findFirst as any).mockResolvedValue({ id: "folder-1" });
      (prisma.question.create as any).mockResolvedValue(mockQuestion);

      const result = await createQuestion({
        question: "What is React?",
        answer: "<p>A JS library</p>",
        folderId: "folder-1",
      });

      expect(result?.success).toBe(true);
      expect(prisma.questionFolder.findFirst).toHaveBeenCalledWith({
        where: { id: "folder-1", userId: mockUser.id },
        select: { id: true, name: true, nameKey: true },
      });
      expect(prisma.question.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ folderId: "folder-1" }),
        }),
      );
    });

    it("should create a question without tags", async () => {
      (getCurrentUser as any).mockResolvedValue(mockUser);
      (prisma.question.create as any).mockResolvedValue({
        ...mockQuestion,
        tags: [],
      });

      const result = await createQuestion({
        question: "What is React?",
        answer: "<p>A JS library</p>",
      });

      expect(result?.success).toBe(true);
      expect(prisma.question.create).toHaveBeenCalledWith({
        data: {
          question: "What is React?",
          answer: "<p>A JS library</p>",
          createdBy: mockUser.id,
          folderId: null,
          tags: undefined,
        },
        include: { tags: true, folder: { select: { id: true, name: true } } },
      });
    });

    it("should persist an empty answer as null", async () => {
      (getCurrentUser as any).mockResolvedValue(mockUser);
      (prisma.question.create as any).mockResolvedValue({
        ...mockQuestion,
        answer: null,
      });

      const result = await createQuestion({
        question: "What is React?",
        answer: "",
      });

      expect(result?.success).toBe(true);
      expect(prisma.question.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ answer: null }),
        }),
      );
    });

    it("should normalize Tiptap-empty markup to null", async () => {
      (getCurrentUser as any).mockResolvedValue(mockUser);
      (prisma.question.create as any).mockResolvedValue({
        ...mockQuestion,
        answer: null,
      });

      const result = await createQuestion({
        question: "What is React?",
        answer: "<p></p>",
      });

      expect(result?.success).toBe(true);
      expect(prisma.question.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ answer: null }),
        }),
      );
    });

    it("should reject the TBD placeholder on create even when an id is supplied", async () => {
      (getCurrentUser as any).mockResolvedValue(mockUser);

      const result = await createQuestion({
        id: "q-1",
        question: "What is React?",
        answer: "TBD",
      });

      expect(result?.success).toBe(false);
      expect(prisma.question.create).not.toHaveBeenCalled();
    });

    it("should reject invalid data (null answer)", async () => {
      (getCurrentUser as any).mockResolvedValue(mockUser);

      const result = await createQuestion({ question: "What?", answer: null } as any);

      expect(result?.success).toBe(false);
      expect(prisma.question.create).not.toHaveBeenCalled();
    });

    it("should reject invalid data (question too short)", async () => {
      (getCurrentUser as any).mockResolvedValue(mockUser);

      const result = await createQuestion({
        question: "a",
        answer: "<p>A JS library</p>",
      });

      expect(result?.success).toBe(false);
      expect(prisma.question.create).not.toHaveBeenCalled();
    });

    it("should reject invalid data (answer too short)", async () => {
      (getCurrentUser as any).mockResolvedValue(mockUser);

      const result = await createQuestion({
        question: "What is React?",
        answer: "short",
      });

      expect(result?.success).toBe(false);
      expect(prisma.question.create).not.toHaveBeenCalled();
    });

    it("should return error for unauthenticated user", async () => {
      (getCurrentUser as any).mockResolvedValue(null);

      const result = await createQuestion({
        question: "What is React?",
        answer: "<p>A JS library</p>",
      });

      expect(result).toEqual({
        success: false,
        message: "Not authenticated",
      });
      expect(prisma.question.create).not.toHaveBeenCalled();
    });

    it("should handle database errors", async () => {
      (getCurrentUser as any).mockResolvedValue(mockUser);
      (prisma.question.create as any).mockRejectedValue(
        new Error("DB error"),
      );

      const result = await createQuestion({
        question: "What is React?",
        answer: "<p>A JS library</p>",
      });

      expect(result).toEqual({ success: false, message: "DB error" });
    });
  });

  // updateQuestion
  describe("updateQuestion", () => {
    it("should update a question with new tags", async () => {
      (getCurrentUser as any).mockResolvedValue(mockUser);
      (prisma.question.update as any).mockResolvedValue(mockQuestion);

      const result = await updateQuestion({
        id: "q-1",
        question: "Updated question?",
        answer: "<p>Updated answer</p>",
        tagIds: ["tag-1", "tag-2"],
      });

      expect(result).toEqual({ success: true, data: mockQuestion });
      expect(prisma.question.update).toHaveBeenCalledWith({
        where: { id: "q-1", createdBy: mockUser.id, deletedAt: null, isActive: true },
        data: {
          question: "Updated question?",
          answer: "<p>Updated answer</p>",
          tags: { set: [{ id: "tag-1" }, { id: "tag-2" }] },
        },
        include: { tags: true, folder: { select: { id: true, name: true } } },
      });
    });

    it("should route an edit-form folder change through the append-to-end move service", async () => {
      (getCurrentUser as any).mockResolvedValue(mockUser);
      (prisma.questionFolder.findFirst as any).mockResolvedValue({ id: "folder-1", name: "Folder", nameKey: "folder" });
      (prisma.question.update as any).mockResolvedValue(mockQuestion);
      (prisma.question.findMany as any).mockResolvedValue([
        {
          id: "q-1",
          createdAt: new Date("2026-01-01T00:00:00Z"),
          folderId: null,
          folderSortOrder: null,
        },
      ]);
      (prisma.question.findFirst as any).mockResolvedValue({ ...mockQuestion, folderId: "folder-1" });

      const result = await updateQuestion({
        id: "q-1",
        question: "Updated question?",
        answer: "<p>Updated answer</p>",
        tagIds: [],
        folderId: "folder-1",
      });

      expect(result?.success).toBe(true);
      expect((prisma as any).$transaction).toHaveBeenCalled();
      expect(prisma.question.update).toHaveBeenCalledWith({
        where: { id: "q-1" },
        data: { folderId: "folder-1", folderSortOrder: 0 },
      });
    });

    it("should not write ordering fields when the submitted folder is unchanged", async () => {
      (getCurrentUser as any).mockResolvedValue(mockUser);
      (prisma.question.update as any).mockResolvedValue({ ...mockQuestion, folderId: null });

      const result = await updateQuestion({
        id: "q-1",
        question: "Updated question?",
        answer: "<p>Updated answer</p>",
        tagIds: [],
        folderId: null,
      });

      expect(result?.success).toBe(true);
      const orderingWrites = (prisma.question.update as any).mock.calls.filter(
        ([args]: any) => args.data && "folderSortOrder" in args.data,
      );
      expect(orderingWrites).toEqual([]);
    });

    it("should clear tags when tagIds is empty", async () => {
      (getCurrentUser as any).mockResolvedValue(mockUser);
      (prisma.question.update as any).mockResolvedValue(mockQuestion);

      await updateQuestion({
        id: "q-1",
        question: "Updated?",
        answer: "<p>Updated answer</p>",
        tagIds: [],
      });

      expect(prisma.question.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            tags: { set: [] },
          }),
        }),
      );
    });

    it("should keep a historical TBD answer unchanged when editing other fields", async () => {
      (getCurrentUser as any).mockResolvedValue(mockUser);
      (prisma.question.update as any).mockResolvedValue({
        ...mockQuestion,
        answer: "TBD",
      });

      const result = await updateQuestion({
        id: "q-1",
        question: "Updated question?",
        answer: "TBD",
      });

      expect(result?.success).toBe(true);
      expect(prisma.question.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ answer: "TBD" }),
        }),
      );
    });

    it("should normalize a cleared answer to null on update", async () => {
      (getCurrentUser as any).mockResolvedValue(mockUser);
      (prisma.question.update as any).mockResolvedValue({
        ...mockQuestion,
        answer: null,
      });

      const result = await updateQuestion({
        id: "q-1",
        question: "Updated question?",
        answer: "<p></p>",
      });

      expect(result?.success).toBe(true);
      expect(prisma.question.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ answer: null }),
        }),
      );
    });

    it("should reject a short non-TBD answer on update", async () => {
      (getCurrentUser as any).mockResolvedValue(mockUser);

      const result = await updateQuestion({
        id: "q-1",
        question: "Updated question?",
        answer: "short",
      });

      expect(result?.success).toBe(false);
      expect(prisma.question.updateMany).not.toHaveBeenCalled();
    });

    it("should return error when id is missing", async () => {
      (getCurrentUser as any).mockResolvedValue(mockUser);

      const result = await updateQuestion({
        question: "No ID?",
        answer: "<p>Updated answer</p>",
      });

      expect(result?.success).toBe(false);
      expect(prisma.question.update).not.toHaveBeenCalled();
    });

    it("should return error for unauthenticated user", async () => {
      (getCurrentUser as any).mockResolvedValue(null);

      const result = await updateQuestion({
        id: "q-1",
        question: "Updated?",
        answer: "<p>Updated answer</p>",
      });

      expect(result).toEqual({
        success: false,
        message: "Not authenticated",
      });
      expect(prisma.question.update).not.toHaveBeenCalled();
    });

    it("should handle database errors", async () => {
      (getCurrentUser as any).mockResolvedValue(mockUser);
      (prisma.question.update as any).mockRejectedValue(
        new Error("DB error"),
      );

      const result = await updateQuestion({
        id: "q-1",
        question: "Updated?",
        answer: "<p>Updated answer</p>",
      });

      expect(result).toEqual({ success: false, message: "DB error" });
    });
  });

  // deleteQuestion
  describe("deleteQuestion", () => {
    it("should delete a question", async () => {
      (getCurrentUser as any).mockResolvedValue(mockUser);
      (prisma.question.updateMany as any).mockResolvedValue({ count: 1 });

      const result = await deleteQuestion("q-1");

      expect(result).toEqual({ success: true });
      expect(prisma.question.updateMany).toHaveBeenCalledWith({
        where: { id: "q-1", createdBy: mockUser.id, deletedAt: null, isActive: true },
        data: { deletedAt: expect.any(Date), isActive: false },
      });
    });

    it("should return error for unauthenticated user", async () => {
      (getCurrentUser as any).mockResolvedValue(null);

      const result = await deleteQuestion("q-1");

      expect(result).toEqual({
        success: false,
        message: "Not authenticated",
      });
      expect(prisma.question.updateMany).not.toHaveBeenCalled();
    });

    it("should fail when the question is already deleted or inactive", async () => {
      (getCurrentUser as any).mockResolvedValue(mockUser);
      (prisma.question.updateMany as any).mockResolvedValue({ count: 0 });

      const result = await deleteQuestion("q-1");

      expect(result).toEqual({
        success: false,
        message: "Question not found or already deleted",
      });
    });

    it("should handle database errors", async () => {
      (getCurrentUser as any).mockResolvedValue(mockUser);
      (prisma.question.updateMany as any).mockRejectedValue(
        new Error("DB error"),
      );

      const result = await deleteQuestion("q-1");

      expect(result).toEqual({ success: false, message: "DB error" });
    });
  });

  // getTagsWithQuestionCounts
  describe("getTagsWithQuestionCounts", () => {
    it("should return tags with question counts", async () => {
      (getCurrentUser as any).mockResolvedValue(mockUser);
      const mockTags = [
        {
          id: "tag-1",
          label: "React",
          value: "react",
          _count: { questions: 5 },
        },
        {
          id: "tag-2",
          label: "TypeScript",
          value: "typescript",
          _count: { questions: 3 },
        },
      ];
      (prisma.tag.findMany as any).mockResolvedValue(mockTags);
      (prisma.question.count as any).mockResolvedValueOnce(8).mockResolvedValueOnce(0);

      const result = await getTagsWithQuestionCounts();

      expect(result).toEqual({
        success: true,
        data: [
          { id: "tag-1", label: "React", value: "react", questionCount: 5 },
          {
            id: "tag-2",
            label: "TypeScript",
            value: "typescript",
            questionCount: 3,
          },
        ],
        totalQuestions: 8,
        untaggedCount: 0,
      });
    });

    it("should return tags with zero questions so the strip can decide", async () => {
      (getCurrentUser as any).mockResolvedValue(mockUser);
      const mockTags = [
        {
          id: "tag-1",
          label: "React",
          value: "react",
          _count: { questions: 2 },
        },
        {
          id: "tag-2",
          label: "Unused",
          value: "unused",
          _count: { questions: 0 },
        },
      ];
      (prisma.tag.findMany as any).mockResolvedValue(mockTags);
      (prisma.question.count as any).mockResolvedValue(2);

      const result = await getTagsWithQuestionCounts();

      expect(result?.data).toHaveLength(2);
      expect(result?.data[1].questionCount).toBe(0);
    });

    it("should apply the search filter to counts and total", async () => {
      (getCurrentUser as any).mockResolvedValue(mockUser);
      (prisma.tag.findMany as any).mockResolvedValue([]);
      (prisma.question.count as any).mockResolvedValue(0);

      await getTagsWithQuestionCounts({ search: "react" });

      const searchOr = [
        { question: { contains: "react" } },
        { answer: { contains: "react" } },
      ];
      expect(prisma.tag.findMany).toHaveBeenCalledWith({
        where: { createdBy: mockUser.id },
        include: {
          _count: {
            select: { questions: { where: { createdBy: mockUser.id, deletedAt: null, isActive: true, OR: searchOr } } },
          },
        },
        orderBy: { label: "asc" },
      });
      expect(prisma.question.count).toHaveBeenCalledWith({
        where: { createdBy: mockUser.id, deletedAt: null, isActive: true, OR: searchOr },
      });
    });

    it("should apply folder scope to tag counts and the distinct total", async () => {
      (getCurrentUser as any).mockResolvedValue(mockUser);
      (prisma.tag.findMany as any).mockResolvedValue([]);
      (prisma.question.count as any).mockResolvedValue(0);

      await getTagsWithQuestionCounts({ folderId: null });

      const scopedWhere = { createdBy: mockUser.id, deletedAt: null, isActive: true, folderId: null };
      expect(prisma.tag.findMany).toHaveBeenCalledWith({
        where: { createdBy: mockUser.id },
        include: {
          _count: {
            select: { questions: { where: scopedWhere } },
          },
        },
        orderBy: { label: "asc" },
      });
      expect(prisma.question.count).toHaveBeenCalledWith({ where: scopedWhere });
    });

    it("should count the total as distinct questions, not summed tag counts", async () => {
      (getCurrentUser as any).mockResolvedValue(mockUser);
      const mockTags = [
        {
          id: "tag-1",
          label: "React",
          value: "react",
          _count: { questions: 5 },
        },
        {
          id: "tag-2",
          label: "TypeScript",
          value: "typescript",
          _count: { questions: 3 },
        },
      ];
      (prisma.tag.findMany as any).mockResolvedValue(mockTags);
      // 6 unique questions: a multi-tag question is counted under each tag
      // (5 + 3 = 8 tag hits) but the total stays the distinct row count.
      (prisma.question.count as any).mockResolvedValue(6);

      const result = await getTagsWithQuestionCounts();

      expect(result?.data[0].questionCount).toBe(5);
      expect(result?.data[1].questionCount).toBe(3);
      expect(result?.totalQuestions).toBe(6);
      expect(prisma.question.count).toHaveBeenCalledWith({
        where: { createdBy: mockUser.id, deletedAt: null, isActive: true },
      });
    });

    it("should return error for unauthenticated user", async () => {
      (getCurrentUser as any).mockResolvedValue(null);

      const result = await getTagsWithQuestionCounts();

      expect(result).toEqual({
        success: false,
        message: "Not authenticated",
      });
      expect(prisma.tag.findMany).not.toHaveBeenCalled();
    });

    it("should handle database errors", async () => {
      (getCurrentUser as any).mockResolvedValue(mockUser);
      (prisma.tag.findMany as any).mockRejectedValue(
        new Error("DB error"),
      );

      const result = await getTagsWithQuestionCounts();

      expect(result).toEqual({ success: false, message: "DB error" });
    });
  });


  describe("question folder actions", () => {
    it("reports total folder questions for deletion separately from the visible active count", async () => {
      (getCurrentUser as any).mockResolvedValue(mockUser);
      (prisma.questionFolder.findMany as any).mockResolvedValue([
        {
          id: "folder-1",
          name: "Behavioral",
          createdAt: new Date("2026-12-11T00:00:00.000Z"),
          updatedAt: new Date("2026-12-11T00:00:00.000Z"),
          _count: { questions: 1 },
        },
      ]);
      (prisma.question.count as any)
        .mockResolvedValueOnce(3)
        .mockResolvedValueOnce(2);
      (prisma.question.groupBy as any).mockResolvedValue([
        { folderId: "folder-1", _count: { _all: 2 } },
      ]);

      const result = await getQuestionFolders();

      expect(result?.data?.folders?.[0]).toMatchObject({
        id: "folder-1",
        questionCount: 1,
        totalQuestionCount: 2,
      });
      expect(prisma.question.groupBy).toHaveBeenCalledWith({
        by: ["folderId"],
        where: { createdBy: mockUser.id, folderId: { not: null } },
        _count: { _all: true },
      });
    });

    it("propagates a stable duplicate-name error code for localized UI copy", async () => {
      (getCurrentUser as any).mockResolvedValue(mockUser);
      (prisma.questionFolder.findFirst as any).mockResolvedValue({ id: "existing-folder" });

      const result = await createQuestionFolder("Behavioral");

      expect(result).toMatchObject({
        success: false,
        code: "DUPLICATE_NAME",
        message: "A folder with this name already exists",
      });
    });
  });
});
