import "server-only";

/**
 * Durable proposal creation for EXT-EMAIL. Proposals are minimized facts:
 * source metadata + extraction + match candidates, never body text. Creation
 * is dedupe-keyed, so re-scans and re-clicks can never duplicate a proposal.
 */
import { createHash } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import prisma from "@/lib/db";
import {
  EMAIL_PROPOSAL_STATUS,
  type EmailExtraction,
  type EmailProposalKind,
  type MatchCandidate,
  type NormalizedMailItem,
} from "./types";

type Db = Pick<PrismaClient, "emailIntakeProposal" | "emailMessageScan">;

/**
 * Stable dedupe identity (D7, frozen in the schema comment):
 * sha256(provider|accountEmail|providerMessageId|kind|contentHash).
 * The same message re-scanned with unchanged content reproduces the key and
 * can never duplicate a proposal; cross-message merge for reschedules is a
 * later refinement (the RESCHEDULE kind + SUPERSEDED status exist for it).
 */
export function buildDedupeKey(input: {
  provider: string;
  accountEmail: string;
  extraction: EmailExtraction;
  item: NormalizedMailItem;
}): string {
  const h = createHash("sha256");
  h.update(input.provider);
  h.update("|");
  h.update(input.accountEmail.toLowerCase());
  h.update("|");
  h.update(input.item.providerMessageId);
  h.update("|");
  h.update(input.extraction.kind ?? "OTHER_HR");
  h.update("|");
  h.update(input.item.contentHash);
  return h.digest("hex").slice(0, 40);
}

/**
 * Create the proposal row for a candidate scan. Returns null when an active
 * (PENDING/CONFIRMED) proposal already holds the dedupe key — the merge rule
 * for repeated mail and reschedule follow-ups. A DISMISSED proposal does not
 * block a fresh one when the user re-scans after dismissing by accident; the
 * user can dismiss again, costs nothing.
 */
export async function createIntakeProposal(input: {
  userId: string;
  provider: string;
  accountEmail: string;
  item: NormalizedMailItem;
  extraction: EmailExtraction;
  matches: MatchCandidate[];
  db?: Db;
}): Promise<{ proposalId: string; created: boolean }> {
  const db = input.db ?? prisma;
  const dedupeKey = buildDedupeKey({
    provider: input.provider,
    accountEmail: input.accountEmail,
    extraction: input.extraction,
    item: input.item,
  });

  // The (userId, dedupeKey) unique index is the hard guard; the read-first
  // keeps the common path cheap. Any status dedupes — a dismissed proposal
  // for the same unchanged message must not resurrect on every refresh.
  const existing = await db.emailIntakeProposal.findFirst({
    where: { userId: input.userId, dedupeKey },
    select: { id: true },
  });
  if (existing) {
    return { proposalId: existing.id, created: false };
  }

  const row = await db.emailIntakeProposal.create({
    data: {
      userId: input.userId,
      provider: input.provider,
      accountEmail: input.accountEmail,
      dedupeKey,
      kind: (input.extraction.kind ?? "PROGRESS_UPDATE") as EmailProposalKind,
      confidence: Math.round(input.extraction.confidence),
      sourceJson: JSON.stringify({
        subject: input.item.subject,
        fromAddress: input.item.fromAddress,
        receivedAt: input.item.receivedAt.toISOString(),
        providerMessageId: input.item.providerMessageId,
      }),
      extractionJson: JSON.stringify(input.extraction),
      matchJson: JSON.stringify(input.matches),
    },
    select: { id: true },
  });
  return { proposalId: row.id, created: true };
}

export type ProposalListItem = {
  id: string;
  kind: EmailProposalKind;
  status: string;
  confidence: number;
  createdAt: string;
  source: {
    subject: string | null;
    fromAddress: string | null;
    receivedAt: string | null;
  };
  extraction: EmailExtraction;
  matches: MatchCandidate[];
};

function parseJson<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export async function listPendingProposals(
  userId: string,
  db: Db = prisma,
): Promise<ProposalListItem[]> {
  const rows = await db.emailIntakeProposal.findMany({
    where: { userId, status: EMAIL_PROPOSAL_STATUS.PENDING },
    orderBy: { createdAt: "desc" },
    take: 100,
  });
  return rows.map((row) => ({
    id: row.id,
    kind: row.kind as EmailProposalKind,
    status: row.status,
    confidence: row.confidence,
    createdAt: row.createdAt.toISOString(),
    source: parseJson(row.sourceJson, {
      subject: null,
      fromAddress: null,
      receivedAt: null,
    }),
    extraction: parseJson<EmailExtraction>(row.extractionJson, {
      isRecruitmentRelated: false,
      kind: null,
      confidence: 0,
      companyName: null,
      jobTitle: null,
      eventTime: null,
      location: null,
      meetingLink: null,
      sourceUrl: null,
      deadline: null,
      summary: null,
      supersedes: false,
    }),
    matches: parseJson<MatchCandidate[]>(row.matchJson, []),
  }));
}
