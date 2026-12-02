import { z } from "zod";
import { McpAddJobInputShape } from "@/models/mcp.schema";

const chatRequestBase = {
  conversationId: z.string().min(1),
  expectedRevision: z.number().int().nonnegative(),
  requestId: z.string().min(1).max(128),
};
const newUserMessage = z.object({
  id: z.string().min(1), role: z.literal("user"),
  parts: z.array(z.union([
    z.object({ type: z.literal("text"), text: z.string() }).strict(),
    z.object({ type: z.literal("data-paste"), data: z.object({ text: z.string(), chars: z.number().optional(), consumed: z.boolean().optional() }).passthrough() }).passthrough(),
    z.object({ type: z.literal("data-file"), data: z.object({ name: z.string(), text: z.string() }).passthrough() }).passthrough(),
    // Multimodal image input: the wire part carries the base64 data URL as a
    // transient field; admission validates + strips it so nothing persisted
    // ever holds media bytes. `data` is strict — no other keys may ride in.
    z.object({ type: z.literal("data-image"), id: z.string().min(1).max(128).optional(), data: z.object({
      id: z.string().min(1).max(128),
      name: z.string().min(1).max(255),
      mediaType: z.enum(["image/png", "image/jpeg", "image/webp", "image/gif"]),
      size: z.number().int().positive(),
      dataUrl: z.string().optional(),
    }).strict() }).strict(),
    // Multimodal audio/video input: same transient wire contract as data-image.
    z.object({ type: z.literal("data-media"), id: z.string().min(1).max(128).optional(), data: z.object({
      id: z.string().min(1).max(128),
      name: z.string().min(1).max(255),
      kind: z.enum(["audio", "video"]),
      mediaType: z.enum([
        "audio/mpeg", "audio/wav", "audio/ogg", "audio/webm", "audio/flac", "audio/mp4", "audio/aac",
        "video/mp4", "video/webm", "video/quicktime", "video/mpeg", "video/x-matroska",
      ]),
      size: z.number().int().positive(),
      dataUrl: z.string().optional(),
    }).strict() }).strict(),
  ])),
}).strict();
const wireMediaAttachment = z.object({
  type: z.enum(["image", "audio", "video"]),
  mediaType: z.enum([
    "image/png", "image/jpeg", "image/webp", "image/gif",
    "audio/mpeg", "audio/wav", "audio/ogg", "audio/webm", "audio/flac", "audio/mp4", "audio/aac",
    "video/mp4", "video/webm", "video/quicktime", "video/mpeg", "video/x-matroska",
  ]),
  dataUrl: z.string().min(1),
  name: z.string().min(1).max(255).optional(),
}).strict();

export const AgentChatRequestSchema = z.discriminatedUnion("operation", [
  z.object({ ...chatRequestBase, operation: z.literal("send"), newMessage: newUserMessage }).strict(),
  z.object({ ...chatRequestBase, operation: z.literal("regenerate"), targetMessageId: z.string().min(1), attachments: z.array(wireMediaAttachment).max(4).optional() }).strict(),
  z.object({ ...chatRequestBase, operation: z.literal("approval"), approvalId: z.string().min(1), decision: z.boolean(), reason: z.string().max(2000).optional() }).strict(),
  // D05/D08: retry one failed step in place without re-running Step 1.
  z.object({ ...chatRequestBase, operation: z.literal("retry_step"), turnId: z.string().min(1), stepIndex: z.number().int().min(0).max(1), attachments: z.array(wireMediaAttachment).max(4).optional() }).strict(),
  // D01/D05/D08: re-answer from another role's perspective (Layer 0 explicit entry), preserving existing writes & approvals.
  z.object({ ...chatRequestBase, operation: z.literal("reanswer"), targetMessageId: z.string().min(1), role: z.enum(["pilot", "insight", "reflect"]), attachments: z.array(wireMediaAttachment).max(4).optional() }).strict(),
]);

export type AgentChatRequest = z.infer<typeof AgentChatRequestSchema>;

// Derived from the MCP RAW shape, not McpAddJobSchema: AI SDK's tool()
// uses one schema for both the JSON schema the model reads and the
// validation of what it returns, so the date transforms are deferred to
// AgentAddJobParseSchema. status keeps its z.preprocess — that is what
// keeps enum: [...] on the input side of the emitted JSON schema.
export const AgentAddJobSchema = z
  .object(McpAddJobInputShape)
  .omit({ upsert: true, allowDuplicate: true })
  .extend({
    // Calendar-day deadline alternative to the dueDate instant — pick ONE:
    // deadlineOn when the posting only names a day, dueDate when it names a
    // moment. Passing both is rejected in AgentAddJobParseSchema.
    deadlineOn: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional()
      .describe("Application deadline as a calendar date YYYY-MM-DD (the whole local day). Use instead of dueDate when the posting only gives a day; never pass both."),
    jobDescription: z
      .string()
      .refine((val) => val === "N/A" || val.length >= 10, "jobDescription must be at least 10 characters")
      .optional()
      .describe("What the job involves, in the user's own words, copied verbatim and never summarised. Always include this field (or pass jobDescriptionStart + jobDescriptionEnd for a long description already written in the user's message), even if their description is only one sentence and looks nothing like a full posting, and never condense it into tags instead. If you were shown only the opening portion of a pasted posting, copy the portion you were shown. Use 'N/A' only if the user explicitly declines to give any description after being asked once."),
    jobDescriptionStart: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe("Fast verbatim-span alternative for a long description already written in the user's message: an exact 10-30 character opening quote where that job's description starts. Must be paired with jobDescriptionEnd."),
    jobDescriptionEnd: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe("Fast verbatim-span alternative paired with jobDescriptionStart: an exact 10-30 character closing quote where that job's description ends."),
  });

export const AgentAddJobInputShape = AgentAddJobSchema.shape;

// Parsed inside execute, after the model's input has been validated.
export const AgentAddJobParseSchema = AgentAddJobSchema.extend({
  dueDate: z.string().datetime({ offset: true }).optional().transform((v) => (v ? new Date(v) : undefined)),
  appliedDate: z.string().datetime({ offset: true }).optional().transform((v) => (v ? new Date(v) : undefined)),
}).superRefine((input, ctx) => {
  if (input.deadlineOn && input.dueDate) {
    ctx.addIssue({
      code: "custom",
      path: ["deadlineOn"],
      message:
        "deadlineOn and dueDate are mutually exclusive — pass deadlineOn for a day-level deadline or dueDate for an exact instant, not both.",
    });
  }
});

export type AgentAddJobInput = z.infer<typeof AgentAddJobParseSchema>;

// One optional field, and never an id: the model names a resume the way the
// user did, and the server resolves it ownership-scoped. An id-shaped input
// would be an IDOR surface the model could be talked into filling.
export const AgentGetResumeSchema = z.object({
  resumeTitle: z.string().optional().describe("The title of the resume to read, as the user referred to it. Omit this entirely if the user did not name one — the app then uses the resume they are currently viewing, or their default resume."),
});

export type AgentGetResumeInput = z.infer<typeof AgentGetResumeSchema>;

// Same one-optional-field shape as AgentGetResumeSchema, and never an id: the
// model names a resume the way the user did, and the server resolves it
// ownership-scoped.
export const AgentReviewResumeSchema = z.object({
  resumeTitle: z.string().optional().describe("The title of the resume to review, as the user referred to it. Omit this entirely if the user did not name one — the app then uses the resume they are currently viewing, or their default resume."),
});

export type AgentReviewResumeInput = z.infer<typeof AgentReviewResumeSchema>;

// No job field of any kind: match_job scores the job the user is viewing, and
// the id comes from server-held page context. An id-shaped input would be an
// IDOR surface the model could be talked into filling.
export const AgentMatchJobSchema = z.object({
  resumeTitle: z.string().optional().describe("The title of the resume to match against, as the user referred to it. Omit this entirely if the user did not name one — the app then uses the resume linked to the job, or their default resume."),
});

export type AgentMatchJobInput = z.infer<typeof AgentMatchJobSchema>;

// The canonical (fresh-native) variant: same shape and the same "no job id"
// rule, but an omitted resume resolves to the career profile, not a resume —
// the description must not promise behavior the canonical source picker does
// not have.
export const AgentCanonicalMatchJobSchema = z.object({
  resumeTitle: z.string().optional().describe("The title of the resume variant to match against, as the user referred to it. Omit this entirely if the user did not name one — the app then matches against their career profile instead of a resume variant."),
});

export type AgentCanonicalMatchJobInput = z.infer<
  typeof AgentCanonicalMatchJobSchema
>;

// No job field of any kind, for the same reason AgentMatchJobSchema has none:
// the letter is written for the job the user is viewing, and the id comes from
// server-held page context.
export const AgentCoverLetterSchema = z.object({
  resumeTitle: z.string().optional().describe("The title of the resume the letter should draw on, as the user referred to it. Omit this entirely if the user did not name one — the app then uses the resume linked to the job, or their default resume."),
});

export type AgentCoverLetterInput = z.infer<typeof AgentCoverLetterSchema>;

// suggest_role is a UI handoff, not a capability: the model names the
// sibling the request belongs to and echoes the user's request, and the
// result card carries that text into the sibling's composer. No server
// write, no approval — the echoed input is the whole output.
export const AgentSuggestRoleSchema = z.object({
  role: z.enum(["insight", "pilot", "reflect"]).describe("The sibling assistant the request belongs to — never your own role."),
  question: z.string().min(1).max(4000).describe("The user's request, copied verbatim so the handoff card can carry it."),
});

export type AgentSuggestRoleInput = z.infer<typeof AgentSuggestRoleSchema>;

export const AGENT_LIST_JOBS_STATUS_VALUES = [
  "draft",
  "applied",
  "interview",
  "offer",
  "offer-accepted",
  "offer-declined",
  "rejected",
  "expired",
] as const;

export type AgentListJobsStatus = (typeof AGENT_LIST_JOBS_STATUS_VALUES)[number];

export const AgentListJobsSchema = z.object({
  query: z
    .string()
    .max(200)
    .optional()
    .describe(
      "Optional text search over company, job title, location, source, and job description text. Omit it, or pass an empty string, for no text filter.",
    ),
  status: z
    .enum(AGENT_LIST_JOBS_STATUS_VALUES)
    .optional()
    .describe(
      `Optional status filter. One of: ${AGENT_LIST_JOBS_STATUS_VALUES.join(", ")}. 'applied' means ever applied, including jobs now at interview, offer, or rejected. 'archived' and 'dismissed' are not accepted.`,
    ),
  limit: z
    .number()
    .int()
    .min(1)
    .max(40)
    .optional()
    .describe("Maximum number of jobs to return (1-40). Defaults to 40 when omitted."),
  offset: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe("Zero-based number of matching jobs to skip. Use offset 40 with limit 40 to read jobs 41-80."),
});

export type AgentListJobsInput = z.infer<typeof AgentListJobsSchema>;

// jobId / jobIds are ids list_jobs already returned for this user, or omitted
// so the server uses the page-context job. userId is never accepted from the model.
export const AgentGetJobSchema = z.object({
  jobId: z
    .string()
    .optional()
    .describe(
      "Id of a single job to read, as returned by list_jobs. Omit this when reading the job currently open on the page, or pass jobIds to read/compare up to 5 jobs in one call.",
    ),
  jobIds: z
    .array(z.string().min(1))
    .min(1)
    .max(5)
    .optional()
    .describe(
      "Optional list of 1-5 job ids (as returned by list_jobs) to read and compare together in a single call with bounded job descriptions.",
    ),
  includeDescription: z
    .boolean()
    .optional()
    .describe(
      "Whether to include jobDescription text (default true). Set to false when you only need metadata, salary, location, status, deadline, and latest match summary.",
    ),
});

export type AgentGetJobInput = z.infer<typeof AgentGetJobSchema>;

// ─── update_job / update_application_status (P0-2) ────────────────────────
// Both writes always show a confirmation card (agentToolApproval: "always").
// jobId is the same id surface get_job takes: an id list_jobs returned, or
// omitted so the server uses the job open on the current page. userId is
// never accepted from the model.

const AGENT_UPDATE_JOB_FIELDS = [
  "company",
  "jobTitle",
  "jobDescription",
  "location",
  "source",
  "jobType",
  "workplaceType",
  "jobUrl",
  "salaryRange",
  "dueDate",
  "deadlineOn",
] as const;

export const AgentUpdateJobSchema = z.object({
  jobId: z
    .string()
    .optional()
    .describe(
      "Id of the job to update, as returned by list_jobs. Omit this to update the job currently open on the page.",
    ),
  company: z.string().min(1).optional().describe("New company name."),
  jobTitle: z.string().min(1).optional().describe("New job title."),
  jobDescription: z
    .string()
    .min(10)
    .optional()
    .describe(
      "Replacement job description, copied verbatim from what the user supplied — never summarized, shortened or paraphrased.",
    ),
  location: z
    .string()
    .optional()
    .describe("New location — city, province/state, country, or 'Remote'. No street address."),
  source: z
    .string()
    .optional()
    .describe("New source — job board or site the listing came from, e.g. 'LinkedIn', 'company website'."),
  jobType: z
    .string()
    .optional()
    .describe("Employment type: 'Full-time', 'Part-time', 'Contract', or 'Internship'."),
  workplaceType: McpAddJobInputShape.workplaceType,
  jobUrl: z.string().url().optional().describe("New direct URL to the job posting."),
  salaryRange: z
    .string()
    .optional()
    .describe("Salary range as a free-form string, e.g. '¥25k–35k·14薪' or '$120k–$150k'."),
  dueDate: z
    .string()
    .datetime({ offset: true })
    .optional()
    .describe("New application deadline as an ISO-8601 datetime string — an exact instant, never invented midnight for a calendar-day deadline."),
  // Same calendar-day carrier as add_job: only where the canonical job
  // pipeline is enabled; mutually exclusive with dueDate.
  deadlineOn: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional()
    .describe("New application deadline as a calendar date YYYY-MM-DD (the whole local day). Use instead of dueDate when the user only gives a day; never pass both."),
});

// Parsed inside execute, after the model's input has been validated — same
// deferred-transform contract as AgentAddJobParseSchema.
export const AgentUpdateJobParseSchema = AgentUpdateJobSchema.extend({
  dueDate: z
    .string()
    .datetime({ offset: true })
    .optional()
    .transform((v) => (v ? new Date(v) : undefined)),
}).superRefine((input, ctx) => {
  if (input.deadlineOn && input.dueDate) {
    ctx.addIssue({
      code: "custom",
      path: ["deadlineOn"],
      message:
        "deadlineOn and dueDate are mutually exclusive — pass deadlineOn for a day-level deadline or dueDate for an exact instant, not both.",
    });
  }
  if (!AGENT_UPDATE_JOB_FIELDS.some((field) => input[field] !== undefined)) {
    ctx.addIssue({
      code: "custom",
      message:
        "At least one field to update is required — pass only the fields that should change.",
    });
  }
});

export type AgentUpdateJobInput = z.infer<typeof AgentUpdateJobParseSchema>;

// The pipeline statuses this tool may set — the same uiStatus vocabulary the
// reads expose. 'archived' is deliberately absent: archiving stays a user
// action, and an archived job rejects writes instead of reviving silently.
export const AGENT_APPLICATION_STATUS_VALUES = [
  "applied",
  "interview",
  "offer",
  "offer-accepted",
  "offer-declined",
  "rejected",
  "expired",
] as const;

export type AgentApplicationStatus =
  (typeof AGENT_APPLICATION_STATUS_VALUES)[number];

export const AGENT_PROCESS_STEP_CATEGORY_VALUES = [
  "SCREENING",
  "ASSESSMENT",
  "INTERVIEW",
  "OFFER",
  "ONBOARDING",
  "OTHER",
] as const;

export const AgentApplicationStepSchema = z.object({
  category: z
    .enum(AGENT_PROCESS_STEP_CATEGORY_VALUES)
    .describe(
      "Kind of step: SCREENING (简历筛选/HR沟通), ASSESSMENT (笔试/测评), INTERVIEW (a numbered interview round), OFFER, ONBOARDING, OTHER.",
    ),
  label: z
    .string()
    .min(1)
    .max(120)
    .describe("The step as the user named it — e.g. '笔试', '一面', 'HR面', 'offer call'."),
  result: z
    .enum(["passed", "failed"])
    .optional()
    .describe("Outcome of this step. Omit to record the step as upcoming/scheduled."),
  scheduledAt: z
    .string()
    .datetime({ offset: true })
    .optional()
    .describe("When the step happens as an ISO-8601 datetime string, when the user gave one."),
  notes: z
    .string()
    .max(2000)
    .optional()
    .describe("Short note the user attached to this step."),
});

export const AgentUpdateApplicationStatusSchema = z
  .object({
    jobId: z
      .string()
      .optional()
      .describe(
        "Id of the job to update, as returned by list_jobs. Omit this to update the job currently open on the page.",
      ),
    status: z
      .enum(AGENT_APPLICATION_STATUS_VALUES)
      .optional()
      .describe(
        "The job's new overall application status — e.g. 'applied' after submitting, 'interview' while rounds are in progress, 'rejected' when the whole application failed, 'offer' when an offer arrived.",
      ),
    appliedDate: z
      .string()
      .datetime({ offset: true })
      .optional()
      .describe(
        "When the application was submitted as an ISO-8601 datetime string. Only meaningful together with status 'applied'; never invent a date.",
      ),
    step: AgentApplicationStepSchema.optional().describe(
      "One application process step to record — a written test, an interview round, an offer call. Re-reporting the same round updates it rather than duplicating it.",
    ),
  })
  .superRefine((input, ctx) => {
    if (input.status === undefined && input.step === undefined) {
      ctx.addIssue({
        code: "custom",
        message:
          "Pass status to advance the overall application status, or step to record one round — at least one is required.",
      });
    }
    if (input.appliedDate !== undefined && input.status !== "applied") {
      ctx.addIssue({
        code: "custom",
        path: ["appliedDate"],
        message: "appliedDate is only meaningful together with status 'applied'.",
      });
    }
  });

// Parsed inside execute — scheduledAt/appliedDate become Dates there; the
// model-facing schema above keeps them as strings.
export const AgentUpdateApplicationStatusParseSchema = z
  .object({
    jobId: z.string().optional(),
    status: z.enum(AGENT_APPLICATION_STATUS_VALUES).optional(),
    appliedDate: z
      .string()
      .datetime({ offset: true })
      .optional()
      .transform((v) => (v ? new Date(v) : undefined)),
    step: AgentApplicationStepSchema.extend({
      scheduledAt: z
        .string()
        .datetime({ offset: true })
        .optional()
        .transform((v) => (v ? new Date(v) : undefined)),
    }).optional(),
  })
  .superRefine((input, ctx) => {
    if (input.status === undefined && input.step === undefined) {
      ctx.addIssue({
        code: "custom",
        message:
          "Pass status to advance the overall application status, or step to record one round — at least one is required.",
      });
    }
    if (input.appliedDate !== undefined && input.status !== "applied") {
      ctx.addIssue({
        code: "custom",
        path: ["appliedDate"],
        message: "appliedDate is only meaningful together with status 'applied'.",
      });
    }
  });

export type AgentUpdateApplicationStatusInput = z.infer<
  typeof AgentUpdateApplicationStatusParseSchema
>;

export const AgentReadWebpageSchema = z.object({
  url: z
    .string()
    .min(1)
    .max(2000)
    .describe("The full http(s) URL, exactly as the user wrote it in this conversation. Never a URL you found yourself, guessed, or saw inside another page."),
});

export type AgentReadWebpageInput = z.infer<typeof AgentReadWebpageSchema>;

// M3 cross-session scenario search (contract 3C): keyword search over
// unarchived past conversations and saved interview debriefs.
export const AgentSearchPastConversationsSchema = z.object({
  query: z
    .string()
    .min(1)
    .max(500)
    .describe("Keywords to find — names, companies, topics or phrases from earlier conversations or interview debriefs. Two or more words widen the search."),
  scope: z
    .enum(["all", "conversations", "interview_debriefs"])
    .optional()
    .describe("Restrict hits to conversations only or saved interview debriefs only. Omit to search both."),
  jobId: z
    .string()
    .optional()
    .describe("Optional job id from list_jobs — restrict hits to conversations and debriefs related to that job."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(8)
    .optional()
    .describe("Max hits to return, 1-8. Defaults to 5."),
});

export type AgentSearchPastConversationsInput = z.infer<typeof AgentSearchPastConversationsSchema>;

// ─── EXT-NOTION ───────────────────────────────────────────────────────────
// Unknown/interrupted writes require manual reconciliation in Notion. The legacy
// verifiedNoDuplicate field is accepted but never enables retry.

export const AgentNotionSearchSchema = z.object({
  query: z.string().min(1).max(500).describe("Search keywords — a page title, a topic, or short specific terms. Notion searches pages and databases the connected workspace has shared with this integration."),
});

export type AgentNotionSearchInput = z.infer<typeof AgentNotionSearchSchema>;

export const AgentNotionReadSchema = z.object({
  target: z.string().min(1).max(2000).describe("A Notion page or database URL, or an id returned by an earlier notion_search result in this conversation. Never invent an id."),
});

export type AgentNotionReadInput = z.infer<typeof AgentNotionReadSchema>;

const notionWriteCommon = {
  verifiedNoDuplicate: z.boolean().optional().describe("Legacy compatibility flag; ignored for retry authorization. Unknown/interrupted writes remain blocked and require manual reconciliation in Notion."),
};

export const AgentNotionCreatePageSchema = z.object({
  target: z.string().max(2000).optional().describe("Optional parent — a Notion page or database URL/id the user named or an earlier tool returned. Omit to create a private page in the connected workspace."),
  targetType: z.enum(["page", "database"]).optional().describe("What target is. Required when target is a database: pages cannot be created under a database through page_id."),
  title: z.string().min(1).max(300).describe("The page title shown to the user on the approval card."),
  content: z.string().min(1).max(8000).describe("Markdown body for the new page. The approval card shows it verbatim — the user reviews exactly this text before it is sent."),
  properties: z.record(z.string(), z.unknown()).optional().describe("Optional database properties when target is a database, using the property names and value shapes notion_read showed for that database."),
  ...notionWriteCommon,
});

export type AgentNotionCreatePageInput = z.infer<
  typeof AgentNotionCreatePageSchema
>;

export const AgentNotionAppendContentSchema = z.object({
  target: z.string().min(1).max(2000).describe("The Notion page URL or id to append to — from an earlier notion_search/notion_read result or one the user named."),
  content: z.string().min(1).max(8000).describe("Markdown to append at the end of the page. The approval card shows it verbatim."),
  ...notionWriteCommon,
});

export type AgentNotionAppendContentInput = z.infer<
  typeof AgentNotionAppendContentSchema
>;

export const AgentNotionUpdateRecordSchema = z.object({
  target: z.string().min(1).max(2000).describe("The Notion database row (page) URL or id to update — from an earlier notion_search/notion_read result or one the user named."),
  properties: z.record(z.string(), z.unknown()).describe("Property updates only, using the property names and value shapes notion_read showed for the database. Read the record first; never guess a property name or format."),
  ...notionWriteCommon,
});

const notionContentEdit = z.object({
  oldText: z.string().min(1).max(8000).describe("Exact text copied from a notion_read of this page. It must match one place unless replaceAll is true."),
  newText: z.string().max(8000).describe("Replacement text. An empty string deletes oldText. To insert, keep the surrounding anchor inside newText."),
  replaceAll: z.boolean().optional().describe("Replace every exact match of oldText. Omit when the span is unique."),
});

export const AgentNotionUpdateContentSchema = z.object({
  target: z.string().min(1).max(2000).describe("The Notion page URL or id whose body to edit — from an earlier notion_search/notion_read result or one the user named."),
  edits: z.array(notionContentEdit).min(1).max(20).describe("In-place body edits applied together. This tool runs immediately and does not delete the page."),
}).superRefine((value, ctx) => {
  const total = value.edits.reduce((sum, edit) => sum + edit.oldText.length + edit.newText.length, 0);
  if (total > 8000) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "The edits together exceed 8000 characters. Split them into a later call.",
      path: ["edits"],
    });
  }
});

export type AgentNotionUpdateContentInput = z.infer<typeof AgentNotionUpdateContentSchema>;

/** One notion-delete-pages remote call. The executor slices page ids to this. */
export const NOTION_DELETE_PAGES_REMOTE_BATCH = 20;

/** One confirmation card names the whole batch. Remote calls stay at the batch above. */
export const NOTION_DELETE_PAGES_CARD_LIMIT = 100;

export const AgentNotionDeletePagesSchema = z.object({
  targets: z.array(z.string().min(1).max(2000)).min(1).max(NOTION_DELETE_PAGES_CARD_LIMIT).describe("Every page to move to Trash, in this one call. Pass the whole batch here — a second call asks the user again. Each entry is a URL or id from notion_search, notion_read, or the user. Database rows count as pages. Do not include a database itself."),
  ...notionWriteCommon,
});

export type AgentNotionDeletePagesInput = z.infer<typeof AgentNotionDeletePagesSchema>;

export type AgentNotionUpdateRecordInput = z.infer<
  typeof AgentNotionUpdateRecordSchema
>;

// ─── EXT-FEISHU ───────────────────────────────────────────────────────────
// Application-identity Feishu docs tools. Unknown/interrupted writes require
// manual reconciliation in Feishu; verifiedNoDuplicate is accepted but never
// enables retry (same contract as the Notion write tools).

export const AgentFeishuSearchDocsSchema = z.object({
  query: z.string().max(200).optional().describe("Optional name filter — matches document/folder titles the connected app can list. This is NOT full-text search: it lists resources the app owns or was granted (its space, folders and wiki spaces), then filters by name."),
  folderToken: z.string().max(200).optional().describe("Optional Feishu folder token to list inside — from the user or an earlier result."),
  wikiSpaceId: z.string().max(200).optional().describe("Optional wiki space id to list top-level nodes of — from the user or an earlier result."),
});

export type AgentFeishuSearchDocsInput = z.infer<typeof AgentFeishuSearchDocsSchema>;

export const AgentFeishuReadDocSchema = z.object({
  target: z.string().min(1).max(2000).describe("A Feishu document URL (docx or wiki) or a document token returned by feishu_search_docs earlier in this conversation. Never invent a token."),
  withBlocks: z.boolean().optional().describe("Also return the top-level block list (block ids + text preview) so a later feishu_update_content can name exact block ids."),
});

export type AgentFeishuReadDocInput = z.infer<typeof AgentFeishuReadDocSchema>;

const feishuWriteCommon = {
  verifiedNoDuplicate: z.boolean().optional().describe("Legacy compatibility flag; ignored for retry authorization. Unknown/interrupted writes remain blocked and require manual reconciliation in Feishu."),
};

export const AgentFeishuCreateDocSchema = z.object({
  title: z.string().min(1).max(300).describe("The document title shown to the user on the approval card."),
  content: z.string().max(8000).optional().describe("Optional Markdown body for the new document. The approval card shows it verbatim — the user reviews exactly this text before it is sent."),
  folderToken: z.string().max(200).optional().describe("Optional Feishu folder token to create inside — only one the user named or an earlier tool returned. Omit to create in the app's root space."),
  ...feishuWriteCommon,
});

export type AgentFeishuCreateDocInput = z.infer<typeof AgentFeishuCreateDocSchema>;

export const AgentFeishuAppendContentSchema = z.object({
  target: z.string().min(1).max(2000).describe("The Feishu docx document URL/token (or wiki node URL resolving to docx) to append to — from an earlier feishu_search_docs/feishu_read_doc result or one the user named."),
  content: z.string().min(1).max(8000).describe("Markdown to append at the end of the document. The approval card shows it verbatim."),
  ...feishuWriteCommon,
});

export type AgentFeishuAppendContentInput = z.infer<typeof AgentFeishuAppendContentSchema>;

const feishuBlockEdit = z.object({
  blockId: z.string().min(1).max(200).describe("A block_id returned by feishu_read_doc with withBlocks:true for this document. Never guess one."),
  newText: z.string().max(8000).describe("Replacement plain text for that block. An empty string clears the block's text."),
});

export const AgentFeishuUpdateContentSchema = z.object({
  target: z.string().min(1).max(2000).describe("The Feishu docx document URL/token (or wiki node URL resolving to docx) to edit — from an earlier result or one the user named."),
  edits: z.array(feishuBlockEdit).min(1).max(20).describe("In-place text replacements for explicitly named blocks. Read the document with withBlocks:true first; never guess a block id."),
  ...feishuWriteCommon,
});

export type AgentFeishuUpdateContentInput = z.infer<typeof AgentFeishuUpdateContentSchema>;
// ─── TODAY-PLAN ───────────────────────────────────────────────────────────
// The checklist is per-conversation — the tool resolves the conversation
// from the admitted request, never from model input. Items are matched by
// the title the user said; multiple matches come back as `ambiguous` for the
// model to clarify instead of guessing.

export const AgentTodayPlanReadSchema = z.object({});

export type AgentTodayPlanReadInput = z.infer<typeof AgentTodayPlanReadSchema>;

const planItemTitle = z
  .string()
  .min(1)
  .max(200)
  .describe("One checklist item title, exactly as the user said it.");

export const AgentTodayPlanSchema = z.object({
  action: z
    .enum([
      "add",
      "suggest",
      "rename",
      "complete",
      "uncomplete",
      "toggle",
      "move",
      "remove",
      "reorder",
      "carry_over",
    ])
    .describe(
      "add/suggest put new items on the list (suggest shows them on the adopt card first — use it for a proposed plan, add for items the user explicitly named). rename/complete/uncomplete/toggle/move/remove target ONE item by title. reorder sets the full order of a date. carry_over moves every overdue unfinished item into today.",
    ),
  target: z
    .enum(["today", "tomorrow"])
    .optional()
    .describe("The date to write to. Required for add/suggest/move/reorder; today is the default."),
  items: z
    .array(planItemTitle)
    .min(1)
    .max(20)
    .optional()
    .describe("For add/suggest: every new item title, in the order they should appear."),
  title: planItemTitle
    .optional()
    .describe("The one existing item this call operates on — for rename/complete/uncomplete/toggle/move/remove."),
  newTitle: planItemTitle
    .optional()
    .describe("For rename: the replacement title."),
  titles: z
    .array(planItemTitle)
    .min(1)
    .max(50)
    .optional()
    .describe("For reorder: every item on the target date, in the new order — all of them, exactly once."),
});

export type AgentTodayPlanInput = z.infer<typeof AgentTodayPlanSchema>;
