import type { JobBoard, LeverHost } from "@/models/automation.model";
import { CoverLetter, Resume } from "./profile.model";
import type { JobContactLink } from "./contact.model";

export interface JobForm {
  id?: string;
  userId?: string;
  source: string;
  title: string;
  type: string;
  company: string;
  location: string;
  status: string;
  dueDate?: Date | null;
  dateApplied?: Date;
  salaryRange?: string;
  recruitmentCohort?: string | null;
  recruitmentBatch?: string | null;
  jobDescription: string;
  jobUrl?: string;
  applied: boolean;
  workplaceType?: string | null;
}

export interface Tag {
  id: string;
  label: string;
  value: string;
  createdBy: string;
  _count?: {
    // Absent under the A+B read family — no Tag→JobOpportunity relation
    // exists, so there is no honest number to show.
    jobs?: number;
    questions: number;
    skills: number;
    // CareerSkillDetail.tagId references, including archived material rows.
    careerSkillDetails?: number;
  };
}

export interface JobResponse {
  id: string;
  userId: string;
  JobTitle: JobTitle;
  Company: Company;
  companySize?: string | null;
  Status: JobStatus;
  Location: JobLocation | null;
  JobSource: JobSource | null;
  jobType: string;
  workplaceType?: string | null;
  createdAt: Date;
  appliedDate: Date | null;
  /** Instant carrier only — null on a pure deadlineOn dateOnly row. */
  dueDate: Date | null;
  /** "YYYY-MM-DD" calendar-day deadline carrier (canonical/A+B rows). */
  deadlineOn?: string | null;
  /** Normalized: "dateOnly" | "minute" | "fullInstant" | "unknown" | null. */
  deadlinePrecision?: string | null;
  recruitmentCohort?: string | null;
  recruitmentBatch?: string | null;
  salaryRange: string | null;
  description: string;
  descriptionFormat?: string;
  jobUrl: string;
  applied: boolean;
  resumeId?: string;
  Resume?: Resume;
  coverLetterId?: string;
  CoverLetter?: CoverLetter;
  matchScore?: number | null;
  matchData?: string | null;
  tags?: Tag[];
  contactLinks?: JobContactLink[];
  createdVia?: string | null;
  discoveryStatus?: string | null;
  /** UI-RC-JOB-ORDER: non-null = the job sits in the pinned section. */
  pinnedAt?: Date | null;
  descriptionCompleteness?: DescriptionCompleteness | null;
  _count?: { Notes?: number };
  /** Canonical A+B compat projection — present on JobOpportunity views only.
   *  uiStatus is the derived board status ("archived" when archivedAt is set,
   *  which makes the whole view read-only). */
  abCompat?: {
    uiStatus: string;
    hasApplicationAttempt: boolean;
    resumeUnsupported: boolean;
    coverLetterUnsupported: boolean;
    matchUnsupported: boolean;
    tagsUnsupported: boolean;
  };
}

export type JobsViewMode = "table" | "cards";

export interface JobTitle {
  id: string;
  label: string;
  value: string;
  createdBy: string;
  _count?: {
    jobs: number;
    jobsTotal?: number;
  };
}

export interface Company {
  id: string;
  label: string;
  value: string;
  createdBy: string;
  logoUrl?: string;
  watched?: boolean;
  watchedAt?: Date | null;
  atsProvider?: JobBoard | null;
  atsToken?: string | null;
  atsHost?: LeverHost | null;
  websiteUrl?: string | null;
  careersUrl?: string | null;
  industry?: string | null;
  _count?: {
    jobsApplied: number;
    jobsRejected?: number;
    jobsTotal?: number;
    contacts?: number;
    careerInternshipDetails?: number;
    careerEmploymentDetails?: number;
  };
}

export interface JobStatus {
  id: string;
  label: string;
  value: string;
}

export interface JobSource {
  id: string;
  label: string;
  value: string;
  createdBy: string;
  _count?: {
    jobsApplied: number;
    jobsTotal?: number;
  };
}

export interface JobLocation {
  id: string;
  label: string;
  value: string;
  stateProv?: string;
  country?: string;
  createdBy: string;
  _count?: {
    jobsApplied: number;
    jobsTotal?: number;
  };
}

export interface Country {
  id: string;
  label: string;
  value: string;
}

export enum JOB_TYPES {
  FT = "Full-time",
  PT = "Part-time",
  C = "Contract",
  INTERNSHIP = "Internship",
}

export enum WORKPLACE_TYPES {
  REMOTE = "Remote",
  HYBRID = "Hybrid",
  ONSITE = "Onsite",
}

// Matches free-text input against a fixed enum, ignoring case and separators,
// and returns its [key, label] pair. These are closed sets, so — unlike
// canonicalizeEntityValue, which keeps punctuation on purpose so "C++" and
// "C#" cannot collapse — folding separators here is safe. Postings write
// "On-site" far more often than "Onsite", and rejecting the variant used to
// fail the whole save. Lives here rather than in resolve.ts because
// mcp.schema.ts needs it too and cannot import Prisma.
export function matchEnumEntry(
  members: Record<string, string>,
  input: string,
): [string, string] | undefined {
  const fold = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, "");
  const folded = fold(input);
  return (Object.entries(members) as [string, string][]).find(
    ([key, label]) => fold(key) === folded || fold(label) === folded,
  );
}

export function getWorkplaceTypeLabel(
  code?: string | null,
  fallback: string = "Not specified",
): string {
  if (!code) return fallback;
  return (WORKPLACE_TYPES as Record<string, string>)[code] ?? fallback;
}

export function getJobTypeLabel(
  code?: string | null,
  fallback: string = "Not specified",
): string {
  if (!code) return fallback;
  return (JOB_TYPES as Record<string, string>)[code] ?? fallback;
}

export type DescriptionCompleteness = "title-only" | "partial" | "full";
