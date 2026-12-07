// @vitest-environment node
import type { UIMessage } from "ai";
import { diffEditedInput } from "@/lib/agent/approvalEdits";
import { projectConversationSummaryInput } from "@/lib/agent/conversationSummaryPrompt";
import {
  previewInterviewWrite,
  previewTaskWrite,
  previewUpdateApplicationProfileWrite,
  previewUpdateApplicationStatusWrite,
  previewUpdateJobWrite,
} from "@/lib/agent/writeDiffPreview.server";
import { AgentUpdateApplicationStatusParseSchema } from "@/models/agent.schema";

describe("AWG-S1 approval correction receipts", () => {
  it("computes added, changed, and explicitly cleared fields canonically", () => {
    expect(diffEditedInput(
      { company: "Acme", location: "Shanghai", salaryRange: "30k", nested: { b: 2, a: 1 } },
      { company: "Acme", location: "Remote", tags: ["backend"], nested: { a: 1, b: 2 } },
    )).toEqual({
      location: { proposed: "Shanghai", committed: "Remote" },
      salaryRange: { proposed: "30k", committed: null },
      tags: { committed: ["backend"] },
    });
    expect(diffEditedInput({ a: 1 }, { a: 1 })).toBeUndefined();
  });

  it("projects corrections into compaction input without raw UUIDs or structured payloads", () => {
    const id = "123e4567-e89b-42d3-a456-426614174000";
    const message = {
      id: "a1",
      role: "assistant",
      parts: [{
        type: "tool-update_job",
        toolCallId: "call-1",
        state: "output-available",
        input: { jobId: id },
        output: {
          status: "ok",
          userEditedFields: {
            jobId: { proposed: id, committed: id },
            location: { proposed: "Shanghai\nPudong", committed: "Remote" },
            payload: { proposed: { large: true }, committed: { large: false } },
          },
        },
      }],
    } as unknown as UIMessage;
    const projected = projectConversationSummaryInput([message]);
    expect(projected).toContain("User corrected update_job approval input:");
    expect(projected).toContain('changed location from "Shanghai Pudong" to "Remote"');
    expect(projected).toContain("[structured value]");
    expect(projected).not.toContain(id);
  });
});

describe("AWG-S1 write previews", () => {
  it("strips unchanged task_write update fields and reports only substantive diffs", async () => {
    const db = {
      task: {
        findFirst: async () => ({
          title: "Follow up",
          description: null,
          status: "in-progress",
          priority: 5,
          percentComplete: 20,
          dueOn: "2026-01-10",
        }),
      },
    };
    const preview = await previewTaskWrite({
      userId: "u1",
      rawInput: {
        action: "update",
        taskId: "task-1",
        title: "Follow up recruiter",
        status: "in-progress",
        priority: 5,
      },
      db: db as never,
    });
    expect(preview.noChanges).toBe(false);
    expect(preview.input).toEqual({
      action: "update",
      taskId: "task-1",
      title: "Follow up recruiter",
    });
    expect(preview.changedFields).toEqual(["title"]);
    expect(preview.fieldDiffs).toEqual([
      { field: "title", before: "Follow up", after: "Follow up recruiter" },
    ]);
  });

  it("marks an all-no-op task_write update without deleting identity keys", async () => {
    const db = {
      task: {
        findFirst: async () => ({
          title: "Follow up",
          description: null,
          status: "in-progress",
          priority: 5,
          percentComplete: 20,
          dueOn: null,
        }),
      },
    };
    const preview = await previewTaskWrite({
      userId: "u1",
      rawInput: { action: "update", taskId: "task-1", title: "Follow up", status: "in-progress" },
      db: db as never,
    });
    expect(preview.noChanges).toBe(true);
    expect(preview.input).toEqual({ action: "update", taskId: "task-1" });
    expect(preview.fieldDiffs).toEqual([]);
  });

  it("strips canonical update_job no-op fields and keeps the salary diff", async () => {
    const db = {
      jobOpportunity: {
        findFirst: async () => ({
          title: "Staff Engineer",
          locationText: "Shanghai",
          employmentType: "full-time",
          workplaceType: "hybrid",
          sourceLabel: "LinkedIn",
          sourceUrl: "https://example.com/job",
          deadline: null,
          deadlineOn: null,
          salaryText: "30k",
          company: { label: "Acme" },
          currentJdVersion: { contentHash: "hash", rawContent: "old jd" },
        }),
      },
    };
    const preview = await previewUpdateJobWrite({
      userId: "u1",
      rawInput: {
        jobId: "job-1",
        company: "Acme",
        jobTitle: "Staff Engineer",
        location: "Shanghai",
        salaryRange: "35k",
      },
      canonicalJobs: true,
      db: db as never,
    });
    expect(preview.noChanges).toBe(false);
    expect(preview.input).toEqual({ jobId: "job-1", salaryRange: "35k" });
    expect(preview.fieldDiffs).toEqual([
      { field: "salaryRange", before: "30k", after: "35k" },
    ]);
  });

  it("does not strip either side of a mutually exclusive deadline pair", async () => {
    const preview = await previewUpdateJobWrite({
      userId: "u1",
      rawInput: {
        jobId: "job-1",
        deadlineOn: "2026-01-10",
        dueDate: "2026-01-10T23:59:00.000Z",
      },
      canonicalJobs: true,
      db: { jobOpportunity: { findFirst: async () => null } } as never,
    });
    expect(preview.noChanges).toBe(false);
    expect(preview.input).toMatchObject({
      deadlineOn: "2026-01-10",
      dueDate: "2026-01-10T23:59:00.000Z",
    });
  });

  it("keeps a legacy first-application date write when the status is already applied", async () => {
    const preview = await previewUpdateApplicationStatusWrite({
      userId: "u1",
      rawInput: { jobId: "job-1", status: "applied", appliedDate: "2026-01-01T00:00:00.000Z" },
      canonicalJobs: false,
      db: {
        job: {
          findFirst: async () => ({
            applied: true,
            appliedDate: null,
            Status: { value: "applied" },
          }),
        },
      } as never,
    });
    expect(preview.noChanges).toBe(false);
    expect(preview.input).toMatchObject({
      status: "applied",
      appliedDate: "2026-01-01T00:00:00.000Z",
    });
    expect(AgentUpdateApplicationStatusParseSchema.safeParse(preview.input).success).toBe(true);
    expect(preview.changedFields).toEqual(["appliedDate"]);
    expect(preview.fieldDiffs).toEqual([
      expect.objectContaining({ field: "appliedDate", before: null }),
    ]);
  });

  it("strips unchanged material detail keys and preserves substantive detailJson diffs", async () => {
    const db = {
      careerMaterialItem: {
        findFirst: async () => ({
          type: "LANGUAGE",
          title: "英语 · IELTS",
          startDate: null,
          endDate: null,
          isCurrent: false,
          notes: null,
          languageDetail: { language: "英语", examOrLevel: "IELTS", score: "7", obtainedOn: null },
        }),
      },
    };
    const preview = await previewUpdateApplicationProfileWrite({
      userId: "u1",
      rawInput: {
        section: "material",
        materialId: "material-1",
        detailJson: JSON.stringify({ language: "英语", score: "7.5" }),
      },
      db: db as never,
    });
    expect(preview.noChanges).toBe(false);
    expect(preview.input.detailJson).toBe(JSON.stringify({ score: "7.5" }));
    expect(preview.fieldDiffs).toEqual([
      { field: "detailJson.score", before: "7", after: "7.5" },
    ]);
  });

  it("treats an all-no-op material detailJson patch as no changes", async () => {
    const db = {
      careerMaterialItem: {
        findFirst: async () => ({
          type: "LANGUAGE",
          title: "英语 · IELTS",
          startDate: null,
          endDate: null,
          isCurrent: false,
          notes: null,
          languageDetail: { language: "英语", examOrLevel: "IELTS", score: "7", obtainedOn: null },
        }),
      },
    };
    const preview = await previewUpdateApplicationProfileWrite({
      userId: "u1",
      rawInput: {
        section: "material",
        materialId: "material-1",
        detailJson: JSON.stringify({ language: "英语", score: "7" }),
      },
      db: db as never,
    });
    expect(preview.noChanges).toBe(true);
    expect(preview.input).toEqual({ section: "material", materialId: "material-1" });
    expect(preview.fieldDiffs).toEqual([]);
  });

  it("does not mask an invalid material detailJson patch as a no-op", async () => {
    const preview = await previewUpdateApplicationProfileWrite({
      userId: "u1",
      rawInput: {
        section: "material",
        materialId: "material-1",
        detailJson: "{not-json",
      },
      db: {
        careerMaterialItem: {
          findFirst: async () => ({
            type: "LANGUAGE",
            title: "英语 · IELTS",
            startDate: null,
            endDate: null,
            isCurrent: false,
            notes: null,
            languageDetail: { language: "英语" },
          }),
        },
      } as never,
    });
    expect(preview.noChanges).toBe(false);
    expect(preview.input.detailJson).toBe("{not-json");
  });

  it("does not mask a forbidden interview round label edit as a no-op", async () => {
    const preview = await previewInterviewWrite({
      userId: "u1",
      rawInput: { action: "upsert_round", stepId: "step-1", label: "Round 2" },
      db: {
        applicationProcessStep: {
          findFirst: async () => ({
            label: "Round 1",
            status: "COMPLETED",
            completedAt: new Date("2026-01-01T00:00:00.000Z"),
            source: "USER",
            scheduledAt: null,
            result: null,
            notes: null,
            interviewDetail: null,
            applicationAttempt: { jobOpportunityId: "job-1" },
          }),
        },
      } as never,
    });
    expect(preview.noChanges).toBe(false);
    expect(preview.input).toMatchObject({ label: "Round 2" });
    expect(preview.fieldDiffs).toEqual([]);
  });
});
