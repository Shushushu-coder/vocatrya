import { randomUUID } from "node:crypto";
import type { Prisma, PrismaClient } from "@prisma/client";
import prisma from "@/lib/db";
import { compareDateOnly, parseDateOnly, todayDateOnly } from "@/lib/datetime";
import { getUserTimeZone } from "@/lib/userSettings/timeZone.server";
import { canonicalizeEntityValue } from "@/lib/jobs/canonicalize";
import { assertLegacyCareerWriteAllowed } from "@/lib/career/writeGuard";
import { isFullAbCapabilityEnabled } from "@/lib/career/capabilities";
import { isAbJobReadMode } from "@/lib/career/jobsReadCapabilities";
import { CareerRuntimeError } from "@/lib/career/errors";
import { CAREER_NOTES_UNAVAILABLE_MESSAGE, careerMutationDeniedMessage } from "@/lib/career/userMessages";
import { CAREER_DATA_ORIGIN, resolveCareerRuntimeMode, type CareerRuntimeResolution } from "@/lib/career/runtimeMode";
import { assertCareerDataReadable, assertCareerDataWritable } from "@/lib/career/access";
import { resolveApplicationMaterialTitle, sanitizeApplicationMaterialDetail } from "@/lib/career/careerMaterialInput";
import { REMINDER_SOURCE_TYPE, REMINDER_STATUS } from "@/lib/reminders/shared";

export type AgentBusinessDb = PrismaClient | Prisma.TransactionClient;
type Input = Record<string, unknown>;

const cap = (v: unknown, fallback: number, max: number) => Math.min(max, Math.max(1, typeof v === "number" && Number.isFinite(v) ? Math.trunc(v) : fallback));
const off = (v: unknown) => typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.trunc(v)) : 0;
const text = (v: unknown) => typeof v === "string" && v.trim() ? v.trim() : undefined;
const nullableText = (v: unknown) => text(v) ?? null;
const iso = (v: Date | null | undefined) => v ? v.toISOString() : null;
const fail = (message: string, extra: Input = {}) => ({ status: "failed" as const, saved: false as const, message, ...extra });
const validation = (message: string) => fail(message, { validationError: message });

export async function listTasksForAgent(userId: string, raw: Input = {}, db: AgentBusinessDb = prisma) {
  const limit = cap(raw.limit, 20, 50);
  const offset = off(raw.offset);
  const where: Input = { userId };
  const statuses = Array.isArray(raw.statuses) ? raw.statuses.filter((v): v is string => typeof v === "string") : [];
  if (statuses.length) where.status = { in: statuses };
  const query = text(raw.query);
  if (query) where.OR = [
    { title: { contains: query } },
    { description: { contains: query } },
    { activityType: { label: { contains: query } } },
  ];
  const [rows, total] = await Promise.all([
    db.task.findMany({ where, include: { activityType: true }, orderBy: [{ priority: "desc" }, { createdAt: "desc" }, { id: "asc" }], skip: offset, take: limit }),
    db.task.count({ where }),
  ]);
  return {
    status: "ok" as const,
    tasks: rows.map((row: any) => ({
      id: row.id,
      title: row.title,
      description: row.description,
      status: row.status,
      priority: row.priority,
      percentComplete: row.percentComplete,
      dueOn: row.dueOn,
      dueDate: iso(row.dueDate),
      duePrecision: row.duePrecision,
      activityType: row.activityType ? { id: row.activityType.id, label: row.activityType.label } : null,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    })),
    total,
    offset,
    hasMore: offset + rows.length < total,
  };
}

export async function executeTaskWrite(input: { userId: string; rawInput: Input; db?: AgentBusinessDb }) {
  const db = input.db ?? prisma;
  const raw = input.rawInput;
  const action = text(raw.action);
  const timeZone = await getUserTimeZone(input.userId, db as PrismaClient).catch(() => "UTC");
  const dueWrite = async () => {
    if (raw.dueOn === undefined) return {};
    if (raw.dueOn === null) return { dueOn: null, duePrecision: null, dueDate: null };
    if (typeof raw.dueOn !== "string") throw new Error("dueOn must be YYYY-MM-DD or null.");
    const date = parseDateOnly(raw.dueOn);
    if (!date) throw new Error("dueOn must be a real YYYY-MM-DD calendar date.");
    if (compareDateOnly(date, todayDateOnly(timeZone)) < 0) throw new Error("Due date cannot be in the past.");
    return { dueOn: date, duePrecision: "dateOnly", dueDate: null };
  };
  try {
    if (action === "create") {
      const title = text(raw.title);
      if (!title) return validation("title is required for action='create'.");
      const row = await db.task.create({
        data: {
          userId: input.userId,
          title,
          description: nullableText(raw.description),
          status: text(raw.status) ?? "in-progress",
          priority: typeof raw.priority === "number" ? Math.max(1, Math.min(9, Math.trunc(raw.priority))) : 5,
          percentComplete: typeof raw.percentComplete === "number" ? Math.max(0, Math.min(100, Math.trunc(raw.percentComplete))) : 0,
          ...(await dueWrite()),
        },
      });
      return { status: "ok", action, saved: true, taskId: row.id, title: row.title, taskStatus: row.status };
    }
    const taskId = text(raw.taskId);
    if (!taskId) return validation(`taskId is required for action='${action}'. Use an id returned by list_tasks.`);
    const existing = await db.task.findFirst({ where: { id: taskId, userId: input.userId } });
    if (!existing) return fail("Task not found. Call list_tasks again and use an id from its current results.", { taskId });
    if (action === "complete" || action === "cancel") {
      const status = action === "complete" ? "complete" : "cancelled";
      const row = await db.task.update({ where: { id: existing.id }, data: { status, ...(action === "complete" ? { percentComplete: 100 } : {}) } });
      return { status: "ok", action, saved: true, taskId: row.id, title: row.title, taskStatus: row.status, noChanges: existing.status === status };
    }
    if (action === "update") {
      const data: Input = {};
      if (raw.title !== undefined) {
        const title = text(raw.title);
        if (!title) return validation("title must be non-empty when provided.");
        data.title = title;
      }
      if (raw.description !== undefined) data.description = nullableText(raw.description);
      if (raw.status !== undefined) {
        const status = text(raw.status);
        if (!status) return validation("status must be non-empty when provided.");
        data.status = status;
      }
      if (raw.priority !== undefined) data.priority = Math.max(1, Math.min(9, Math.trunc(Number(raw.priority))));
      if (raw.percentComplete !== undefined) data.percentComplete = Math.max(0, Math.min(100, Math.trunc(Number(raw.percentComplete))));
      Object.assign(data, await dueWrite());
      if (!Object.keys(data).length) return validation("Pass at least one editable field for action='update'.");
      const row = await db.task.update({ where: { id: existing.id }, data });
      return { status: "ok", action, saved: true, taskId: row.id, title: row.title, taskStatus: row.status };
    }
    return validation("action must be one of create, update, complete, cancel.");
  } catch (error) {
    return fail(error instanceof Error ? error.message : "Saving the task failed.");
  }
}

async function resolveJobRef(db: AgentBusinessDb, userId: string, jobId: string) {
  const [opportunity, legacy] = await Promise.all([
    db.jobOpportunity.findFirst({ where: { id: jobId, userId }, select: { id: true, title: true, archivedAt: true, company: { select: { label: true } } } }),
    db.job.findFirst({ where: { id: jobId, userId }, select: { id: true, Status: { select: { value: true } }, JobTitle: { select: { label: true } }, Company: { select: { label: true } } } }),
  ]);
  if (opportunity) return { kind: "canonical" as const, id: opportunity.id, title: opportunity.title, company: opportunity.company.label, archived: opportunity.archivedAt !== null };
  if (legacy) return { kind: "legacy" as const, id: legacy.id, title: legacy.JobTitle.label, company: legacy.Company.label, archived: legacy.Status.value === "archived" };
  return null;
}

async function agentNoteSurface(db: AgentBusinessDb) {
  const runtime = await resolveCareerRuntimeMode(db);
  return { runtime, canonical: isAbJobReadMode(runtime.mode, runtime.rolloutScope) };
}
function assertAgentAbNoteWrites(runtime: CareerRuntimeResolution): void {
  if (isFullAbCapabilityEnabled(runtime.mode, runtime.rolloutScope)) return;
  throw new CareerRuntimeError("JOB_MUTATIONS_DISABLED", careerMutationDeniedMessage(runtime.mode));
}
function assertAgentFreshNotesDoNotUseLegacy(runtime: CareerRuntimeResolution): void {
  if (runtime.origin !== CAREER_DATA_ORIGIN.fresh) return;
  throw new CareerRuntimeError("JOBS_READ_UNAVAILABLE", CAREER_NOTES_UNAVAILABLE_MESSAGE);
}

export async function listJobNotesForAgent(userId: string, raw: Input = {}, pageJobId?: string | null, db: AgentBusinessDb = prisma) {
  const limit = cap(raw.limit, 20, 50);
  const jobId = text(raw.jobId) ?? text(pageJobId);
  const surface = await agentNoteSurface(db);
  const canonicalRows = (rows: any[]) => rows.map(row => ({
    id: row.id,
    jobId: row.jobOpportunityId,
    jobTitle: row.jobOpportunity.title,
    company: row.jobOpportunity.company.label,
    content: row.content,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }));
  const legacyRows = (rows: any[]) => rows.map(row => ({
    id: row.id,
    jobId: row.jobId,
    jobTitle: row.job.JobTitle.label,
    company: row.job.Company.label,
    content: row.content,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }));

  if (surface.canonical) {
    const include = { jobOpportunity: { select: { title: true, archivedAt: true, company: { select: { label: true } } } } };
    if (jobId) {
      const job = await db.jobOpportunity.findFirst({ where: { id: jobId, userId }, select: { id: true, title: true, archivedAt: true, company: { select: { label: true } } } });
      if (!job || job.archivedAt) return { status: "not_found" as const, jobId };
      const rows = await db.jobOpportunityNote.findMany({ where: { userId, jobOpportunityId: job.id }, orderBy: { createdAt: "desc" }, take: limit, include });
      return { status: "ok" as const, job: { id: job.id, title: job.title, company: job.company.label, kind: "canonical" as const }, notes: canonicalRows(rows) };
    }
    const rows = await db.jobOpportunityNote.findMany({ where: { userId, jobOpportunity: { archivedAt: null } }, orderBy: { createdAt: "desc" }, take: limit, include });
    return { status: "ok" as const, notes: canonicalRows(rows) };
  }

  try {
    assertAgentFreshNotesDoNotUseLegacy(surface.runtime);
  } catch (error) {
    return { status: "unavailable" as const, message: error instanceof Error ? error.message : CAREER_NOTES_UNAVAILABLE_MESSAGE };
  }
  const include = { job: { select: { Status: { select: { value: true } }, JobTitle: { select: { label: true } }, Company: { select: { label: true } } } } };
  if (jobId) {
    const job = await db.job.findFirst({ where: { id: jobId, userId }, select: { id: true, Status: { select: { value: true } }, JobTitle: { select: { label: true } }, Company: { select: { label: true } } } });
    if (!job || job.Status.value === "archived") return { status: "not_found" as const, jobId };
    const rows = await db.note.findMany({ where: { userId, jobId: job.id }, orderBy: { createdAt: "desc" }, take: limit, include });
    return { status: "ok" as const, job: { id: job.id, title: job.JobTitle.label, company: job.Company.label, kind: "legacy" as const }, notes: legacyRows(rows) };
  }
  const rows = await db.note.findMany({ where: { userId, job: { Status: { value: { not: "archived" } } } }, orderBy: { createdAt: "desc" }, take: limit, include });
  return { status: "ok" as const, notes: legacyRows(rows) };
}

export async function executeJobNoteWrite(input: { userId: string; rawInput: Input; pageJobId?: string | null; db?: AgentBusinessDb }) {
  const db = input.db ?? prisma;
  const raw = input.rawInput;
  const action = text(raw.action) ?? "add";
  const content = text(raw.content);
  try {
    if (!content) return validation("content is required and must be non-empty.");
    const surface = await agentNoteSurface(db);
    if (action === "add") {
      const jobId = text(raw.jobId) ?? text(input.pageJobId);
      if (!jobId) return validation("jobId is required when no job is open on the current page.");
      if (surface.canonical) {
        assertAgentAbNoteWrites(surface.runtime);
        const job = await db.jobOpportunity.findFirst({ where: { id: jobId, userId: input.userId }, select: { id: true, title: true, archivedAt: true, company: { select: { label: true } } } });
        if (!job) return fail("Job not found. Use a canonical jobId returned by list_jobs.");
        if (job.archivedAt) return fail("This job is archived. Restore it before adding notes.", { archived: true, jobId: job.id });
        const row = await db.jobOpportunityNote.create({ data: { userId: input.userId, jobOpportunityId: job.id, content } });
        return { status: "ok", action, saved: true, noteId: row.id, jobId: job.id, jobTitle: job.title, company: job.company.label };
      }
      assertAgentFreshNotesDoNotUseLegacy(surface.runtime);
      const job = await db.job.findFirst({ where: { id: jobId, userId: input.userId }, select: { id: true, Status: { select: { value: true } }, JobTitle: { select: { label: true } }, Company: { select: { label: true } } } });
      if (!job) return fail("Job not found. Use a legacy jobId returned by list_jobs.");
      if (job.Status.value === "archived") return fail("This job is archived. Restore it before adding notes.", { archived: true, jobId: job.id });
      await assertLegacyCareerWriteAllowed(db);
      const row = await db.note.create({ data: { userId: input.userId, jobId: job.id, content } });
      return { status: "ok", action, saved: true, noteId: row.id, jobId: job.id, jobTitle: job.JobTitle.label, company: job.Company.label };
    }
    if (action === "update") {
      const noteId = text(raw.noteId);
      if (!noteId) return validation("noteId is required for action='update'.");
      if (surface.canonical) {
        assertAgentAbNoteWrites(surface.runtime);
        const existing = await db.jobOpportunityNote.findFirst({ where: { id: noteId, userId: input.userId }, include: { jobOpportunity: { select: { archivedAt: true } } } });
        if (!existing) return fail("Note not found. Call list_job_notes again and use an id from its current results.", { noteId });
        if (existing.jobOpportunity.archivedAt) return fail("This job is archived. Restore it before editing notes.", { archived: true, noteId });
        const row = await db.jobOpportunityNote.update({ where: { id: existing.id }, data: { content } });
        return { status: "ok", action, saved: true, noteId: row.id, jobId: row.jobOpportunityId };
      }
      assertAgentFreshNotesDoNotUseLegacy(surface.runtime);
      await assertLegacyCareerWriteAllowed(db);
      const legacy = await db.note.findFirst({ where: { id: noteId, userId: input.userId }, include: { job: { select: { Status: { select: { value: true } } } } } });
      if (!legacy) return fail("Note not found. Call list_job_notes again and use an id from its current results.", { noteId });
      if (legacy.job.Status.value === "archived") return fail("This job is archived. Restore it before editing notes.", { archived: true, noteId });
      const row = await db.note.update({ where: { id: legacy.id }, data: { content } });
      return { status: "ok", action, saved: true, noteId: row.id, jobId: row.jobId };
    }
    return validation("action must be add or update.");
  } catch (error) {
    return fail(error instanceof Error ? error.message : "Saving the note failed.");
  }
}

export async function listRemindersForAgent(userId: string, raw: Input = {}, db: AgentBusinessDb = prisma) {
  const limit = cap(raw.limit, 20, 50);
  const offset = off(raw.offset);
  const where: Input = { userId };
  const status = text(raw.status);
  if (status) where.status = status.toUpperCase();
  const [rows, total] = await Promise.all([
    db.reminder.findMany({ where, orderBy: [{ fireAt: "asc" }, { createdAt: "desc" }], skip: offset, take: limit }),
    db.reminder.count({ where }),
  ]);
  return {
    status: "ok" as const,
    reminders: rows.map((row: any) => ({ id: row.id, sourceType: row.sourceType, targetId: row.targetId, title: row.title, body: row.body, deepLink: row.deepLink, status: row.status, anchorAt: row.anchorAt.toISOString(), fireAt: row.fireAt.toISOString(), firedAt: iso(row.firedAt), createdAt: row.createdAt.toISOString() })),
    total,
    offset,
    hasMore: offset + rows.length < total,
  };
}

export async function executeReminderWrite(input: { userId: string; rawInput: Input; pageJobId?: string | null; db?: AgentBusinessDb }) {
  const db = input.db ?? prisma;
  const raw = input.rawInput;
  const action = text(raw.action) ?? "create";
  try {
    if (action === "create") {
      const title = text(raw.title);
      const remindAtRaw = text(raw.remindAt);
      if (!title) return validation("title is required for action='create'.");
      if (!remindAtRaw) return validation("remindAt is required for action='create' as an ISO-8601 datetime with offset.");
      const at = new Date(remindAtRaw);
      if (Number.isNaN(at.getTime())) return validation("remindAt must be a valid ISO-8601 datetime.");
      const jobId = text(raw.jobId) ?? text(input.pageJobId);
      const row = await db.reminder.create({
        data: {
          userId: input.userId,
          sourceType: REMINDER_SOURCE_TYPE.USER_DEFINED,
          targetId: randomUUID(),
          anchorAt: at,
          fireAt: at,
          title,
          body: nullableText(raw.body) ?? "",
          deepLink: jobId ? `/dashboard/myjobs/${jobId}` : "/dashboard/tasks",
        },
      });
      return { status: "ok", action, saved: true, reminderId: row.id, title: row.title, fireAt: row.fireAt.toISOString() };
    }
    if (action === "cancel") {
      const reminderId = text(raw.reminderId);
      if (!reminderId) return validation("reminderId is required for action='cancel'.");
      const updated = await db.reminder.updateMany({ where: { id: reminderId, userId: input.userId, status: REMINDER_STATUS.PENDING }, data: { status: REMINDER_STATUS.CANCELLED } });
      if (updated.count === 0) return fail("Pending reminder not found. Call list_reminders again and use a current id.", { reminderId });
      return { status: "ok", action, saved: true, reminderId };
    }
    return validation("action must be create or cancel.");
  } catch (error) {
    return fail(error instanceof Error ? error.message : "Saving the reminder failed.");
  }
}

export async function listContactsForAgent(userId: string, raw: Input = {}, db: AgentBusinessDb = prisma) {
  const limit = cap(raw.limit, 20, 50);
  const offset = off(raw.offset);
  const where: Input = { createdBy: userId };
  const query = text(raw.query);
  if (query) where.OR = [{ name: { contains: query } }, { email: { contains: query } }, { title: { contains: query } }, { notes: { contains: query } }];
  const [rows, total] = await Promise.all([
    db.contact.findMany({ where, orderBy: { name: "asc" }, skip: offset, take: limit, include: { Company: { select: { id: true, label: true } } } }),
    db.contact.count({ where }),
  ]);
  return {
    status: "ok" as const,
    contacts: rows.map((row: any) => ({ id: row.id, name: row.name, title: row.title, email: row.email, phone: row.phone, linkedinUrl: row.linkedinUrl, company: row.Company ? { id: row.Company.id, label: row.Company.label } : null, relationship: row.relationship, notes: row.notes, lastContactedAt: iso(row.lastContactedAt) })),
    total,
    offset,
    hasMore: offset + rows.length < total,
  };
}

async function resolveCompanyByName(db: AgentBusinessDb, userId: string, label: string | undefined) {
  if (!label) return null;
  const value = canonicalizeEntityValue(label);
  const existing = await db.company.findUnique({ where: { value_createdBy: { value, createdBy: userId } } });
  if (existing) return existing;
  return db.company.create({ data: { label, value, createdBy: userId } });
}

export async function executeSaveContact(input: { userId: string; rawInput: Input; db?: AgentBusinessDb }) {
  const db = input.db ?? prisma;
  const raw = input.rawInput;
  try {
    const contactId = text(raw.contactId);
    const name = text(raw.name);
    if (!contactId && !name) return validation("name is required when creating a contact.");
    const company = await resolveCompanyByName(db, input.userId, text(raw.companyName));
    const fields = {
      name,
      title: nullableText(raw.title),
      email: nullableText(raw.email),
      phone: nullableText(raw.phone),
      linkedinUrl: nullableText(raw.linkedinUrl),
      relationship: nullableText(raw.relationship),
      notes: nullableText(raw.notes),
    };
    if (contactId) {
      const existing = await db.contact.findFirst({ where: { id: contactId, createdBy: input.userId } });
      if (!existing) return fail("Contact not found. Call list_contacts again and use an id from its current results.", { contactId });
      const data: Input = {};
      for (const key of Object.keys(fields) as (keyof typeof fields)[]) {
        if (raw[key] !== undefined && fields[key] !== undefined) (data as Input)[key] = fields[key];
      }
      if (raw.companyName !== undefined) data.companyId = company?.id ?? null;
      if (!Object.keys(data).length) return validation("Pass at least one contact field to update.");
      const row = await db.contact.update({ where: { id: existing.id }, data });
      return { status: "ok", action: "update", saved: true, contactId: row.id, name: row.name };
    }
    const row = await db.contact.create({ data: { ...fields, name: name!, companyId: company?.id ?? null, createdBy: input.userId } });
    return { status: "ok", action: "create", saved: true, contactId: row.id, name: row.name };
  } catch (error) {
    return fail(error instanceof Error ? error.message : "Saving the contact failed.");
  }
}

// ─── Application profile ──────────────────────────────────────────────────
export async function getApplicationProfileForAgent(userId: string, raw: Input = {}, db: AgentBusinessDb = prisma) {
  const { CandidateProfileService } = await import("@/lib/career/candidateProfileService");
  const { JobSearchPreferenceService } = await import("@/lib/career/jobSearchPreferenceService");
  const { CareerMaterialService } = await import("@/lib/career/careerMaterialService");
  const client = db as PrismaClient;
  try {
    await assertCareerDataReadable(db);
  } catch (error) {
    return { status: "unavailable" as const, message: error instanceof Error ? error.message : "Career data is unavailable in this runtime mode." };
  }
  const profileService = new CandidateProfileService(client, userId);
  const [profile, preference, sensitive, materials] = await Promise.all([
    profileService.getCandidateProfile(userId),
    new JobSearchPreferenceService(client, userId).getJobSearchPreference(userId),
    profileService.getCandidateSensitiveInfo(userId),
    raw.includeMaterials === false ? Promise.resolve([]) : new CareerMaterialService(client, userId).list(),
  ]);
  return {
    status: "ok" as const,
    profile,
    preference: preference ? {
      targetRoles: preference.targetRoles,
      preferredCities: preference.preferredCities,
      preferredIndustries: preference.preferredIndustries,
      recruitmentTypes: preference.recruitmentTypes,
      availability: preference.availability,
      hardConstraints: preference.hardConstraints,
      softPreferences: preference.softPreferences,
    } : null,
    materials: materials.slice(0, 40).map((item: any) => ({
      id: item.id,
      type: item.type,
      title: item.title,
      startDate: iso(item.startDate),
      endDate: iso(item.endDate),
      isCurrent: item.isCurrent,
      notes: item.notes,
      verificationStatus: item.verificationStatus,
    })),
    materialCount: materials.length,
    sensitiveData: sensitive ? { present: true, note: "Sensitive identity, referee, attachment, and emergency-contact values are not exposed through this tool." } : { present: false },
  };
}

export async function executeUpdateApplicationProfile(input: { userId: string; rawInput: Input; db?: AgentBusinessDb }) {
  const { CandidateProfileService } = await import("@/lib/career/candidateProfileService");
  const { JobSearchPreferenceService } = await import("@/lib/career/jobSearchPreferenceService");
  const { CareerMaterialService } = await import("@/lib/career/careerMaterialService");
  const db = input.db ?? prisma;
  const client = db as PrismaClient;
  const raw = input.rawInput;
  const section = text(raw.section);
  try {
    await assertCareerDataWritable(db);
    if (section === "candidate_profile" || section === "job_search_preference") {
      const fields = section === "candidate_profile"
        ? ["fullName","email","phone","address","gender","birthDate","ethnicity","politicalStatus","nativePlace","householdRegistration","graduationCohort","countryOrRegion","wechatId","qqNumber","currentCity","homeCity","homeAddress","phoneCountryCode","linksData"]
        : ["targetRoles","preferredCities","preferredIndustries","recruitmentTypes","availability","hardConstraints","softPreferences"];
      const patch: Input = {};
      for (const key of fields) if (key in raw) patch[key] = raw[key] === null ? null : text(raw[key]) ?? null;
      if (!Object.keys(patch).length) return validation("Pass at least one editable profile field.");
      if (section === "candidate_profile") await new CandidateProfileService(client, input.userId).upsertCandidateProfile(input.userId, patch);
      else await new JobSearchPreferenceService(client, input.userId).upsertJobSearchPreference(input.userId, patch);
      return { status: "ok", action: "update", section, saved: true, updatedFields: Object.keys(patch) };
    }
    if (section === "material") {
      const service = new CareerMaterialService(client, input.userId);
      let detailInput: Record<string, unknown> | undefined;
      if (raw.detailJson !== undefined) {
        try {
          const parsed = JSON.parse(String(raw.detailJson)) as unknown;
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("bad detail");
          detailInput = parsed as Record<string, unknown>;
        } catch {
          return validation("detailJson must be a valid JSON object.");
        }
      }
      const materialId = text(raw.materialId);
      const parseDate = (v: unknown) => typeof v === "string" && v.trim() ? new Date(v) : v === null ? null : undefined;
      if (materialId) {
        const existing = await service.get(materialId) as Record<string, unknown> & { id: string; type: string; title: string; languageDetail?: Record<string, unknown> | null };
        const detail = detailInput === undefined ? undefined : sanitizeApplicationMaterialDetail(existing.type, detailInput);
        const title = existing.type === "LANGUAGE" && raw.title === undefined
          ? resolveApplicationMaterialTitle("LANGUAGE", existing.title, { ...(existing.languageDetail ?? {}), ...(detail ?? {}) })
          : raw.title === undefined
            ? undefined
            : text(raw.title) ?? "";
        const saved = await service.updateWithin(client as Prisma.TransactionClient, {
          id: materialId,
          ...(title !== undefined ? { title } : {}),
          ...(raw.startDate !== undefined ? { startDate: parseDate(raw.startDate) } : {}),
          ...(raw.endDate !== undefined ? { endDate: parseDate(raw.endDate) } : {}),
          ...(raw.isCurrent !== undefined ? { isCurrent: raw.isCurrent === true } : {}),
          ...(raw.notes !== undefined ? { notes: nullableText(raw.notes) } : {}),
          ...(detail ? { detail } : {}),
        });
        return { status: "ok", action: "update", section, saved: true, materialId: saved.id, title: saved.title };
      }
      const type = text(raw.type);
      if (!type) return validation("type is required when creating a material.");
      const detail = sanitizeApplicationMaterialDetail(type, detailInput);
      const title = resolveApplicationMaterialTitle(type, text(raw.title), detail);
      const saved = await service.create({
        type,
        title,
        startDate: parseDate(raw.startDate) ?? null,
        endDate: parseDate(raw.endDate) ?? null,
        isCurrent: raw.isCurrent === true,
        notes: nullableText(raw.notes),
        detail,
      });
      return { status: "ok", action: "create", section, saved: true, materialId: saved.id, title: saved.title };
    }
    return validation("section must be candidate_profile, job_search_preference, or material.");
  } catch (error) {
    return fail(error instanceof Error ? error.message : "Saving the application profile failed.");
  }
}

// ─── Resume variants: agent-managed shells; content editing remains workspace-owned ─
export async function listResumeVariantsForAgent(userId: string, raw: Input = {}, db: AgentBusinessDb = prisma) {
  const rows = await db.resumeVariant.findMany({
    where: { userId, ...(raw.includeArchived === true ? {} : { archivedAt: null }) },
    orderBy: [{ updatedAt: "desc" }],
    take: cap(raw.limit, 20, 50),
    include: {
      targetJobOpportunity: { select: { id: true, title: true, company: { select: { label: true } } } },
      currentVersion: { select: { id: true, versionNumber: true, status: true, createdAt: true } },
    },
  });
  let variant: unknown;
  const requestedVariantId = text(raw.variantId);
  if (requestedVariantId) {
    const row = await db.resumeVariant.findFirst({
      where: { id: requestedVariantId, userId, ...(raw.includeArchived === true ? {} : { archivedAt: null }) },
      include: {
        targetJobOpportunity: { select: { id: true, title: true, company: { select: { label: true } } } },
        currentVersion: { select: { id: true, versionNumber: true, status: true, createdAt: true, headerSnapshot: true } },
      },
    });
    if (!row) return { status: "not_found" as const, variantId: requestedVariantId };
    let sections: unknown[] = [];
    if (raw.includeContent === true && row.currentVersion) {
      const sectionRows = await db.resumeVariantSection.findMany({
        where: { resumeVariantVersionId: row.currentVersion.id },
        orderBy: { sortOrder: "asc" },
        include: {
          items: {
            orderBy: { sortOrder: "asc" },
            include: { expressions: { orderBy: { sortOrder: "asc" } } },
          },
        },
      });
      sections = sectionRows.map((section: any) => ({
        id: section.id,
        title: section.title,
        systemKind: section.systemKind,
        hidden: section.hiddenAt !== null,
        items: section.items.map((item: any) => ({
          id: item.id,
          itemKind: item.itemKind,
          careerMaterialItemId: item.careerMaterialItemId,
          materialTitleSnapshot: item.materialTitleSnapshot,
          hidden: item.hiddenAt !== null,
          expressions: item.expressions.map((expression: any) => ({
            id: expression.id,
            kind: expression.kind,
            content: expression.content,
            hidden: expression.hiddenAt !== null,
          })),
        })),
      }));
    }
    let header: unknown = null;
    try { header = row.currentVersion?.headerSnapshot ? JSON.parse(row.currentVersion.headerSnapshot) : null; } catch { header = null; }
    variant = {
      id: row.id,
      name: row.name,
      archived: row.archivedAt !== null,
      targetJob: row.targetJobOpportunity ? { id: row.targetJobOpportunity.id, title: row.targetJobOpportunity.title, company: row.targetJobOpportunity.company.label } : null,
      currentVersion: row.currentVersion ? { id: row.currentVersion.id, versionNumber: row.currentVersion.versionNumber, status: row.currentVersion.status, createdAt: row.currentVersion.createdAt.toISOString(), header } : null,
      ...(raw.includeContent === true ? { sections } : {}),
    };
  }
  return {
    status: "ok" as const,
    variants: rows.map((row: any) => ({
      id: row.id,
      name: row.name,
      archived: row.archivedAt !== null,
      targetJob: row.targetJobOpportunity ? { id: row.targetJobOpportunity.id, title: row.targetJobOpportunity.title, company: row.targetJobOpportunity.company.label } : null,
      currentVersion: row.currentVersion ? { ...row.currentVersion, createdAt: row.currentVersion.createdAt.toISOString() } : null,
      updatedAt: row.updatedAt.toISOString(),
    })),
    ...(variant ? { variant } : {}),
  };
}

async function requireEditableResumeVersion(db: AgentBusinessDb, userId: string, versionId: string) {
  const version = await db.resumeVariantVersion.findFirst({
    where: { id: versionId, resumeVariant: { userId, archivedAt: null } },
    include: { resumeVariant: { select: { id: true, name: true } } },
  });
  if (!version) throw new Error("Resume draft version not found. Read the variant again and use a current versionId.");
  if (version.status !== "DRAFT") throw new Error("Only DRAFT resume versions can be edited; frozen, submitted, and archived versions are immutable.");
  return version;
}
function assertDraft(version: { status: string }) {
  if (version.status !== "DRAFT") throw new Error("Only DRAFT resume versions can be edited; frozen, submitted, and archived versions are immutable.");
}

export async function executeResumeVariantWrite(input: { userId: string; rawInput: Input; db?: AgentBusinessDb }) {
  const db = input.db ?? prisma;
  const raw = input.rawInput;
  const action = text(raw.action);
  try {
    const { assertResumeV1Writable } = await import("@/lib/career/capabilities");
    await assertResumeV1Writable(db);
    if (action === "create") {
      const name = text(raw.name);
      if (!name) return validation("name is required for action='create'.");
      const targetJobId = text(raw.targetJobId);
      if (targetJobId) {
        const job = await db.jobOpportunity.findFirst({ where: { id: targetJobId, userId: input.userId, archivedAt: null }, select: { id: true } });
        if (!job) return fail("Target job opportunity not found. Use an id returned by list_jobs.", { targetJobId });
      }
      const variant = await db.resumeVariant.create({ data: { userId: input.userId, name, targetJobOpportunityId: targetJobId ?? null } });
      const version = await db.resumeVariantVersion.create({ data: { resumeVariantId: variant.id, versionNumber: 1, status: "DRAFT", createdVia: "AGENT" } });
      await db.resumeVariant.update({ where: { id: variant.id }, data: { currentVersionId: version.id } });
      return { status: "ok", action, saved: true, variantId: variant.id, name, draftCreated: true, versionId: version.id };
    }
    if (action === "update_header") {
      const versionId = text(raw.versionId);
      if (!versionId) return validation("versionId is required for action='update_header'.");
      const version = await requireEditableResumeVersion(db, input.userId, versionId);
      let existingHeader: Record<string, unknown> = {};
      try { existingHeader = version.headerSnapshot ? JSON.parse(version.headerSnapshot) as Record<string, unknown> : {}; } catch { existingHeader = {}; }
      const links = raw.linksJson === undefined ? existingHeader.links ?? [] : (() => {
        try { return JSON.parse(String(raw.linksJson)) as unknown; } catch { return undefined; }
      })();
      if (links === undefined) return validation("linksJson must be a valid JSON array/object string.");
      const { sanitizeResumeHeaderSnapshot } = await import("@/lib/career/resumeHeaderSnapshot");
      const merged = { ...existingHeader };
      for (const key of ["fullName", "headline", "email", "phone", "address"] as const) {
        if (raw[key] !== undefined) merged[key] = nullableText(raw[key]);
      }
      merged.links = links;
      const headerSnapshot = sanitizeResumeHeaderSnapshot(JSON.stringify(merged));
      await db.resumeVariantVersion.update({ where: { id: versionId }, data: { headerSnapshot } });
      return { status: "ok", action, saved: true, versionId };
    }
    if (action === "create_section") {
      const versionId = text(raw.versionId);
      const title = text(raw.title);
      if (!versionId || !title) return validation("versionId and title are required for action='create_section'.");
      await requireEditableResumeVersion(db, input.userId, versionId);
      const max = await db.resumeVariantSection.aggregate({ where: { resumeVariantVersionId: versionId }, _max: { sortOrder: true } });
      const row = await db.resumeVariantSection.create({ data: { resumeVariantVersionId: versionId, originRefId: randomUUID(), title, systemKind: text(raw.systemKind) ?? null, sortOrder: (max._max.sortOrder ?? -1) + 1 } });
      return { status: "ok", action, saved: true, versionId, sectionId: row.id, title: row.title };
    }
    if (action === "update_section") {
      const sectionId = text(raw.sectionId);
      if (!sectionId) return validation("sectionId is required for action='update_section'.");
      const section = await db.resumeVariantSection.findFirst({ where: { id: sectionId, version: { resumeVariant: { userId: input.userId, archivedAt: null } } }, include: { version: true } });
      if (!section) return fail("Resume section not found. Read the variant again and use a current sectionId.", { sectionId });
      assertDraft(section.version);
      const data: Input = {};
      if (raw.title !== undefined) {
        const title = text(raw.title);
        if (!title) return validation("title must be non-empty when provided.");
        data.title = title;
      }
      if (raw.systemKind !== undefined) data.systemKind = text(raw.systemKind) ?? null;
      if (!Object.keys(data).length) return validation("Pass title or systemKind for action='update_section'.");
      const row = await db.resumeVariantSection.update({ where: { id: section.id }, data });
      return { status: "ok", action, saved: true, sectionId: row.id, versionId: section.resumeVariantVersionId, title: row.title };
    }
    if (action === "create_item") {
      const sectionId = text(raw.sectionId);
      if (!sectionId) return validation("sectionId is required for action='create_item'.");
      const section = await db.resumeVariantSection.findFirst({ where: { id: sectionId, version: { resumeVariant: { userId: input.userId, archivedAt: null } } }, include: { version: true } });
      if (!section) return fail("Resume section not found. Read the variant again and use a current sectionId.", { sectionId });
      assertDraft(section.version);
      const materialId = text(raw.careerMaterialItemId);
      let snapshot: string | null = null;
      if (materialId) {
        const material = await db.careerMaterialItem.findFirst({ where: { id: materialId, userId: input.userId, archivedAt: null }, select: { id: true, title: true, type: true } });
        if (!material) return fail("Career material not found. Use a current material id returned by get_application_profile.", { careerMaterialItemId: materialId });
        snapshot = material.title;
        const duplicate = await db.resumeVariantSectionItem.findFirst({ where: { resumeVariantSectionId: section.id, careerMaterialItemId: materialId }, select: { id: true } });
        if (duplicate) return fail("This career material is already in the section.", { sectionId, careerMaterialItemId: materialId });
      }
      const max = await db.resumeVariantSectionItem.aggregate({ where: { resumeVariantSectionId: section.id }, _max: { sortOrder: true } });
      const row = await db.resumeVariantSectionItem.create({ data: { resumeVariantSectionId: section.id, originRefId: randomUUID(), careerMaterialItemId: materialId ?? null, materialTitleSnapshot: snapshot, itemKind: text(raw.itemKind) ?? (materialId ? "CUSTOM" : "MANUAL"), sortOrder: (max._max.sortOrder ?? -1) + 1 } });
      return { status: "ok", action, saved: true, sectionId, itemId: row.id };
    }
    if (action === "update_item") {
      const itemId = text(raw.itemId);
      const itemKind = text(raw.itemKind);
      if (!itemId || !itemKind) return validation("itemId and itemKind are required for action='update_item'.");
      const item = await db.resumeVariantSectionItem.findFirst({ where: { id: itemId, section: { version: { resumeVariant: { userId: input.userId, archivedAt: null } } } }, include: { section: { include: { version: true } } } });
      if (!item) return fail("Resume item not found. Read the variant again and use a current itemId.", { itemId });
      assertDraft(item.section.version);
      await db.resumeVariantSectionItem.update({ where: { id: item.id }, data: { itemKind } });
      return { status: "ok", action, saved: true, itemId, sectionId: item.resumeVariantSectionId };
    }
    if (action === "create_expression" || action === "update_expression") {
      const content = text(raw.content);
      if (!content) return validation("content is required and must be non-empty.");
      if (action === "create_expression") {
        const itemId = text(raw.itemId);
        if (!itemId) return validation("itemId is required for action='create_expression'.");
        const item = await db.resumeVariantSectionItem.findFirst({ where: { id: itemId, section: { version: { resumeVariant: { userId: input.userId, archivedAt: null } } } }, include: { section: { include: { version: true } } } });
        if (!item) return fail("Resume item not found. Read the variant again and use a current itemId.", { itemId });
        assertDraft(item.section.version);
        const max = await db.resumeExpression.aggregate({ where: { resumeVariantSectionItemId: item.id }, _max: { sortOrder: true } });
        const row = await db.resumeExpression.create({ data: { resumeVariantSectionItemId: item.id, originRefId: randomUUID(), content, kind: text(raw.kind) ?? "BODY", sortOrder: (max._max.sortOrder ?? -1) + 1 } });
        return { status: "ok", action, saved: true, itemId, expressionId: row.id };
      }
      const expressionId = text(raw.expressionId);
      if (!expressionId) return validation("expressionId is required for action='update_expression'.");
      const expression = await db.resumeExpression.findFirst({
        where: {
          id: expressionId,
          sectionItem: {
            section: {
              version: {
                resumeVariant: { userId: input.userId, archivedAt: null },
              },
            },
          },
        },
        include: {
          sectionItem: {
            include: {
              section: { include: { version: true } },
            },
          },
        },
      });
      if (!expression) return fail("Resume expression not found. Read the variant again and use a current expressionId.", { expressionId });
      assertDraft(expression.sectionItem.section.version);
      const data: Input = { content };
      if (raw.kind !== undefined) data.kind = text(raw.kind) ?? "BODY";
      await db.resumeExpression.update({ where: { id: expression.id }, data });
      return { status: "ok", action, saved: true, expressionId, itemId: expression.resumeVariantSectionItemId };
    }
    const variantId = text(raw.variantId);
    if (!variantId) return validation("variantId is required for this action.");
    const existing = await db.resumeVariant.findFirst({ where: { id: variantId, userId: input.userId, archivedAt: null } });
    if (!existing) return fail("Resume variant not found. Call list_resume_variants again and use a current id.", { variantId });
    if (action === "rename") {
      const name = text(raw.name);
      if (!name) return validation("name is required for action='rename'.");
      const row = await db.resumeVariant.update({ where: { id: existing.id }, data: { name } });
      return { status: "ok", action, saved: true, variantId: row.id, name: row.name };
    }
    if (action === "set_target_job") {
      const targetJobId = text(raw.targetJobId);
      if (targetJobId) {
        const job = await db.jobOpportunity.findFirst({ where: { id: targetJobId, userId: input.userId, archivedAt: null }, select: { id: true } });
        if (!job) return fail("Target job opportunity not found. Use an id returned by list_jobs.", { targetJobId });
      }
      const row = await db.resumeVariant.update({ where: { id: existing.id }, data: { targetJobOpportunityId: targetJobId ?? null } });
      return { status: "ok", action, saved: true, variantId: row.id, targetJobId: row.targetJobOpportunityId };
    }
    return validation("Unsupported resume_variant_write action.");
  } catch (error) {
    return fail(error instanceof Error ? error.message : "Saving the resume variant failed.");
  }
}

// ─── Job-search metrics ───────────────────────────────────────────────────
export async function getJobSearchMetricsForAgent(userId: string, raw: Input = {}, db: AgentBusinessDb = prisma) {
  const { resolveJobsReadFamily, loadJobsBoardTotals, loadJobStatusDistribution, loadDashboardJobCounts } = await import("@/lib/career/jobsReadDispatch");
  const { listUpcomingApplicationEvents, listAwaitingReflectionInterviews, bucketUpcomingApplicationEvents } = await import("@/lib/career/upcomingReadModel");
  const client = db as PrismaClient;
  const timeZone = await getUserTimeZone(userId, client).catch(() => "UTC");
  const windowDays = typeof raw.windowDays === "number" && [7, 30, 90, 365].includes(Math.trunc(raw.windowDays)) ? Math.trunc(raw.windowDays) : 30;
  const end = new Date();
  const start = new Date(end.getTime() - windowDays * 86400000);
  const priorStart = new Date(start.getTime() - windowDays * 86400000);
  const family = await resolveJobsReadFamily(client);
  const openTasks = await db.task.count({ where: { userId, status: { notIn: ["complete", "cancelled"] } } });
  if (family.family === "blocked") {
    return { status: "ok" as const, scope: "tasks_only", family: family.family, timeZone, windowDays, openTasks, note: "Job metrics are unavailable in this runtime mode; task count is still reported." };
  }
  const [totals, distribution, windowCounts] = await Promise.all([
    loadJobsBoardTotals(client, userId),
    loadJobStatusDistribution(client, userId),
    loadDashboardJobCounts(client, userId, { start, end, priorStart }),
  ]);
  let upcoming: { followUpCount: number; overdueFollowUpCount: number; window: string } | null = null;
  let awaitingReflectionCount: number | null = null;
  if (family.family === "ab") {
    const now = new Date();
    const [events, awaiting] = await Promise.all([
      listUpcomingApplicationEvents(client, userId, timeZone),
      listAwaitingReflectionInterviews(client, userId, { limit: 1, now }),
    ]);
    const buckets = bucketUpcomingApplicationEvents(events.events, now, timeZone);
    const relevant = buckets.filter(bucket => ["overdue", "today", "next7Days"].includes(bucket.id));
    upcoming = {
      followUpCount: relevant.reduce((sum, bucket) => sum + bucket.events.length, 0),
      overdueFollowUpCount: buckets.find(bucket => bucket.id === "overdue")?.events.length ?? 0,
      window: "overdue+today+next7Days",
    };
    awaitingReflectionCount = awaiting.totalCount;
  }
  return {
    status: "ok" as const,
    scope: "jobs_and_tasks",
    family: family.family,
    timeZone,
    windowDays,
    totals,
    statusDistribution: distribution,
    window: { days: windowDays, start: start.toISOString(), end: end.toISOString(), ...windowCounts },
    upcoming,
    awaitingReflectionCount,
    openTasks,
    note: family.family === "legacy"
      ? "Legacy mode reports job-level status counts; interview-round and reflection metrics are unavailable."
      : "Active metrics exclude archived jobs; windowed application facts are retained as historical facts.",
  };
}

// ─── Scraping automations ─────────────────────────────────────────────────
export async function listAutomationsForAgent(userId: string, raw: Input = {}, db: AgentBusinessDb = prisma) {
  const limit = cap(raw.limit, 20, 50);
  const offset = off(raw.offset);
  const where: Input = { userId };
  const status = text(raw.status);
  if (status) where.status = status;
  const [rows, total] = await Promise.all([
    db.automation.findMany({ where, orderBy: { createdAt: "desc" }, skip: offset, take: limit, include: { resume: { select: { id: true, title: true } } } }),
    db.automation.count({ where }),
  ]);
  return {
    status: "ok" as const,
    automations: rows.map((row: any) => ({ id: row.id, name: row.name, jobBoard: row.jobBoard, keywords: row.keywords, location: row.location, status: row.status, scheduleHour: row.scheduleHour, nextRunAt: iso(row.nextRunAt), lastRunAt: iso(row.lastRunAt), matchThreshold: row.matchThreshold, resume: row.resume, createdAt: row.createdAt.toISOString() })),
    total,
    offset,
    hasMore: offset + rows.length < total,
  };
}

export async function executeAutomationWrite(input: { userId: string; rawInput: Input; db?: AgentBusinessDb }) {
  const { calculateNextRunAt } = await import("@/lib/scraper/schedule");
  const { syncSchedulerState } = await import("@/lib/scheduler");
  const db = input.db ?? prisma;
  const raw = input.rawInput;
  const action = text(raw.action);
  try {
    if (action === "toggle") {
      const automationId = text(raw.automationId);
      if (!automationId) return validation("automationId is required for action='toggle'.");
      const existing = await db.automation.findFirst({ where: { id: automationId, userId: input.userId } });
      if (!existing) return fail("Automation not found. Call list_automations again and use a current id.", { automationId });
      const active = typeof raw.active === "boolean" ? raw.active : existing.status !== "active";
      const row = await db.automation.update({ where: { id: existing.id }, data: { status: active ? "active" : "paused", nextRunAt: active ? calculateNextRunAt(existing.scheduleHour) : null } });
      await syncSchedulerState();
      return { status: "ok", action, saved: true, automationId: row.id, name: row.name, automationStatus: row.status, nextRunAt: iso(row.nextRunAt) };
    }
    if (action === "save") {
      const automationId = text(raw.automationId);
      const scheduleHour = typeof raw.scheduleHour === "number" ? Math.trunc(raw.scheduleHour) : undefined;
      if (scheduleHour !== undefined && (scheduleHour < 0 || scheduleHour > 23)) return validation("scheduleHour must be an integer from 0 to 23.");
      if (automationId) {
        const existing = await db.automation.findFirst({ where: { id: automationId, userId: input.userId } });
        if (!existing) return fail("Automation not found. Call list_automations again and use a current id.", { automationId });
        const data: Input = {};
        for (const key of ["name", "jobBoard", "keywords", "location"]) if (raw[key] !== undefined) data[key] = text(raw[key]) ?? "";
        if (raw.matchThreshold !== undefined) data.matchThreshold = Math.max(0, Math.min(100, Math.trunc(Number(raw.matchThreshold))));
        if (scheduleHour !== undefined) {
          const clash = await db.automation.findFirst({ where: { userId: input.userId, scheduleHour, id: { not: automationId } }, select: { id: true } });
          if (clash) return fail(`Another automation already runs at ${String(scheduleHour).padStart(2, "0")}:00.`);
          data.scheduleHour = scheduleHour;
          data.nextRunAt = calculateNextRunAt(scheduleHour);
        }
        if (!Object.keys(data).length) return validation("Pass at least one automation field to update.");
        const row = await db.automation.update({ where: { id: existing.id }, data });
        await syncSchedulerState();
        return { status: "ok", action: "update", saved: true, automationId: row.id, name: row.name, automationStatus: row.status, nextRunAt: iso(row.nextRunAt) };
      }
      const name = text(raw.name);
      const jobBoard = text(raw.jobBoard);
      const resumeId = text(raw.resumeId);
      if (!name || !jobBoard || !resumeId || scheduleHour === undefined) return validation("name, jobBoard, resumeId, and scheduleHour are required when creating an automation.");
      const resume = await db.resume.findFirst({ where: { id: resumeId, profile: { userId: input.userId } }, select: { id: true } });
      if (!resume) {
        const legacyResumeCount = await db.resume.count({ where: { profile: { userId: input.userId } } });
        return fail(
          legacyResumeCount === 0
            ? "Creating an automation is unavailable because automations currently require a legacy Resume and this library has none. Canonical resume variants cannot be substituted; existing automations can still be listed, updated, paused, or resumed. Do not retry with a resume variant id."
            : "Resume not found or does not belong to the user. Automations currently require a legacy Resume id, not a canonical resume variant id.",
          { resumeId, legacyResumeCount },
        );
      }
      const clash = await db.automation.findFirst({ where: { userId: input.userId, scheduleHour }, select: { id: true } });
      if (clash) return fail(`Another automation already runs at ${String(scheduleHour).padStart(2, "0")}:00.`);
      const row = await db.automation.create({
        data: {
          userId: input.userId,
          name,
          jobBoard,
          keywords: text(raw.keywords) ?? "",
          location: text(raw.location) ?? "",
          resumeId,
          matchThreshold: typeof raw.matchThreshold === "number" ? Math.max(0, Math.min(100, Math.trunc(raw.matchThreshold))) : 80,
          scheduleHour,
          nextRunAt: calculateNextRunAt(scheduleHour),
          status: "active",
        },
      });
      await syncSchedulerState();
      return { status: "ok", action: "create", saved: true, automationId: row.id, name: row.name, automationStatus: row.status, nextRunAt: iso(row.nextRunAt) };
    }
    return validation("action must be save or toggle.");
  } catch (error) {
    return fail(error instanceof Error ? error.message : "Saving the automation failed.");
  }
}
