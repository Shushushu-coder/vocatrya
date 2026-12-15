// @vitest-environment node
// Batch-2 defect regression tests (DEFECT-CAS-STATUS-CASING,
// DEFECT-JOB-READ-PROJECTION, DEFECT-EDIT-CLEAR-CONSTRAINED, VOCA-S3)
import fs from "node:fs";
import type { PrismaClient } from "@prisma/client";
import {
  AB_ROLLOUT_SCOPE_ENV,
  AB_RUNTIME_FEATURE_ENV,
  activateFreshAbNative,
} from "@/lib/career";
import {
  makeTestDbUrl,
  pushSchema,
  resetDisposableDb,
  seedAccount,
} from "../helpers/backupTestDb";

// ── Hoist the DB before any module body imports ──────────────────────────────
const ctx = await vi.hoisted(async () => {
  const helpers = await import("../helpers/backupTestDb");
  const c = helpers.makeTestDbUrl();
  helpers.pushSchema(c.url);
  return c;
});
vi.mock("@/lib/db", async () => {
  const { PrismaClient } = await import("@prisma/client");
  return { default: new PrismaClient({ datasources: { db: { url: ctx.url } } }) };
});

let appPrisma: PrismaClient;
let listJobsForAgent: typeof import("@/lib/agent/canonicalJobRead").listJobsForAgent;
let getJobForAgent: typeof import("@/lib/agent/canonicalJobRead").getJobForAgent;
let previewUpdateApplicationStatusWrite: typeof import("@/lib/agent/writeDiffPreview.server").previewUpdateApplicationStatusWrite;
let previewUpdateJobWrite: typeof import("@/lib/agent/writeDiffPreview.server").previewUpdateJobWrite;
let updateAgentOpportunity: typeof import("@/lib/career/updateAgentOpportunity").updateAgentOpportunity;
let validateLocalProposalInput: typeof import("@/lib/agent/localProposalWrite").validateLocalProposalInput;

beforeAll(async () => {
  const dbMod = await import("@/lib/db");
  appPrisma = dbMod.default;
  const reads = await import("@/lib/agent/canonicalJobRead");
  listJobsForAgent = reads.listJobsForAgent;
  getJobForAgent = reads.getJobForAgent;
  const preview = await import("@/lib/agent/writeDiffPreview.server");
  previewUpdateApplicationStatusWrite = preview.previewUpdateApplicationStatusWrite;
  previewUpdateJobWrite = preview.previewUpdateJobWrite;
  const opp = await import("@/lib/career/updateAgentOpportunity");
  updateAgentOpportunity = opp.updateAgentOpportunity;
  const proposal = await import("@/lib/agent/localProposalWrite");
  validateLocalProposalInput = proposal.validateLocalProposalInput;
}, 120_000);

afterAll(async () => {
  await appPrisma?.$disconnect();
  try { fs.rmSync(ctx.dir, { recursive: true, force: true }); } catch { /* EPERM on Windows */ }
});

let userId: string;
let companyId: string;
let jobId: string;

beforeEach(async () => {
  delete process.env[AB_RUNTIME_FEATURE_ENV];
  delete process.env[AB_ROLLOUT_SCOPE_ENV];
  await resetDisposableDb(appPrisma);
  userId = await seedAccount(appPrisma, `batch2-${Date.now()}@example.com`);
  process.env[AB_RUNTIME_FEATURE_ENV] = "true";
  process.env[AB_ROLLOUT_SCOPE_ENV] = "full";
  await activateFreshAbNative(appPrisma);
  companyId = (await appPrisma.company.create({
    data: { label: "TestCo", value: `testco-${Date.now()}`, createdBy: userId },
  })).id;
  // Create a canonical opportunity with locationText/sourceLabel set directly
  // (no matching Legacy Location/JobSource lookup rows — the DEFECT-JOB-READ-PROJECTION scenario).
  const opp = await appPrisma.jobOpportunity.create({
    data: {
      userId,
      companyId,
      title: "Engineer",
      locationText: "上海",
      sourceLabel: "内推",
      status: "ACTIVE",
      deadlineOn: "2027-01-15",
    },
  });
  jobId = opp.id;
});

// ── DEFECT-CAS-STATUS-CASING ─────────────────────────────────────────────────
describe("DEFECT-CAS-STATUS-CASING: status watermark uses lowercase code value", () => {
  it("list_jobs returns lowercase status so CAS watermark matches previewUpdateApplicationStatus baseline", async () => {
    const result = await listJobsForAgent(userId);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    const job = result.jobs.find((j) => j.id === jobId);
    expect(job).toBeDefined();
    // Must be lowercase code value ("draft"), NOT display label ("Draft")
    expect(job!.status).toBe("draft");
    expect(job!.status).not.toMatch(/^[A-Z]/);
  });

  it("get_job returns lowercase status", async () => {
    const result = await getJobForAgent(userId, jobId);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.job.status).toBe("draft");
  });

  it("get_job → update_application_status does NOT misfire CAS when status watermark is set", async () => {
    // Simulate: agent called get_job, watermark recorded "draft"
    const now = new Date().toISOString();
    const observedEntityState = {
      version: 1 as const,
      observedFields: {
        [`job:${jobId}`]: {
          status: { value: "draft", observedAt: now, authority: "OBSERVED" as const },
        },
      },
    };
    // previewUpdateApplicationStatus uses deriveUiStatus → "draft"
    const preview = await previewUpdateApplicationStatusWrite({
      userId,
      rawInput: { jobId, status: "applied" },
      canonicalJobs: true,
      observedEntityState,
    });
    // Should NOT produce a casConflict — watermark "draft" matches DB "draft"
    expect(preview.casConflict).toBeUndefined();
    expect(preview.noChanges).toBe(false);
  });

  it("CAS still fires when an external agent changed the status after last observation", async () => {
    // Record watermark as "draft", but DB is now "applied" (another write happened)
    await appPrisma.applicationAttempt.create({
      data: {
        userId,
        jobOpportunityId: jobId,
        currentStageCategory: "SUBMITTED",
        outcome: "ACTIVE",
        channelLabel: "USER",
        submittedAt: new Date(),
      },
    });
    const now = new Date().toISOString();
    const observedEntityState = {
      version: 1 as const,
      observedFields: {
        [`job:${jobId}`]: {
          status: { value: "draft", observedAt: now, authority: "OBSERVED" as const },
        },
      },
    };
    const preview = await previewUpdateApplicationStatusWrite({
      userId,
      rawInput: { jobId, status: "interview" },
      canonicalJobs: true,
      observedEntityState,
    });
    // DB is now "applied"; watermark still says "draft" → CAS must fire
    expect(preview.casConflict).toBeDefined();
    expect(preview.casConflict!.fields).toContain("status");
  });
});

// ── DEFECT-JOB-READ-PROJECTION ───────────────────────────────────────────────
describe("DEFECT-JOB-READ-PROJECTION: locationText/sourceLabel fallback for canonical jobs without Legacy lookup rows", () => {
  it("list_jobs returns real location even with no Legacy Location row", async () => {
    const result = await listJobsForAgent(userId);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    const job = result.jobs.find((j) => j.id === jobId);
    expect(job).toBeDefined();
    expect((job as Record<string, unknown>).location).toBe("上海");
  });

  it("get_job returns real source even with no Legacy JobSource row", async () => {
    const result = await getJobForAgent(userId, jobId);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.job.location).toBe("上海");
    expect(result.job.source).toBe("内推");
  });

  it("get_job → update_job modifying location does NOT trigger CAS false-positive", async () => {
    const now = new Date().toISOString();
    const observedEntityState = {
      version: 1 as const,
      observedFields: {
        [`job:${jobId}`]: {
          location: { value: "上海", observedAt: now, authority: "OBSERVED" as const },
        },
      },
    };
    const preview = await previewUpdateJobWrite({
      userId,
      rawInput: { jobId, location: "杭州" },
      canonicalJobs: true,
      observedEntityState,
    });
    expect(preview.casConflict).toBeUndefined();
    const locationDiff = preview.fieldDiffs.find((d) => d.field === "location");
    expect(locationDiff!.before).toBe("上海");
    expect(locationDiff!.after).toBe("杭州");
  });

  it("update_job location change persists to DB", async () => {
    const outcome = await updateAgentOpportunity(jobId, { location: "杭州" }, userId);
    expect(outcome.kind).toBe("updated");
    const refreshed = await appPrisma.jobOpportunity.findFirst({ where: { id: jobId } });
    expect(refreshed?.locationText).toBe("杭州");
  });
});

// ── DEFECT-EDIT-CLEAR-CONSTRAINED ────────────────────────────────────────────
describe("DEFECT-EDIT-CLEAR-CONSTRAINED: clearing optional fields via empty string or null", () => {
  it("validateLocalProposalInput accepts empty string deadlineOn", () => {
    const r = validateLocalProposalInput("update_job", { jobId: "x", deadlineOn: "" }, { canonicalJobs: true });
    expect(r.ok).toBe(true);
  });

  it("validateLocalProposalInput accepts null deadlineOn", () => {
    const r = validateLocalProposalInput("update_job", { jobId: "x", deadlineOn: null }, { canonicalJobs: true });
    expect(r.ok).toBe(true);
  });

  it("validateLocalProposalInput accepts null salaryRange", () => {
    const r = validateLocalProposalInput("update_job", { jobId: "x", salaryRange: null }, { canonicalJobs: true });
    expect(r.ok).toBe(true);
  });

  it("validateLocalProposalInput accepts empty string jobUrl", () => {
    const r = validateLocalProposalInput("update_job", { jobId: "x", jobUrl: "" }, { canonicalJobs: true });
    expect(r.ok).toBe(true);
  });

  it("previewUpdateJobWrite generates cleared:true diff for null deadlineOn", async () => {
    const preview = await previewUpdateJobWrite({ userId, rawInput: { jobId, deadlineOn: null }, canonicalJobs: true });
    const diff = preview.fieldDiffs.find((d) => d.field === "deadlineOn");
    expect(diff?.cleared).toBe(true);
    expect(diff?.after).toBeNull();
  });

  it("previewUpdateJobWrite generates cleared:true diff for empty string deadlineOn", async () => {
    const preview = await previewUpdateJobWrite({ userId, rawInput: { jobId, deadlineOn: "" }, canonicalJobs: true });
    const diff = preview.fieldDiffs.find((d) => d.field === "deadlineOn");
    expect(diff?.cleared).toBe(true);
  });

  it("updateAgentOpportunity clears the full deadline triple when deadlineOn is null", async () => {
    const outcome = await updateAgentOpportunity(jobId, { deadlineOn: null }, userId);
    expect(outcome.kind).toBe("updated");
    const r = await appPrisma.jobOpportunity.findFirst({ where: { id: jobId } });
    expect(r?.deadlineOn).toBeNull();
    expect(r?.deadline).toBeNull();
    expect(r?.deadlinePrecision).toBeNull();
  });

  it("updateAgentOpportunity treats empty string deadlineOn as null clear", async () => {
    const outcome = await updateAgentOpportunity(jobId, { deadlineOn: "" }, userId);
    expect(outcome.kind).toBe("updated");
    const r = await appPrisma.jobOpportunity.findFirst({ where: { id: jobId } });
    expect(r?.deadlineOn).toBeNull();
  });

  it("omitting a field (undefined) leaves DB value untouched", async () => {
    await updateAgentOpportunity(jobId, { location: "杭州" }, userId);
    const r = await appPrisma.jobOpportunity.findFirst({ where: { id: jobId } });
    expect(r?.deadlineOn).toBe("2027-01-15");
  });
});

// ── VOCA-S3 LEGACY_ROLE_BOUND preflight ──────────────────────────────────────
// These tests cover the pure-function resolution path only (no DB).
// Full integration with fresh-native account connections requires a live
// resolveBusinessAIConfig resolution, which is exercised in
// agentChat.actions.spec.ts; here we validate the schema never widens voca.
import { resolveProposalApprovalSurface } from "@/lib/agent/operationProposal";
import { effectiveAgentToolNames } from "@/lib/agent/toolPermissions";

describe("VOCA-S3: LEGACY_ROLE_BOUND conversations keep role-bound tool surface", () => {
  it("resolveProposalApprovalSurface for LEGACY_ROLE_BOUND pilot never sets voca:true", () => {
    const surface = resolveProposalApprovalSurface({ chatMode: "LEGACY_ROLE_BOUND", agentRole: "pilot" });
    expect(surface.voca).toBe(false);
    expect(surface.agentRole).toBe("pilot");
  });

  it("resolveProposalApprovalSurface for LEGACY_ROLE_BOUND insight never sets voca:true", () => {
    const surface = resolveProposalApprovalSurface({ chatMode: "LEGACY_ROLE_BOUND", agentRole: "insight" });
    expect(surface.voca).toBe(false);
    expect(surface.agentRole).toBe("insight");
  });

  it("effectiveAgentToolNames for insight does NOT include questions_write", () => {
    const tools = effectiveAgentToolNames({ agentRole: "insight" });
    expect(tools).not.toContain("questions_write");
  });

  it("effectiveAgentToolNames for pilot includes questions_write (unchanged)", () => {
    const tools = effectiveAgentToolNames({ agentRole: "pilot" });
    expect(tools).toContain("questions_write");
  });

  it("effectiveAgentToolNames for LEGACY null agentRole does NOT include questions_write", () => {
    // Legacy general-assistant surface (null role, voca:false) must not inherit questions_write
    const tools = effectiveAgentToolNames({ agentRole: null, voca: false });
    expect(tools).not.toContain("questions_write");
  });
});
