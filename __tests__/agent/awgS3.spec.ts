// @vitest-environment node
import {
  contextWithObservedCaptures,
  parseConversationContext,
  serializeConversationContext,
  workspaceTruthDeltaForPath,
  type AgentConversationContextV1,
} from "@/lib/agent/conversationContext";
import { prepareWorkspaceTruthDelta } from "@/lib/agent/nativeContextBuilder";
import { previewUpdateJobWrite } from "@/lib/agent/writeDiffPreview.server";
import { applyExactTextPatch } from "@/lib/agent/writeDiffs";

function observedContext(entries: Record<string, { value: unknown; authority?: "OBSERVED" | "USER_CONFIRMED" }>): AgentConversationContextV1 {
  const now = new Date("2026-01-01T00:00:00.000Z").toISOString();
  return {
    version: 1,
    items: [],
    observedEntityState: {
      version: 1,
      observedFields: {
        "job:job-1": Object.fromEntries(Object.entries(entries).map(([field, row]) => [field, {
          value: row.value,
          observedAt: now,
          authority: row.authority ?? "OBSERVED",
        }])),
      },
    },
  };
}

function canonicalJobDb(salaryText: string) {
  return {
    jobOpportunity: {
      findFirst: async () => ({
        title: "Engineer",
        locationText: "Shanghai",
        employmentType: "full_time",
        workplaceType: "hybrid",
        sourceLabel: "Boss",
        sourceUrl: "https://example.test/job",
        deadline: null,
        deadlineOn: "2026-01-10",
        salaryText,
        company: { label: "Acme" },
        currentJdVersion: { contentHash: "hash", rawContent: "JD" },
      }),
    },
    job: { findFirst: async () => null },
  } as never;
}

describe("AWG-S3 observedEntityState CAS", () => {
  it("hard-blocks a stale blind overwrite and returns the authoritative latest snapshot", async () => {
    const preview = await previewUpdateJobWrite({
      userId: "user-1",
      canonicalJobs: true,
      rawInput: { jobId: "job-1", salaryRange: "25k" },
      db: canonicalJobDb("30k"),
      observedEntityState: observedContext({ salaryRange: { value: "20k" } }).observedEntityState,
    });
    expect(preview.casConflict).toBeDefined();
    expect(preview.casConflict?.entityKey).toBe("job:job-1");
    expect(preview.casConflict?.latestSnapshot.salaryRange).toMatchObject({ value: "30k", authority: "OBSERVED" });
    expect(preview.casConflict?.validationError).toContain("Stale write blocked");
  });

  it("marks an allowed overwrite of a current USER_CONFIRMED value", async () => {
    const preview = await previewUpdateJobWrite({
      userId: "user-1",
      canonicalJobs: true,
      rawInput: { jobId: "job-1", salaryRange: "35k" },
      db: canonicalJobDb("30k"),
      observedEntityState: observedContext({ salaryRange: { value: "30k", authority: "USER_CONFIRMED" } }).observedEntityState,
    });
    expect(preview.casConflict).toBeUndefined();
    expect(preview.fieldDiffs).toEqual([
      expect.objectContaining({ field: "salaryRange", before: "30k", after: "35k", wasUserConfirmed: true }),
    ]);
  });

  it("blocks a first-seen blind overwrite of a non-empty authoritative field", async () => {
    const preview = await previewUpdateJobWrite({
      userId: "user-1",
      canonicalJobs: true,
      rawInput: { jobId: "job-1", salaryRange: "35k" },
      db: canonicalJobDb("30k"),
      observedEntityState: observedContext({ company: { value: "Acme" } }).observedEntityState,
    });
    expect(preview.casConflict?.fields).toEqual(["salaryRange"]);
  });

  it("persists observation captures in backward-compatible conversation context JSON", () => {
    const context = contextWithObservedCaptures({ version: 1, items: [] }, [{
      entityKey: "job:job-1",
      fields: { salaryRange: "30k" },
    }], "OBSERVED");
    const roundTrip = parseConversationContext(serializeConversationContext(context));
    expect(roundTrip.observedEntityState?.observedFields["job:job-1"]?.salaryRange).toMatchObject({
      value: "30k",
      authority: "OBSERVED",
    });
  });
});

describe("AWG-S3 workspace truth delta", () => {
  it("emits a compact tail block once for a path, advances the watermark, and does not repeat it", async () => {
    const db = {
      jobOpportunity: {
        findFirst: async () => ({
          title: "Engineer",
          locationText: "Shanghai",
          employmentType: "full_time",
          workplaceType: "hybrid",
          sourceLabel: "Boss",
          sourceUrl: null,
          deadline: null,
          deadlineOn: null,
          salaryText: "35k",
          company: { label: "Acme" },
        }),
      },
      job: { findFirst: async () => null },
      task: { findFirst: async () => null },
      applicationProcessStep: { findFirst: async () => null },
      candidateProfile: { findUnique: async () => null },
      jobSearchPreference: { findUnique: async () => null },
      chatConversation: { updateMany: async () => ({ count: 0 }) },
    } as never;
    const first = await prepareWorkspaceTruthDelta({
      userId: "user-1",
      conversationContext: observedContext({ salaryRange: { value: "30k" } }),
      path: "api",
      db,
    });
    expect(first.block).toContain("<workspace-truth-delta");
    expect(first.block).toContain("salaryRange=35k");
    expect(first.block).toContain('source="user_edit"');
    expect(first.context?.observedEntityState?.observedFields["job:job-1"]?.salaryRange).toMatchObject({
      value: "35k",
      authority: "USER_CONFIRMED",
    });
    const consumedAgain = workspaceTruthDeltaForPath(first.context!, "api");
    expect(consumedAgain.entries).toEqual([]);
    const codex = workspaceTruthDeltaForPath(first.context!, "codex");
    expect(codex.entries).toHaveLength(1);
  });
});

describe("AWG-S3 exact long-text patch", () => {
  it("replaces exactly one verbatim span without touching unrelated paragraphs", () => {
    const result = applyExactTextPatch({
      currentText: "第一段保持。\n薪资写成 30k。\n尾段保持。",
      oldText: "薪资写成 30k。",
      newText: "薪资写成 35k。",
    });
    expect(result).toEqual({ ok: true, text: "第一段保持。\n薪资写成 35k。\n尾段保持。" });
  });

  it("refuses missing or ambiguous oldText instead of overwriting the full text", () => {
    expect(applyExactTextPatch({ currentText: "abc", oldText: "zzz", newText: "x" }).ok).toBe(false);
    expect(applyExactTextPatch({ currentText: "abc abc", oldText: "abc", newText: "x" }).ok).toBe(false);
  });
});
