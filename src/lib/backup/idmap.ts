import { randomUUID } from "crypto";
import { DEFERRED_FK_FIELDS, MODEL_SPECS, type BackupModel } from "./ordering";

// Foreign keys that are nullable in the schema. A dangling value in one of
// these is degraded to null (the spec's defaultResumeId rule generalised);
// a dangling required key aborts the import instead of silently reshaping it.
const OPTIONAL_FKS = new Set<string>([
  "Resume.FileId",
  "ResumeSection.summaryId",
  "WorkExperience.resumeSectionId",
  "Education.resumeSectionId",
  "LicenseOrCertification.resumeSectionId",
  "OtherSection.resumeSectionId",
  "Job.jobSourceId",
  "Job.locationId",
  "Job.resumeId",
  "Job.coverLetterId",
  "Job.automationId",
  "Contact.interviewId",
  "Contact.companyId",
  "Contact.locationId",
  "Contact.workedAtCompanyId",
  "Contact.roleId",
  "Task.activityTypeId",
  "JobOpportunity.campaignId",
  "JobOpportunity.sourceAutomationId",
  "ApplicationAttempt.submittedResumeVersionId",
  "ApplicationAttempt.submittedResumeArtifactId",
  "ApplicationAttempt.submittedAgainstJdVersionId",
  "ApplicationAttempt.transferredFromAttemptId",
  "CareerInternshipDetail.companyId",
  "CareerEmploymentDetail.companyId",
  // SetNull FK: a v1-v5 backup has no tagId, and a v6 row whose Tag was never
  // exported (or pruned) degrades to null — the skillName snapshot carries on.
  "CareerSkillDetail.tagId",
  // SetNull FK: an attachment whose material row is absent from the backup
  // (or a standard-only restore) degrades to null instead of aborting.
  "CandidateAttachment.materialItemId",
  "ResumeVariant.targetJobOpportunityId",
  "ResumeVariantVersion.targetJdVersionId",
  "ResumeVariantSectionItem.careerMaterialItemId",
  "MatchAnalysis.resumeVariantVersionId",
  "MatchEvidenceLink.careerEvidenceId",
  "MatchEvidenceLink.resumeExpressionId",
  "InterviewSession.jobOpportunityId",
  "InterviewSession.jobDescriptionVersionId",
  // SetNull binding: a session whose prep goal is absent from the backup
  // (older file, pruned group) degrades to unbound — the practice history
  // itself must never be lost over a missing goal pointer.
  "InterviewSession.interviewPrepGoalId",
  // Phase B lock columns: a legacy backup has no AIConnection group, and a
  // pruned/dangling resolvedConnectionId degrades to null rather than
  // failing the import. AIBusinessAssignment.connectionId is deliberately
  // NOT here — it stays required/fail-closed.
  "InterviewSession.resolvedConnectionId",
  "MatchAnalysis.resolvedConnectionId",
  "JobDescriptionParse.resolvedConnectionId",
  "ResumeVariantVersion.resolvedConnectionId",
  "AutomationRun.resolvedConnectionId",
  // Organizational folder pointer: a missing folder degrades a question to
  // unfiled rather than failing the restore; the question content survives.
  "Question.folderId",
  "QuestionInstance.sourceQuestionId",
  // Nullable reflection back-link: a dangling source question degrades to
  // null (snapshot text stays authoritative); present questions remap.
  "ApplicationInterviewReflectionItem.sourceQuestionId",
  "Transcript.sourceArtifactId",
  "DialogueTurn.questionInstanceId",
  "DialogueTurn.answerAttemptId",
  "DialogueTurn.commercialFeedbackItemId",
  "DialogueTurn.summaryGenerationId",
  // SetNull FK: a proposal whose source conversation is absent from the
  // backup (or restored without it) keeps its decision/dispatch evidence
  // with a null source — evidence survives, it never re-arms.
  "AgentOperationProposal.conversationId",
  // Shared checklist entries and operations survive an absent source chat.
  "TodayPlanItem.conversationId",
  "TodayPlanOperation.conversationId",
  // Self-history link: a dangling chain pointer degrades to null rather
  // than failing the import.
  "AgentOperationProposal.supersedesId",
  // Agent task domain pointers are SetNull: the ledger survives a missing
  // opportunity/goal (grounding reports the orphan). A handoff whose session
  // transcript is absent keeps the note with a null session.
  "AgentTask.jobOpportunityId",
  "AgentTask.interviewPrepGoalId",
  "AgentTaskHandoff.sessionId",
  // Memory provenance: a memory whose source conversation is absent from
  // the backup keeps its content with a null source — the entry survives,
  // the pointer never impersonates a conversation it did not come from.
  "UserMemoryEntry.sourceConversationId",
  // SetNull conversion pointer: if the accepted opportunity is absent from
  // an older/pruned backup, the patrol posting survives as undecided-looking
  // metadata rather than failing the restore or pointing at nothing.
  "PatrolDiscoveredPosting.acceptedJobOpportunityId",
]);

// Lock/provenance pointers that must SURVIVE dangling, not degrade: a
// restored ChatConversation bound to a connection that was never exported
// keeps the raw id so the runtime reports the pinned binding missing
// (ASSIGNED_CONNECTION_UNAVAILABLE) instead of silently falling back to
// legacy. Remapped normally when the connection IS in the backup.
const PRESERVE_DANGLING_FKS = new Set<string>([
  "ChatConversation.resolvedConnectionId",
  "ChatTurnStep.resolvedConnectionId",
]);

export class IdMap {
  private map = new Map<string, string>();

  set(oldId: string, newId: string): void {
    this.map.set(oldId, newId);
  }

  get(oldId: string): string | undefined {
    return this.map.get(oldId);
  }

  // Fresh uuids remove a whole class of collision, and an id map has to exist
  // anyway because lookups resolve to pre-existing rows.
  mint(oldId: string): string {
    const newId = randomUUID();
    this.map.set(oldId, newId);
    return newId;
  }
}

export function buildCreateData(
  model: BackupModel,
  row: Record<string, unknown>,
  idMap: IdMap,
  userId: string,
): Record<string, unknown> {
  const spec = MODEL_SPECS[model];
  const data: Record<string, unknown> = { ...row };

  const newId = idMap.get(row.id as string);
  if (!newId) {
    throw new Error(`${model} row ${String(row.id)} has no minted id`);
  }
  data.id = newId;

  for (const field of Object.keys(data)) {
    if (DEFERRED_FK_FIELDS.has(`${model}.${field}`)) {
      data[field] = null;
    }
  }

  for (const field of Object.keys(spec.fks)) {
    const value = data[field];
    if (value === null || value === undefined) {
      data[field] = null;
      continue;
    }
    const mapped = idMap.get(value as string);
    if (mapped) {
      data[field] = mapped;
      continue;
    }
    if (PRESERVE_DANGLING_FKS.has(`${model}.${field}`)) {
      continue;
    }
    if (OPTIONAL_FKS.has(`${model}.${field}`)) {
      data[field] = null;
      continue;
    }
    throw new Error(
      `${model}.${field} points at ${String(value)}, which is not in the backup`,
    );
  }

  // The client supplies the payload, the server supplies the owner — and no
  // model keeps an ownership column it does not declare. Both keys go
  // unconditionally: 14 of the 30 models own through a relation chain and have
  // neither column, so a stray userId riding in on a hand-edited data.json
  // would reach Prisma as an unknown argument and abort the whole import.
  delete data.userId;
  delete data.createdBy;

  if (spec.owner) {
    data[spec.owner] = userId;
  }

  return data;
}
