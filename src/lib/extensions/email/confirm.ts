import "server-only";

/**
 * User-confirm write path for EXT-EMAIL — the only place email facts become
 * business writes. Everything happens in one transaction through the existing
 * transactional entries (never raw table writes):
 * - draft creation via createAgentOpportunityInTransaction (toolCallId
 *   idempotency key = the proposal id — a double-confirm replays);
 * - process-event writes via updateAgentApplicationStatusInTransaction;
 * - reminder projection via syncProcessStepReminder inside the same tx.
 * The proposal row itself is the replay guard: CONFIRMED proposals return
 * their stored result instead of writing twice.
 */
import type { Prisma, PrismaClient } from "@prisma/client";
import prisma from "@/lib/db";
import { createAgentOpportunityInTransaction } from "@/lib/career/createAgentOpportunity";
import { updateAgentApplicationStatusInTransaction } from "@/lib/career/updateAgentApplicationStatus";
import { syncProcessStepReminder } from "@/lib/reminders/reminderService";
import {
  EMAIL_ERROR,
  EMAIL_PROPOSAL_STATUS,
  EmailError,
  type EmailExtraction,
  type EmailProposalKind,
} from "./types";

type Db = Pick<
  PrismaClient,
  "emailIntakeProposal" | "jobOpportunity"
> & {
  $transaction: PrismaClient["$transaction"];
};

const KIND_STEP: Record<
  EmailProposalKind,
  { category: string; label: string; result?: "passed" | "failed" }
> = {
  INTERVIEW_INVITE: { category: "INTERVIEW", label: "Interview" },
  RESCHEDULE: { category: "INTERVIEW", label: "Interview (rescheduled)" },
  ASSESSMENT_INVITE: { category: "ASSESSMENT", label: "Written exam" },
  PROGRESS_UPDATE: { category: "OTHER", label: "Progress update" },
  OFFER: { category: "OFFER", label: "Offer" },
  REJECTION: { category: "OTHER", label: "Rejection", result: "failed" },
  OTHER_HR: { category: "OTHER", label: "Recruitment update" },
};

export type ConfirmEmailIntakeInput = {
  /** Existing opportunity the user linked, or null when creating a draft. */
  jobOpportunityId?: string | null;
  createDraft?: boolean;
  /** Server-validated overrides (default: extraction facts). */
  companyName?: string;
  jobTitle?: string;
  /** Verbatim extraction eventTime; parsed server-side, never trusted. */
  eventTime?: string | null;
};

export type ConfirmEmailIntakeResult = {
  jobOpportunityId: string;
  stepId: string | null;
  createdOpportunity: boolean;
  stepCreated: boolean;
  replayed: boolean;
};

function parseEventTime(raw: string | null | undefined): Date | null {
  if (!raw) return null;
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return null;
  // Guard against hallucinated far-past/far-future dates.
  const now = Date.now();
  if (parsed.getTime() < now - 400 * 86_400_000) return null;
  if (parsed.getTime() > now + 400 * 86_400_000) return null;
  return parsed;
}

export async function confirmEmailIntakeProposal(input: {
  userId: string;
  proposalId: string;
  confirm: ConfirmEmailIntakeInput;
  db?: Db;
}): Promise<ConfirmEmailIntakeResult> {
  const db = input.db ?? (prisma as unknown as Db);
  const proposal = await db.emailIntakeProposal.findFirst({
    where: { id: input.proposalId, userId: input.userId },
  });
  if (!proposal) {
    throw new EmailError(EMAIL_ERROR.PROPOSAL_NOT_FOUND);
  }

  // Replay guard: a repeated confirm returns the stored result verbatim.
  if (proposal.status === EMAIL_PROPOSAL_STATUS.CONFIRMED) {
    const stored = proposal.resultJson ? JSON.parse(proposal.resultJson) : null;
    if (stored?.jobOpportunityId) {
      return { ...stored, replayed: true } as ConfirmEmailIntakeResult;
    }
    throw new EmailError(EMAIL_ERROR.PROPOSAL_ALREADY_RESOLVED);
  }
  if (proposal.status !== EMAIL_PROPOSAL_STATUS.PENDING) {
    throw new EmailError(EMAIL_ERROR.PROPOSAL_ALREADY_RESOLVED);
  }

  const extraction = JSON.parse(proposal.extractionJson) as EmailExtraction;
  const kind = proposal.kind as EmailProposalKind;
  const stepSpec = KIND_STEP[kind] ?? KIND_STEP.PROGRESS_UPDATE;

  const companyName =
    input.confirm.companyName?.trim() || extraction.companyName || "";
  const jobTitle =
    input.confirm.jobTitle?.trim() || extraction.jobTitle || "";

  const useExistingId = input.confirm.jobOpportunityId ?? null;
  const wantDraft = input.confirm.createDraft === true || !useExistingId;
  if (!useExistingId && wantDraft && (companyName === "" || jobTitle === "")) {
    // A draft without both names would be an unidentifiable orphan.
    throw new EmailError(EMAIL_ERROR.CONFIRM_INVALID);
  }

  const eventAt = parseEventTime(
    input.confirm.eventTime ?? extraction.eventTime,
  );
  const source = proposal.sourceJson
    ? (JSON.parse(proposal.sourceJson) as { subject?: string | null })
    : {};
  const notesParts = [
    extraction.summary ?? null,
    extraction.eventTime && !eventAt ? `time: ${extraction.eventTime}` : null,
    extraction.location ? `location: ${extraction.location}` : null,
    extraction.meetingLink ? `link: ${extraction.meetingLink}` : null,
    source.subject ? `email: ${source.subject}` : null,
  ].filter((part): part is string => typeof part === "string" && part !== "");
  const notes = notesParts.join("\n").slice(0, 2000) || undefined;

  const result = await db.$transaction(async (tx) => {
    let jobOpportunityId = useExistingId;
    let createdOpportunity = false;

    if (jobOpportunityId) {
      const owned = await tx.jobOpportunity.findFirst({
        where: { id: jobOpportunityId, userId: input.userId, archivedAt: null },
        select: { id: true },
      });
      if (!owned) {
        throw new EmailError(EMAIL_ERROR.CONFIRM_INVALID);
      }
    } else {
      const created = await createAgentOpportunityInTransaction(
        tx,
        {
          company: companyName,
          jobTitle,
          source: "email-intake",
          jobUrl: extraction.sourceUrl ?? undefined,
          toolCallId: `email-proposal:${proposal.id}`,
        },
        input.userId,
      );
      jobOpportunityId = created.jobOpportunityId;
      createdOpportunity = true;
    }

    const outcome = await updateAgentApplicationStatusInTransaction(
      tx,
      jobOpportunityId,
      {
        step: {
          category: stepSpec.category,
          label: stepSpec.label,
          result: stepSpec.result,
          scheduledAt: eventAt ?? undefined,
          notes,
        },
      },
      input.userId,
    );

    if (outcome.kind === "not_found" || outcome.kind === "archived") {
      throw new EmailError(EMAIL_ERROR.CONFIRM_INVALID);
    }

    const stepId = outcome.step?.id ?? null;
    if (stepId) {
      await syncProcessStepReminder(tx, input.userId, stepId);
    }

    const snapshot: ConfirmEmailIntakeResult = {
      jobOpportunityId,
      stepId,
      createdOpportunity,
      stepCreated: outcome.step?.created === true,
      replayed: false,
    };

    const claimed = await tx.emailIntakeProposal.updateMany({
      where: { id: proposal.id, status: EMAIL_PROPOSAL_STATUS.PENDING },
      data: {
        status: EMAIL_PROPOSAL_STATUS.CONFIRMED,
        decidedAt: new Date(),
        resultJson: JSON.stringify(snapshot),
      },
    });
    if (claimed.count === 0) {
      throw new EmailError(EMAIL_ERROR.PROPOSAL_ALREADY_RESOLVED);
    }

    return snapshot;
  });

  return result;
}

export async function dismissEmailIntakeProposal(input: {
  userId: string;
  proposalId: string;
  db?: Db;
}): Promise<{ dismissed: boolean }> {
  const db = input.db ?? (prisma as unknown as Db);
  const updated = await db.emailIntakeProposal.updateMany({
    where: {
      id: input.proposalId,
      userId: input.userId,
      status: EMAIL_PROPOSAL_STATUS.PENDING,
    },
    data: {
      status: EMAIL_PROPOSAL_STATUS.DISMISSED,
      decidedAt: new Date(),
    },
  });
  if (updated.count === 0) {
    const exists = await db.emailIntakeProposal.findFirst({
      where: { id: input.proposalId, userId: input.userId },
      select: { id: true },
    });
    if (!exists) throw new EmailError(EMAIL_ERROR.PROPOSAL_NOT_FOUND);
    // Already resolved — idempotent no-op rather than an error.
    return { dismissed: false };
  }
  return { dismissed: true };
}
