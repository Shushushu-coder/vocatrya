"use server";

import { z } from "zod";
import prisma from "@/lib/db";
import { APP_CONSTANTS } from "@/lib/constants";
import { activeQuestionWhere } from "@/lib/questions/questionVisibility";
import { questionInclude } from "@/lib/questions/questionListService";
import { requireUser } from "./shared";

const id = z.string().min(1);
const selection = z.object({
  questionId: id,
  previous: z.array(id),
  selected: z.array(id).max(APP_CONSTANTS.MAX_JOB_TAGS),
});

export async function saveQuestionTags(input: z.infer<typeof selection>) {
  const { id: userId } = await requireUser();
  const { questionId, previous, selected } = selection.parse(input);
  return prisma.$transaction(async (tx) => {
    const where = { ...activeQuestionWhere(userId), id: questionId };
    const current = await tx.question.findUniqueOrThrow({
      where, select: { tags: { select: { id: true } } },
    });
    const before = new Set(previous);
    if (current.tags.length !== before.size || current.tags.some(tag => !before.has(tag.id))) {
      throw new Error("Question tags changed");
    }
    const owned = await tx.tag.count({ where: { createdBy: userId, id: { in: selected } } });
    if (owned !== selected.length) throw new Error("Invalid tag selection");
    return tx.question.update({
      where,
      data: { tags: { set: selected.map(id => ({ id })) } },
      include: questionInclude,
    });
  });
}

const change = z.object({
  source: id,
  label: id,
  expectedCount: z.number().int().nonnegative(),
  target: id.optional(),
});

// A merge is scoped to the question bank. References outside the visible
// bank (including archived questions) always keep their original tag.
export async function removeQuestionTag(input: z.infer<typeof change>) {
  const { id: userId } = await requireUser();
  const { source, label, expectedCount, target } = change.parse(input);
  if (source === target) throw new Error("Invalid merge target");
  return prisma.$transaction(async (tx) => {
    const where = { id: source, createdBy: userId, label };
    const tag = await tx.tag.findUniqueOrThrow({
      where,
      select: { questions: { where: activeQuestionWhere(userId), select: { id: true } } },
    });
    if (tag.questions.length !== expectedCount) throw new Error("Tag usage changed");
    if (target) {
      await tx.tag.update({
        where: { id: target, createdBy: userId },
        data: { questions: { connect: tag.questions } },
      });
    }
    if (tag.questions.length) {
      await tx.tag.update({ where, data: { questions: { disconnect: tag.questions } } });
      await tx.question.updateMany({
        where: { ...activeQuestionWhere(userId), id: { in: tag.questions.map(q => q.id) } },
        data: { updatedAt: new Date() },
      });
    }
    const deleted = await tx.tag.deleteMany({
      where: {
        ...where, questions: { none: {} }, jobs: { none: {} },
        skills: { none: {} }, careerSkillDetails: { none: {} },
      },
    });
    return { retained: deleted.count === 0 };
  });
}
