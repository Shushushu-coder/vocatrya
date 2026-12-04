import "server-only";

import type { PrismaClient } from "@prisma/client";
import prisma from "@/lib/db";
import { CareerRuntimeError } from "./errors";
import { MATCH_ANALYSIS_STATUS, MATCH_ANALYSIS_TYPE } from "./identities";

const JD_SUMMARY_MAX_CHARS = 1800;

function clip(value: string, max = JD_SUMMARY_MAX_CHARS): string {
  const compact = value.replace(/\r\n/g, "\n").trim();
  return compact.length > max ? `${compact.slice(0, max).trimEnd()}…` : compact;
}

/** Deterministic core-requirement excerpt for canonical raw-text JD parses. */
export function summarizeJobDescriptionCore(rawContent: string | null | undefined): string | null {
  if (!rawContent?.trim()) return null;
  const lines = rawContent
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const requirementLine = /(任职要求|岗位要求|职位要求|资格要求|必备|优先要求|加分项|技能要求|requirements?|qualifications?|required|preferred|must[- ]have)/i;
  const dutyLine = /(岗位职责|工作职责|职位职责|工作内容|responsibilities|what you.ll do)/i;
  const requirementIndex = lines.findIndex((line) => requirementLine.test(line));
  if (requirementIndex >= 0) {
    const stop = lines.findIndex((line, index) => index > requirementIndex && dutyLine.test(line));
    return clip(lines.slice(requirementIndex, stop > requirementIndex ? stop : Math.min(lines.length, requirementIndex + 18)).join("\n"));
  }
  const dutyIndex = lines.findIndex((line) => dutyLine.test(line));
  if (dutyIndex >= 0) return clip(lines.slice(dutyIndex, Math.min(lines.length, dutyIndex + 14)).join("\n"));
  return clip(lines.slice(0, 18).join("\n"), 1200);
}

export type ResumeTargetJobCompareDTO = {
  job: {
    id: string;
    title: string;
    companyName: string | null;
    archived: boolean;
  };
  jd: {
    id: string;
    versionNumber: number;
    capturedAt: Date;
    coreSummary: string;
  } | null;
  deepMatch: {
    id: string;
    completedAt: Date | null;
    createdAt: Date;
    overallScore: number | null;
    gaps: string | null;
    resumeOptimizationOpportunities: string | null;
    resumeLabel: string | null;
  } | null;
};

/** Read the bound job, current JD excerpt and latest valid DEEP_MATCH for the workspace side tab. */
export async function getResumeTargetJobCompareData(
  userId: string,
  jobOpportunityId: string,
  db: PrismaClient = prisma,
): Promise<ResumeTargetJobCompareDTO> {
  const job = await db.jobOpportunity.findFirst({
    where: { id: jobOpportunityId, userId },
    select: {
      id: true,
      title: true,
      archivedAt: true,
      company: { select: { label: true } },
      currentJdVersion: {
        select: { id: true, versionNumber: true, capturedAt: true, rawContent: true },
      },
    },
  });
  if (!job) throw new CareerRuntimeError("TARGET_JOB_NOT_FOUND", "Target job opportunity not found");

  const analyses = await db.matchAnalysis.findMany({
    where: {
      userId,
      jobOpportunityId,
      analysisType: MATCH_ANALYSIS_TYPE.DEEP_MATCH,
      status: MATCH_ANALYSIS_STATUS.COMPLETED,
      isStale: false,
    },
    orderBy: [{ createdAt: "desc" }, { id: "asc" }],
    take: 5,
    include: {
      deepMatchDetail: true,
      resumeVariantVersion: {
        select: {
          versionNumber: true,
          resumeVariant: { select: { name: true } },
        },
      },
    },
  });
  const latest = analyses.find((row) => row.deepMatchDetail);
  return {
    job: {
      id: job.id,
      title: job.title,
      companyName: job.company.label,
      archived: job.archivedAt !== null,
    },
    jd: job.currentJdVersion
      ? {
          id: job.currentJdVersion.id,
          versionNumber: job.currentJdVersion.versionNumber,
          capturedAt: job.currentJdVersion.capturedAt,
          coreSummary: summarizeJobDescriptionCore(job.currentJdVersion.rawContent) ?? "",
        }
      : null,
    deepMatch: latest?.deepMatchDetail
      ? {
          id: latest.id,
          completedAt: latest.completedAt,
          createdAt: latest.createdAt,
          overallScore: latest.deepMatchDetail.overallScore,
          gaps: latest.deepMatchDetail.gaps,
          resumeOptimizationOpportunities: latest.deepMatchDetail.resumeOptimizationOpportunities,
          resumeLabel: latest.resumeVariantVersion
            ? `${latest.resumeVariantVersion.resumeVariant.name} · v${latest.resumeVariantVersion.versionNumber}`
            : null,
        }
      : null,
  };
}
