import type { Prisma } from "@prisma/client";

export const activeQuestionWhere = (userId: string): Prisma.QuestionWhereInput => ({
  createdBy: userId,
  deletedAt: null,
  isActive: true,
});
