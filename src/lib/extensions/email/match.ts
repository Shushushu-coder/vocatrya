import "server-only";

/**
 * Local job matching for EXT-EMAIL. Pure read: scores extraction facts
 * against the user's open JobOpportunities. Matching is deterministic and
 * local — the candidate list is evidence for the user, never a silent write.
 */
import type { PrismaClient } from "@prisma/client";
import prisma from "@/lib/db";
import type { EmailExtraction, MatchCandidate } from "./types";

type Db = Pick<PrismaClient, "jobOpportunity">;

function normalize(value: string): string {
  return value
    .toLowerCase()
    .replace(/\s+/g, "")
    .replace(/[（(].*?[)）]/g, "")
    .trim();
}

function overlapScore(a: string, b: string): number {
  const na = normalize(a);
  const nb = normalize(b);
  if (na === "" || nb === "") return 0;
  if (na === nb) return 100;
  if (na.includes(nb) || nb.includes(na)) return 80;
  // Bigram overlap as a cheap fuzzy measure for CJK-friendly matching.
  const bigrams = (s: string) => {
    const set = new Set<string>();
    for (let i = 0; i < s.length - 1; i++) set.add(s.slice(i, i + 2));
    if (s.length === 1) set.add(s);
    return set;
  };
  const sa = bigrams(na);
  const sb = bigrams(nb);
  if (sa.size === 0 || sb.size === 0) return 0;
  let hits = 0;
  for (const gram of sa) if (sb.has(gram)) hits++;
  return Math.round((hits / Math.max(sa.size, sb.size)) * 100);
}

/**
 * Score extraction facts against open opportunities; returns up to 3
 * candidates above a minimal bar, best first. Archived/closed opportunities
 * are not match targets.
 */
export async function matchJobCandidates(input: {
  userId: string;
  companyName: string | null;
  jobTitle: string | null;
  db?: Db;
}): Promise<MatchCandidate[]> {
  const db = input.db ?? prisma;
  if (!input.companyName && !input.jobTitle) return [];

  const opportunities = await db.jobOpportunity.findMany({
    where: { userId: input.userId, archivedAt: null },
    select: {
      id: true,
      title: true,
      status: true,
      company: { select: { label: true } },
    },
    take: 200,
  });

  const scored: MatchCandidate[] = [];
  for (const opportunity of opportunities) {
    const evidence: string[] = [];
    let score = 0;
    if (input.companyName) {
      const companyScore = overlapScore(
        input.companyName,
        opportunity.company.label,
      );
      if (companyScore >= 50) {
        score += companyScore * 0.6;
        evidence.push(`company:${companyScore}`);
      }
    }
    if (input.jobTitle) {
      const titleScore = overlapScore(input.jobTitle, opportunity.title);
      if (titleScore >= 40) {
        score += titleScore * 0.4;
        evidence.push(`title:${titleScore}`);
      }
    }
    if (score >= 40 && evidence.length > 0) {
      scored.push({
        jobOpportunityId: opportunity.id,
        title: opportunity.title,
        companyName: opportunity.company.label,
        status: opportunity.status,
        score: Math.round(score),
        evidence,
      });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, 3);
}

/** Convenience wrapper used by the sync pipeline. */
export async function matchExtraction(input: {
  userId: string;
  extraction: EmailExtraction;
  db?: Db;
}): Promise<MatchCandidate[]> {
  return matchJobCandidates({
    userId: input.userId,
    companyName: input.extraction.companyName,
    jobTitle: input.extraction.jobTitle,
    db: input.db,
  });
}
