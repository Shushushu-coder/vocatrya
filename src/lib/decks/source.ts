import "server-only";

import type { PrismaClient } from "@prisma/client";
import prisma from "@/lib/db";
import {
  buildCareerMaterialProfileHref,
  buildInterviewDebriefHref,
  isDeckAiCareerMaterialType,
  DECK_AI_CAREER_MATERIAL_TYPES,
  type DeckAiCareerMaterialType,
  type DeckAiSourceOptions,
  type DeckSourceLinkDTO,
} from "./aiDraft";
import type { DeckSourceType } from "./types";

export class DeckSourceError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "DeckSourceError";
  }
}

export type DeckSourceDbClient = Pick<
  PrismaClient,
  "careerMaterialItem" | "applicationProcessStep"
>;

const MATERIAL_OPTION_SELECT = {
  id: true,
  type: true,
  title: true,
  updatedAt: true,
} as const;

const INTERVIEW_OPTION_SELECT = {
  id: true,
  label: true,
  interviewDetail: { select: { reflectionCompletedAt: true } },
  applicationAttempt: {
    select: {
      jobOpportunity: {
        select: {
          title: true,
          company: { select: { label: true } },
        },
      },
    },
  },
} as const;

type PreferredDeckAiSource = {
  type: "CAREER_MATERIAL" | "INTERVIEW_DEBRIEF";
  sourceId: string;
};

function client(db?: DeckSourceDbClient): DeckSourceDbClient {
  return db ?? prisma;
}

function sourceNotFound(): never {
  throw new DeckSourceError(
    "DECK_SOURCE_NOT_FOUND",
    "The selected deck source was not found.",
  );
}

function assertActiveCareerMaterialRow<
  T extends { type: string; archivedAt: Date | null },
>(row: T | null): asserts row is T & { archivedAt: null } {
  if (!row) sourceNotFound();
  if (row.archivedAt !== null) {
    throw new DeckSourceError(
      "DECK_SOURCE_ARCHIVED",
      "Archived career materials cannot be used as a deck source.",
    );
  }
  if (!isDeckAiCareerMaterialType(row.type)) {
    throw new DeckSourceError(
      "DECK_SOURCE_UNSUPPORTED",
      "This career material type cannot be used as a deck source.",
    );
  }
}

type InterviewSourceStateRow = {
  category: string;
  interviewDetail: { reflectionCompletedAt: Date | null } | null;
  applicationAttempt: {
    archivedAt: Date | null;
    jobOpportunity: { archivedAt: Date | null };
  };
} | null;

function assertActiveInterviewDebriefRow(
  row: InterviewSourceStateRow,
): asserts row is NonNullable<InterviewSourceStateRow> {
  if (!row) sourceNotFound();
  if (row.applicationAttempt.archivedAt !== null) {
    throw new DeckSourceError(
      "DECK_SOURCE_ARCHIVED",
      "Archived application attempts cannot be used as a deck source.",
    );
  }
  if (row.applicationAttempt.jobOpportunity.archivedAt !== null) {
    throw new DeckSourceError(
      "DECK_SOURCE_ARCHIVED",
      "Interview debriefs under archived jobs cannot be used as a deck source.",
    );
  }
  if (row.category !== "INTERVIEW") {
    throw new DeckSourceError(
      "DECK_SOURCE_UNSUPPORTED",
      "Only interview rounds can be used as an interview debrief source.",
    );
  }
  if (!row.interviewDetail || row.interviewDetail.reflectionCompletedAt === null) {
    throw new DeckSourceError(
      "DECK_SOURCE_NOT_COMPLETED",
      "Only completed interview reflections can be used as a deck source.",
    );
  }
}

/**
 * Server-side ownership + active-state verification for the weak polymorphic
 * source reference. This is intentionally independent from the deck row so
 * later archive/delete operations degrade the jump badge instead of breaking
 * deck reads.
 */
export async function assertDeckSourceReferenceActive(
  userId: string,
  sourceType: DeckSourceType,
  sourceId: string,
  db?: DeckSourceDbClient,
): Promise<void> {
  const dbClient = client(db);
  if (sourceType === "CAREER_MATERIAL") {
    const row = await dbClient.careerMaterialItem.findFirst({
      where: { id: sourceId, userId },
      select: { type: true, archivedAt: true },
    });
    assertActiveCareerMaterialRow(row);
    return;
  }

  const row = await dbClient.applicationProcessStep.findFirst({
    where: {
      id: sourceId,
      applicationAttempt: { userId },
    },
    select: {
      category: true,
      interviewDetail: { select: { reflectionCompletedAt: true } },
      applicationAttempt: {
        select: {
          archivedAt: true,
          jobOpportunity: { select: { archivedAt: true } },
        },
      },
    },
  });
  assertActiveInterviewDebriefRow(row);
}

function compactDetail(parts: Array<string | null | undefined>): string | null {
  const text = parts
    .map((part) => (typeof part === "string" ? part.trim() : ""))
    .filter(Boolean)
    .join(" · ");
  return text || null;
}

/**
 * Resolves the optional editor jump badge. Invalid, foreign-owned, archived,
 * incomplete, or deleted sources return null rather than throwing — and no
 * title captured before validation is ever exposed by this function.
 */
export async function resolveDeckSourceLink(
  userId: string,
  sourceType: DeckSourceType | null,
  sourceId: string | null,
  db?: DeckSourceDbClient,
): Promise<DeckSourceLinkDTO | null> {
  if (
    !sourceId ||
    (sourceType !== "CAREER_MATERIAL" && sourceType !== "INTERVIEW_DEBRIEF")
  ) {
    return null;
  }
  const dbClient = client(db);
  try {
    if (sourceType === "CAREER_MATERIAL") {
      await assertDeckSourceReferenceActive(userId, sourceType, sourceId, dbClient);
      const row = await dbClient.careerMaterialItem.findFirst({
        where: {
          id: sourceId,
          userId,
          archivedAt: null,
          type: { in: [...DECK_AI_CAREER_MATERIAL_TYPES] },
        },
        select: {
          id: true,
          type: true,
          title: true,
          archivedAt: true,
          projectDetail: {
            select: { organizationName: true, roleTitle: true },
          },
          internshipDetail: {
            select: { organizationName: true, roleTitle: true },
          },
          employmentDetail: {
            select: { organizationName: true, roleTitle: true },
          },
          researchDetail: {
            select: { institution: true, roleTitle: true },
          },
        },
      });
      assertActiveCareerMaterialRow(row);
      const detailRow =
        row.projectDetail ?? row.internshipDetail ?? row.employmentDetail ?? null;
      const organization =
        detailRow?.organizationName ?? row.researchDetail?.institution ?? null;
      const role = detailRow?.roleTitle ?? row.researchDetail?.roleTitle ?? null;
      return {
        sourceType,
        sourceId,
        title: row.title,
        detail: compactDetail([organization, role]),
        href: buildCareerMaterialProfileHref(row.type, row.id),
      };
    }

    await assertDeckSourceReferenceActive(userId, sourceType, sourceId, dbClient);
    const row = await dbClient.applicationProcessStep.findFirst({
      where: {
        id: sourceId,
        category: "INTERVIEW",
        applicationAttempt: {
          userId,
          archivedAt: null,
          jobOpportunity: { archivedAt: null },
        },
        interviewDetail: {
          is: { reflectionCompletedAt: { not: null } },
        },
      },
      select: {
        id: true,
        category: true,
        label: true,
        interviewDetail: { select: { reflectionCompletedAt: true } },
        applicationAttempt: {
          select: {
            archivedAt: true,
            jobOpportunity: {
              select: {
                id: true,
                title: true,
                archivedAt: true,
                company: { select: { label: true } },
              },
            },
          },
        },
      },
    });
    assertActiveInterviewDebriefRow(row);
    const opportunity = row.applicationAttempt.jobOpportunity;
    return {
      sourceType,
      sourceId,
      title: row.label,
      detail: compactDetail([opportunity.company.label, opportunity.title]),
      href: buildInterviewDebriefHref(opportunity.id, row.id),
    };
  } catch (error) {
    if (error instanceof DeckSourceError) return null;
    throw error;
  }
}

/** Wizard source choices are active-only and bounded; no archived row leaks into the picker. */
export async function listDeckAiSourceOptions(
  userId: string,
  db?: DeckSourceDbClient,
  preferred?: PreferredDeckAiSource | null,
): Promise<DeckAiSourceOptions> {
  const dbClient = client(db);
  const [materials, interviews] = await Promise.all([
    dbClient.careerMaterialItem.findMany({
      where: {
        userId,
        archivedAt: null,
        type: { in: [...DECK_AI_CAREER_MATERIAL_TYPES] },
      },
      select: MATERIAL_OPTION_SELECT,
      orderBy: { updatedAt: "desc" },
      take: 50,
    }),
    dbClient.applicationProcessStep.findMany({
      where: {
        category: "INTERVIEW",
        applicationAttempt: {
          userId,
          archivedAt: null,
          jobOpportunity: { archivedAt: null },
        },
        interviewDetail: {
          is: { reflectionCompletedAt: { not: null } },
        },
      },
      select: INTERVIEW_OPTION_SELECT,
      orderBy: { updatedAt: "desc" },
      take: 80,
    }),
  ]);

  const preferredMaterial =
    preferred?.type === "CAREER_MATERIAL" &&
    !materials.some((row) => row.id === preferred.sourceId)
      ? await dbClient.careerMaterialItem.findFirst({
          where: {
            id: preferred.sourceId,
            userId,
            archivedAt: null,
            type: { in: [...DECK_AI_CAREER_MATERIAL_TYPES] },
          },
          select: MATERIAL_OPTION_SELECT,
        })
      : null;
  const visibleInterviews = interviews
    .filter((row) => row.interviewDetail?.reflectionCompletedAt)
    .sort((a, b) => {
      const aTime = a.interviewDetail?.reflectionCompletedAt?.getTime() ?? 0;
      const bTime = b.interviewDetail?.reflectionCompletedAt?.getTime() ?? 0;
      return bTime - aTime;
    })
    .slice(0, 50);
  const preferredInterview =
    preferred?.type === "INTERVIEW_DEBRIEF" &&
    !visibleInterviews.some((row) => row.id === preferred.sourceId)
      ? await dbClient.applicationProcessStep.findFirst({
          where: {
            id: preferred.sourceId,
            category: "INTERVIEW",
            applicationAttempt: {
              userId,
              archivedAt: null,
              jobOpportunity: { archivedAt: null },
            },
            interviewDetail: {
              is: { reflectionCompletedAt: { not: null } },
            },
          },
          select: INTERVIEW_OPTION_SELECT,
        })
      : null;

  const toMaterialOption = (row: (typeof materials)[number]) => ({
    id: row.id,
    type: row.type as DeckAiCareerMaterialType,
    title: row.title,
    updatedAt: row.updatedAt.toISOString(),
  });
  const toInterviewOption = (row: (typeof interviews)[number]) => ({
    id: row.id,
    label: row.label,
    jobTitle: row.applicationAttempt.jobOpportunity.title,
    company: row.applicationAttempt.jobOpportunity.company.label,
    completedAt: row.interviewDetail!.reflectionCompletedAt!.toISOString(),
  });

  return {
    careerMaterials: [
      ...(preferredMaterial ? [toMaterialOption(preferredMaterial)] : []),
      ...materials.map(toMaterialOption),
    ],
    interviewDebriefs: [
      ...(preferredInterview ? [toInterviewOption(preferredInterview)] : []),
      ...visibleInterviews.map(toInterviewOption),
    ],
  };
}
