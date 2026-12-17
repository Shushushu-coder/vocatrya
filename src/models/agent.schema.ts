import { z } from "zod";
import { APP_CONSTANTS } from "@/lib/constants";
import { McpAddJobInputShape } from "@/models/mcp.schema";
import { parseDateOnly } from "@/lib/datetime/dateOnly";
import {
  DECK_CATEGORIES,
  DECK_LAYOUT_IDS,
  DECK_MAX_SLIDES,
  DECK_THEME_IDS,
  DECK_TITLE_MAX,
} from "@/lib/decks/schema";
import { DECK_SOURCE_TYPES } from "@/lib/decks/types";

// Keep agent.schema.ts dependency-light (imported across client/server/tools);
// declarativeSkills.spec.ts locks these literals to registry.ts.
const newUserMessageMetadata = z.object({
  vocatryaActiveSkill: z.object({
    skillId: z
      .enum(["career-advisor", "interview-coach", "deck-builder", "action-pilot"])
      .nullable()
      .transform((skillId) => (skillId === "action-pilot" ? null : skillId)),
  }).strict().optional(),
}).strict();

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
  metadata: newUserMessageMetadata.optional(),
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

const approvalDecisionSchema = z.object({
  approvalId: z.string().min(1),
  decision: z.boolean(),
  reason: z.string().max(2000).optional(),
  editedInput: z.record(z.string(), z.unknown()).optional(),
}).strict();

export const AgentChatRequestSchema = z.discriminatedUnion("operation", [
  z.object({ ...chatRequestBase, operation: z.literal("send"), newMessage: newUserMessage }).strict(),
  z.object({ ...chatRequestBase, operation: z.literal("regenerate"), targetMessageId: z.string().min(1), attachments: z.array(wireMediaAttachment).max(4).optional() }).strict(),
  z.object({
    ...chatRequestBase,
    operation: z.literal("approval"),
    approvalId: z.string().min(1).optional(),
    decision: z.boolean().optional(),
    reason: z.string().max(2000).optional(),
    editedInput: z.record(z.string(), z.unknown()).optional(),
    decisions: z.array(approvalDecisionSchema).min(1).max(20).optional(),
  }).strict().refine(
    (value) =>
      (typeof value.approvalId === "string" && typeof value.decision === "boolean" && !value.decisions) ||
      (!value.approvalId && value.decision === undefined && Array.isArray(value.decisions)),
    { message: "Provide either approvalId/decision or decisions" },
  ),
  // D05/D08: retry one failed step in place without re-running Step 1.
  z.object({ ...chatRequestBase, operation: z.literal("retry_step"), turnId: z.string().min(1), stepIndex: z.number().int().min(0).max(1), attachments: z.array(wireMediaAttachment).max(4).optional() }).strict(),
  // D01/D05/D08: re-answer from another role's perspective (Layer 0 explicit entry), preserving existing writes & approvals.
]);

export type AgentChatRequest = z.infer<typeof AgentChatRequestSchema>;

// Derived from the MCP RAW shape, not McpAddJobSchema: AI SDK's tool()
// uses one schema for both the JSON schema the model reads and the
// validation of what it returns, so the date transforms are deferred to
// AgentAddJobParseSchema. status keeps its z.preprocess — that is what
// keeps enum: [...] on the input side of the emitted JSON schema.
const AgentFieldEvidenceSchema = z
  .record(z.string(), z.string().min(2).max(120))
  .optional()
  .describe(
    "Required whenever passing optional factual fields (such as deadlineOn, dueDate, salaryRange, scheduledAt, remindAt): map each supplied field name to the exact verbatim phrase (2-120 chars) from the current user message, pasted text, or target job/webpage text that states it. If no source text states the fact, omit both the field and its evidence.",
  );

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
      .describe("What the job involves, in the user's own words, copied verbatim and never summarised. Always include this field when supplied. Transcribe readable job details from screenshots directly into jobDescription. Preserve them on retries. For text only, pass jobDescriptionStart + jobDescriptionEnd for a long description already written in the user's message. Include the description even if their description is only one sentence and looks nothing like a full posting, and never condense it into tags instead. If you were shown only the opening portion of a pasted posting, copy the portion you were shown. Use 'N/A' only if the user explicitly declines to give any description after being asked once."),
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
    fieldEvidence: AgentFieldEvidenceSchema,
  });

// Retry hints belong to the model-facing tool only, never to persisted job data.
export const AddJobToolSchema = AgentAddJobSchema.extend({
  retryId: z.string().max(64).optional().describe("On retry, echo the retryId from the previous error for this job only, even if correcting its title."),
  reviewedAbsent: z.array(z.enum(["jobDescription", "location", "salaryRange", "deadlineOn", "dueDate", "jobUrl"])).optional()
    .describe("Only list fields explicitly excluded by the user or confirmed absent after reviewing the posting and images. Never use for failed extraction or unverified facts."),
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

// jobId is an id list_jobs already returned for this user, or omitted so the
// server uses the page-context job. Interview rounds only exist in the
// canonical application-tracking mode; other modes report "unavailable".
export const AgentListInterviewsSchema = z.object({
  jobId: z
    .string()
    .optional()
    .describe(
      "Id of one saved job (as returned by list_jobs) to scope the interview list to. Omit it to use the job open on the current page when one is open, or to list recent interview rounds across all jobs when no job page is open.",
    ),
  limit: z
    .number()
    .int()
    .min(1)
    .max(20)
    .optional()
    .describe("Maximum number of interview rounds to return (1-20). Defaults to 10 when omitted."),
});

export type AgentListInterviewsInput = z.infer<typeof AgentListInterviewsSchema>;

export const AGENT_INTERVIEW_WRITE_ACTIONS = [
  "upsert_round",
  "save_prep",
  "save_reflection",
] as const;

export type AgentInterviewWriteAction =
  (typeof AGENT_INTERVIEW_WRITE_ACTIONS)[number];

// Aggregate interview write tool. upsert_round creates or updates one
// INTERVIEW process step on the job's application attempt (time, format,
// status); save_prep stores preparation points on the round; save_reflection
// stores the debrief text plus per-question notes. stepId values come from
// list_interviews — the model never invents them.
export const AgentInterviewWriteSchema = z.object({
  action: z
    .enum(AGENT_INTERVIEW_WRITE_ACTIONS)
    .describe(
      "upsert_round: create or update an interview round (needs jobId+label to create, or stepId to update). save_prep: store preparation points for a round (needs stepId+prepPoints). save_reflection: store the debrief for a round (needs stepId plus reflectionText, reflectionItems, or reflectionCompleted).",
    ),
  jobId: z
    .string()
    .optional()
    .describe("Job id as returned by list_jobs. Required to create a new round; may be omitted when the job is open on the current page."),
  stepId: z
    .string()
    .optional()
    .describe("Interview round id as returned by list_interviews. Required for save_prep and save_reflection; pass it to update an existing round instead of creating a new one."),
  attemptId: z
    .string()
    .optional()
    .describe("Application attempt id from list_interviews, only needed to disambiguate when a job has several attempts."),
  label: z
    .string()
    .min(1)
    .max(120)
    .optional()
    .describe("Round name such as 一面, HR 面, 二面, onsite. Required to create a new round; also used to match an existing round for idempotent upserts."),
  scheduledDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .refine((value) => parseDateOnly(value) !== null, {
      message: "scheduledDate must be a real YYYY-MM-DD calendar date",
    })
    .optional()
    .describe("Interview date in the user's own calendar, YYYY-MM-DD."),
  scheduledHour: z
    .number()
    .int()
    .min(0)
    .max(23)
    .optional()
    .describe("Interview start hour in the user's local time (0-23). Required together with scheduledDate to set a time."),
  scheduledMinute: z
    .number()
    .int()
    .min(0)
    .max(59)
    .optional()
    .describe("Interview start minute (0-59). Defaults to 0."),
  format: z
    .string()
    .max(60)
    .optional()
    .describe("Interview format such as 视频, 电话, 现场, online, onsite."),
  status: z
    .enum(["scheduled", "completed", "cancelled"])
    .optional()
    .describe("Round status. 'scheduled' is the default for new rounds; 'completed' or 'cancelled' mark the round accordingly (completed also when recording a past interview)."),
  result: z
    .string()
    .max(2000)
    .optional()
    .describe("Free-text outcome note for the round, e.g. 通过, 待定."),
  notes: z
    .string()
    .max(4000)
    .optional()
    .describe("Free-text notes on the round. Replaces the stored notes on update."),
  prepPoints: z
    .array(z.string().min(1).max(500))
    .max(30)
    .optional()
    .describe("Interview preparation bullet points for save_prep. Required for that action; when provided it replaces the stored prep list, and an empty array clears it."),
  reflectionText: z
    .string()
    .max(20000)
    .optional()
    .describe("Debrief write-up for save_reflection: conclusions, highlights, what to improve, follow-ups. When provided it replaces the stored write-up; omit it to keep the existing text."),
  reflectionTextPatch: z
    .strictObject({
      oldText: z.string().min(1).max(4000).describe("Exact verbatim span copied from the current debrief write-up. It must match exactly one place."),
      newText: z.string().max(4000).describe("Replacement for oldText. An empty string deletes the matched span."),
    })
    .optional()
    .describe("For save_reflection, preferred local edit of reflectionText. Do not rewrite unrelated paragraphs; pass this instead of reflectionText when changing only part of the debrief."),
  reflectionItems: z
    .array(
      z.object({
        questionText: z.string().min(1).max(2000),
        answerNotes: z.string().max(4000).optional(),
      }),
    )
    .max(50)
    .optional()
    .describe("Per-question debrief notes for save_reflection. When provided it replaces the stored item list; omit it to keep existing items, or pass an empty array to clear them."),
  reflectionCompleted: z
    .boolean()
    .optional()
    .describe("For save_reflection: true marks the debrief finished, false unmarks it, omitted keeps the current mark."),
  fieldEvidence: AgentFieldEvidenceSchema,
});

export type AgentInterviewWriteInput = z.infer<typeof AgentInterviewWriteSchema>;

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
    .nullable()
    .optional()
    .describe("New location — city, province/state, country, or 'Remote'. No street address. Pass null or empty string to clear the current value."),
  source: z
    .string()
    .nullable()
    .optional()
    .describe("New source — job board or site the listing came from, e.g. 'LinkedIn', 'company website'. Pass null or empty string to clear the current value."),
  jobType: z
    .string()
    .optional()
    .describe("Employment type: 'Full-time', 'Part-time', 'Contract', or 'Internship'."),
  workplaceType: McpAddJobInputShape.workplaceType,
  // DEFECT-EDIT-CLEAR-CONSTRAINED: empty string and null are explicit-clear
  // signals. The url() check is applied only when a non-empty string is given.
  jobUrl: z.union([z.string().url(), z.literal(""), z.null()]).optional().describe("New direct URL to the job posting. Pass null or empty string to clear the current URL."),
  salaryRange: z
    .string()
    .nullable()
    .optional()
    .describe("Salary range as a free-form string, e.g. '¥25k–35k·14薪' or '$120k–$150k'. Pass null or empty string to clear the current value."),
  dueDate: z
    .string()
    .datetime({ offset: true })
    .optional()
    .describe("New application deadline as an ISO-8601 datetime string — an exact instant, never invented midnight for a calendar-day deadline."),
  // DEFECT-EDIT-CLEAR-CONSTRAINED: null/empty explicitly clears the deadline.
  // The regex check is applied only when a non-empty string is given.
  deadlineOn: z
    .union([z.string().regex(/^\d{4}-\d{2}-\d{2}$/), z.literal(""), z.null()])
    .optional()
    .describe("New application deadline as a calendar date YYYY-MM-DD (the whole local day). Pass null or empty string to clear the deadline. Use instead of dueDate when the user only gives a day; never pass both."),
  fieldEvidence: AgentFieldEvidenceSchema,
});

// Parsed inside execute, after the model's input has been validated — same
// deferred-transform contract as AgentAddJobParseSchema. Empty strings are
// normalized to null here so every downstream executor sees exactly one
// explicit-clear spelling (DEFECT-EDIT-CLEAR-CONSTRAINED).
export const AgentUpdateJobParseSchema = AgentUpdateJobSchema.extend({
  // DEFECT-EDIT-CLEAR-CONSTRAINED: empty string and null are explicit-clear
  // signals. The url() check is applied only when a non-empty string is given.
  // The literal("") in the union is required so zod accepts "" before transform.
  jobUrl: z.union([z.string().url(), z.literal(""), z.null()]).optional()
    .transform((v) => (v === "" ? null : v))
    .describe("New direct URL to the job posting. Pass null or empty string to clear the current URL."),
  salaryRange: z
    .string()
    .nullable()
    .optional()
    .transform((v) => (v === "" ? null : v))
    .describe("Salary range as a free-form string, e.g. '¥25k–35k·14薪' or '$120k–$150k'. Pass null or empty string to clear the current value."),
  dueDate: z
    .string()
    .datetime({ offset: true })
    .nullable()
    .optional()
    .transform((v) => (v === undefined ? undefined : v ? new Date(v) : null)),
  // DEFECT-EDIT-CLEAR-CONSTRAINED: null/empty explicitly clears the deadline.
  // literal("") is in the union so zod accepts "" before the transform normalizes it.
  deadlineOn: z
    .union([z.string().regex(/^\d{4}-\d{2}-\d{2}$/), z.literal(""), z.null()])
    .optional()
    .transform((v) => (v === "" ? null : v))
    .describe("New application deadline as a calendar date YYYY-MM-DD (the whole local day). Pass null or empty string to clear the deadline. Use instead of dueDate when the user only gives a day; never pass both."),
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

// ─── QUESTIONS ───────────────────────────────────────────────────────────
// list_questions folds search, folder filtering, and full-answer reads into one
// read tool over the user's own bank. Soft-deleted and inactive rows never
// surface — the archive invariance contract applies to question reads exactly
// as it does to jobs.
export const AgentListQuestionsSchema = z.object({
  query: z
    .string()
    .max(200)
    .optional()
    .describe(
      "Optional text search over question text, reference answers, and folder names. Omit it, or pass an empty string, for no text filter.",
    ),
  tag: z
    .string()
    .max(60)
    .optional()
    .describe(
      "Optional tag label restricting results to questions carrying that tag, written as the user wrote it. Matching is exact on the normalized tag name; an unknown label returns a tag_not_found result listing the available tags.",
    ),
  folder: z
    .string()
    .max(80)
    .optional()
    .describe(
      "Optional folder name restricting results to questions in that folder (or 'uncategorized' / '未归类' for unfiled questions). Matching is exact on the normalized folder name; an unknown name returns a folder_not_found result listing availableFolders.",
    ),
  questionIds: z
    .array(z.string().min(1))
    .min(1)
    .max(10)
    .optional()
    .describe(
      "Optional list of 1-10 question ids (as returned by a previous list_questions call) to fetch specific questions with their full answers.",
    ),
  includeAnswers: z
    .boolean()
    .optional()
    .describe(
      "Set true to include full plain-text reference answers (bounded) instead of only 200-char answerPreview snippets. Defaults to true when questionIds is passed, false otherwise. Always set true before analyzing, reviewing, or improving the user's answers.",
    ),
  limit: z
    .number()
    .int()
    .min(1)
    .max(40)
    .optional()
    .describe("Maximum number of questions to return (1-40). Defaults to 20 when omitted."),
  offset: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe("Zero-based number of matching questions to skip."),
});

export type AgentListQuestionsInput = z.infer<typeof AgentListQuestionsSchema>;

// query_workspace_sql takes exactly one flat SQL string. Ownership is bound
// server-side; userId, raw table names, bind parameters, multiple statements,
// writes and DDL are rejected by the workspace SQL validator before SQLite.
export const AgentQueryWorkspaceSqlSchema = z.object({
  sql: z
    .string()
    .min(1)
    .max(4000)
    .describe(
      "One read-only SELECT or WITH ... SELECT query over only these virtual views: v_active_jobs, v_interviews, v_questions, v_tasks, v_resumes. Do not use raw table names, userId, semicolons, comments, bind parameters, PRAGMA, ATTACH, writes, or DDL. Results are limited to 50 rows and 16KB.",
    ),
});

export type AgentQueryWorkspaceSqlInput = z.infer<typeof AgentQueryWorkspaceSqlSchema>;

const questionAnswerField = z
  .string()
  .max(APP_CONSTANTS.MAX_QUESTION_ANSWER_LENGTH)
  .refine(
    (v) => v.length === 0 || v.length >= APP_CONSTANTS.MIN_QUESTION_ANSWER_LENGTH,
    {
      message: `answer must be at least ${APP_CONSTANTS.MIN_QUESTION_ANSWER_LENGTH} characters, or empty`,
    },
  );

const questionTagsField = z
  .array(z.string().min(1).max(60))
  .max(APP_CONSTANTS.MAX_JOB_TAGS)
  .describe("Skill/topic tag labels — matched to the user's existing tags, or created when new.");

export const AgentQuestionsWriteItemSchema = z.object({
  question: z
    .string()
    .trim()
    .min(APP_CONSTANTS.MIN_QUESTION_LENGTH)
    .max(APP_CONSTANTS.MAX_QUESTION_LENGTH)
    .describe("The interview question text, in the user's wording."),
  answer: questionAnswerField
    .optional()
    .describe("Optional reference answer or preparation notes in markdown. Omit when the user only named the question."),
  tags: questionTagsField.optional(),
});

// One aggregated write surface for the question bank. create is batch-native:
// a "split this interview transcript into questions" request is ONE call with
// the whole items array — never N calls — and duplicate question texts are
// reported per item rather than re-created. update targets a questionId that
// list_questions already returned; every omitted field keeps its current
// value.
export const AgentQuestionsWriteSchema = z.object({
  action: z
    .enum(["create", "update"])
    .describe("'create' adds one or more new questions; 'update' edits one existing question's text, answer or tags."),
  items: z
    .array(AgentQuestionsWriteItemSchema)
    .min(1)
    .max(20)
    .optional()
    .describe("Required for action='create'. The whole batch in one array — never split it into separate calls."),
  questionId: z
    .string()
    .min(1)
    .optional()
    .describe("Required for action='update': the id of the question to change, as returned by list_questions. Never invent an id."),
  question: z
    .string()
    .trim()
    .min(APP_CONSTANTS.MIN_QUESTION_LENGTH)
    .max(APP_CONSTANTS.MAX_QUESTION_LENGTH)
    .optional()
    .describe("For action='update': replacement question text. Omit to keep the current text."),
  answer: questionAnswerField
    .optional()
    .describe("For action='update': replacement reference answer in markdown — an empty string clears the answer. Omit to keep the current answer."),
  tags: questionTagsField
    .optional()
    .describe("For action='update': the complete replacement tag list — pass [] to clear all tags. Omit to keep current tags."),
});

export type AgentQuestionsWriteInput = z.infer<typeof AgentQuestionsWriteSchema>;

// §4.5 hot-path long-term memory write. Content remains constrained by the
// deterministic memory red lines server-side; the schema only bounds shape.
export const AgentUserMemorySchema = z.strictObject({
  action: z.enum(["upsert", "delete"]),
  category: z.enum([
    "career_goal",
    "industry_preference",
    "resume_interview_style",
    "collaboration_habit",
  ]),
  key: z.string().min(1).max(40),
  content: z.string().min(1).max(240).optional(),
}).superRefine((value, ctx) => {
  if (value.action === "upsert" && !value.content?.trim()) {
    ctx.addIssue({ code: "custom", path: ["content"], message: "content is required for upsert" });
  }
});
export type AgentUserMemoryInput = z.infer<typeof AgentUserMemorySchema>;

// P1/P2 business tools: aggregated writes keep the MCP tool surface bounded.
export const AgentListTasksSchema = z.strictObject({
  query: z.string().max(200).optional(),
  statuses: z.array(z.string().max(40)).max(8).optional(),
  limit: z.number().int().min(1).max(50).optional(),
  offset: z.number().int().min(0).optional(),
});
export type AgentListTasksInput = z.infer<typeof AgentListTasksSchema>;
export const AgentTaskWriteSchema = z.strictObject({
  action: z.enum(["create", "update", "complete", "cancel"]),
  taskId: z.string().min(1).optional(),
  title: z.string().min(1).max(300).optional(),
  description: z.string().max(4000).nullable().optional(),
  status: z.string().min(1).max(40).optional(),
  priority: z.number().int().min(1).max(9).optional(),
  percentComplete: z.number().int().min(0).max(100).optional(),
  dueOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  fieldEvidence: AgentFieldEvidenceSchema,
});
export type AgentTaskWriteInput = z.infer<typeof AgentTaskWriteSchema>;
export const AgentListJobNotesSchema = z.strictObject({ jobId: z.string().min(1).optional(), limit: z.number().int().min(1).max(50).optional() });
export type AgentListJobNotesInput = z.infer<typeof AgentListJobNotesSchema>;
export const AgentJobNoteWriteSchema = z.strictObject({
  action: z.enum(["add", "update"]), jobId: z.string().min(1).optional(), noteId: z.string().min(1).optional(), content: z.string().min(1).max(4000).optional(),
  oldText: z.string().min(1).max(4000).optional().describe("For action='update', exact text copied from the current note. It must match exactly one place; use with newText for a local edit instead of rewriting the whole note."),
  newText: z.string().max(4000).optional().describe("Replacement for oldText. An empty string deletes the matched span."),
}).superRefine((value, ctx) => {
  const patch = value.oldText !== undefined || value.newText !== undefined;
  if (patch && (value.oldText === undefined || value.newText === undefined)) {
    ctx.addIssue({ code: "custom", path: ["oldText"], message: "oldText and newText must be provided together." });
  }
  if (patch && value.action !== "update") {
    ctx.addIssue({ code: "custom", path: ["oldText"], message: "oldText/newText local patches are only valid for action='update'." });
  }
  if (patch && value.content !== undefined) {
    ctx.addIssue({ code: "custom", path: ["content"], message: "Pass either content for a full replacement or oldText/newText for a local patch, not both." });
  }
  if (!patch && value.content === undefined) {
    ctx.addIssue({ code: "custom", path: ["content"], message: "content is required unless oldText/newText is provided for action='update'." });
  }
});
export type AgentJobNoteWriteInput = z.infer<typeof AgentJobNoteWriteSchema>;
export const AgentListRemindersSchema = z.strictObject({
  status: z.enum(["PENDING", "FIRED", "CANCELLED", "EXPIRED"]).optional(), limit: z.number().int().min(1).max(50).optional(), offset: z.number().int().min(0).optional(),
});
export type AgentListRemindersInput = z.infer<typeof AgentListRemindersSchema>;
export const AgentReminderWriteSchema = z.strictObject({
  action: z.enum(["create", "cancel"]), reminderId: z.string().min(1).optional(), title: z.string().min(1).max(300).optional(), body: z.string().max(1000).optional(), remindAt: z.string().min(1).optional(), jobId: z.string().min(1).optional(), fieldEvidence: AgentFieldEvidenceSchema,
});
export type AgentReminderWriteInput = z.infer<typeof AgentReminderWriteSchema>;
export const AgentListContactsSchema = z.strictObject({ query: z.string().max(200).optional(), limit: z.number().int().min(1).max(50).optional(), offset: z.number().int().min(0).optional() });
export type AgentListContactsInput = z.infer<typeof AgentListContactsSchema>;
export const AgentSaveContactSchema = z.strictObject({
  contactId: z.string().min(1).optional(), name: z.string().min(1).max(200).optional(), title: z.string().max(200).nullable().optional(), email: z.string().max(320).nullable().optional(), phone: z.string().max(80).nullable().optional(), linkedinUrl: z.string().max(1000).nullable().optional(), companyName: z.string().max(200).nullable().optional(), relationship: z.string().max(200).nullable().optional(), notes: z.string().max(2000).nullable().optional(),
});
export type AgentSaveContactInput = z.infer<typeof AgentSaveContactSchema>;
export const AgentGetApplicationProfileSchema = z.strictObject({ includeMaterials: z.boolean().optional() });
export type AgentGetApplicationProfileInput = z.infer<typeof AgentGetApplicationProfileSchema>;
export const AgentUpdateApplicationProfileSchema = z.strictObject({
  section: z.enum(["candidate_profile", "job_search_preference", "material"]),
  fullName: z.string().nullable().optional(), email: z.string().nullable().optional(), phone: z.string().nullable().optional(), address: z.string().nullable().optional(), gender: z.string().nullable().optional(), birthDate: z.string().nullable().optional(), ethnicity: z.string().nullable().optional(), politicalStatus: z.string().nullable().optional(), nativePlace: z.string().nullable().optional(), householdRegistration: z.string().nullable().optional(), graduationCohort: z.string().nullable().optional(), countryOrRegion: z.string().nullable().optional(), wechatId: z.string().nullable().optional(), qqNumber: z.string().nullable().optional(), currentCity: z.string().nullable().optional(), homeCity: z.string().nullable().optional(), homeAddress: z.string().nullable().optional(), phoneCountryCode: z.string().nullable().optional(), linksData: z.string().nullable().optional(),
  targetRoles: z.string().nullable().optional(), preferredCities: z.string().nullable().optional(), preferredIndustries: z.string().nullable().optional(), recruitmentTypes: z.string().nullable().optional(), availability: z.string().nullable().optional(), hardConstraints: z.string().nullable().optional(), softPreferences: z.string().nullable().optional(),
  materialId: z.string().min(1).optional(), type: z.string().min(1).optional(), title: z.string().min(1).optional(), startDate: z.string().nullable().optional(), endDate: z.string().nullable().optional(), isCurrent: z.boolean().optional(), notes: z.string().nullable().optional(), detailJson: z.string().optional(),
});
export type AgentUpdateApplicationProfileInput = z.infer<typeof AgentUpdateApplicationProfileSchema>;
export const AgentListResumeVariantsSchema = z.strictObject({ includeArchived: z.boolean().optional(), limit: z.number().int().min(1).max(50).optional(), variantId: z.string().min(1).optional(), includeContent: z.boolean().optional() });
export type AgentListResumeVariantsInput = z.infer<typeof AgentListResumeVariantsSchema>;
export const AgentResumeVariantWriteSchema = z.strictObject({
  action: z.enum(["create", "rename", "set_target_job", "update_header", "create_section", "update_section", "create_item", "update_item", "create_expression", "update_expression"]),
  variantId: z.string().min(1).optional(),
  versionId: z.string().min(1).optional(),
  sectionId: z.string().min(1).optional(),
  itemId: z.string().min(1).optional(),
  expressionId: z.string().min(1).optional(),
  name: z.string().min(1).max(200).optional(),
  targetJobId: z.string().min(1).nullable().optional(),
  fullName: z.string().max(200).nullable().optional(), headline: z.string().max(300).nullable().optional(), email: z.string().max(320).nullable().optional(), phone: z.string().max(80).nullable().optional(), address: z.string().max(300).nullable().optional(), linksJson: z.string().max(4000).optional(),
  title: z.string().min(1).max(200).optional(),
  systemKind: z.enum(["SUMMARY", "EXPERIENCE", "EDUCATION", "SKILLS", "PROJECTS", "CUSTOM"]).nullable().optional(),
  itemKind: z.enum(["SUMMARY", "EXPERIENCE", "EDUCATION", "EMPLOYMENT", "INTERNSHIP", "PROJECT", "RESEARCH", "PUBLICATION", "COMPETITION", "CAMPUS_ACTIVITY", "AWARD", "SKILL", "CERTIFICATION", "CUSTOM", "MANUAL"]).optional(),
  careerMaterialItemId: z.string().min(1).nullable().optional(),
  content: z.string().min(1).max(4000).optional(),
  kind: z.enum(["BODY", "BULLET", "HEADLINE"]).optional(),
});
export type AgentResumeVariantWriteInput = z.infer<typeof AgentResumeVariantWriteSchema>;
export const AgentGetJobSearchMetricsSchema = z.strictObject({ windowDays: z.union([z.literal(7), z.literal(30), z.literal(90), z.literal(365)]).optional() });
export type AgentGetJobSearchMetricsInput = z.infer<typeof AgentGetJobSearchMetricsSchema>;
export const AgentListAutomationsSchema = z.strictObject({ status: z.enum(["active", "paused", "error"]).optional(), limit: z.number().int().min(1).max(50).optional(), offset: z.number().int().min(0).optional() });
export type AgentListAutomationsInput = z.infer<typeof AgentListAutomationsSchema>;
export const AgentAutomationWriteSchema = z.strictObject({
  action: z.enum(["save", "toggle"]), automationId: z.string().min(1).optional(), active: z.boolean().optional(), name: z.string().min(1).max(200).optional(), jobBoard: z.string().min(1).max(100).optional(), keywords: z.string().max(500).optional(), location: z.string().max(200).optional(), resumeId: z.string().min(1).optional(), matchThreshold: z.number().int().min(0).max(100).optional(), scheduleHour: z.number().int().min(0).max(23).optional(),
});
export type AgentAutomationWriteInput = z.infer<typeof AgentAutomationWriteSchema>;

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

// DECK-STUDIO-S3: presentation-deck read/write wire shapes. The slide payloads
// deliberately stay permissive at the wire level — full 5-layout structural
// validation runs application-side so a malformed draft comes back as a
// readable validationError the model can repair in the same turn instead of a
// low-level tool-input rejection or a waste approval card.
export const AgentListDecksSchema = z.strictObject({
  query: z.string().max(200).optional(),
  category: z.enum(DECK_CATEGORIES).optional(),
  limit: z.number().int().min(1).max(30).optional(),
  offset: z.number().int().min(0).optional(),
});
export type AgentListDecksInput = z.infer<typeof AgentListDecksSchema>;

export const AgentGetDeckSchema = z.strictObject({
  deckId: z.string().min(1).max(120),
});
export type AgentGetDeckInput = z.infer<typeof AgentGetDeckSchema>;

export const AgentDeckWriteSchema = z.strictObject({
  action: z
    .enum(["create", "update"])
    .describe("'create' adds a new deck; 'update' edits one existing active deck's metadata, one slide, or its whole slide structure."),
  title: z
    .string()
    .trim()
    .min(1)
    .max(DECK_TITLE_MAX)
    .optional()
    .describe("Required for action='create': the deck title. For action='update': replacement title — omit to keep the current one."),
  category: z
    .enum(DECK_CATEGORIES)
    .optional()
    .describe("Required for action='create': PROJECT (project narrative), SOP (process playbook), or RETRO (lessons-learned review). For action='update': replacement category."),
  themeId: z
    .enum(DECK_THEME_IDS)
    .optional()
    .describe("Required for action='create': one of the 4 built-in business themes. For action='update': replacement theme."),
  layout: z
    .enum(DECK_LAYOUT_IDS)
    .optional()
    .describe("Only for action='create' when slides is omitted: the layout of the initial empty slide (default star_overview). Ignored when slides is provided."),
  slides: z
    .array(z.unknown())
    .min(1)
    .max(DECK_MAX_SLIDES)
    .optional()
    .describe("Full slide array. For action='create': the complete initial deck (1-30 slides). For action='update': the complete replacement structure — use get_deck first and edit the returned array; cannot be combined with slideId/slide."),
  sourceType: z
    .enum(DECK_SOURCE_TYPES)
    .optional()
    .describe("Only for action='create': optional weak reference back to the source record. Must be passed together with sourceId; the source must exist, belong to the user, and be active/unarchived."),
  sourceId: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .optional()
    .describe("Only for action='create': the source record id paired with sourceType. Never invent an id."),
  deckId: z
    .string()
    .min(1)
    .max(120)
    .optional()
    .describe("Required for action='update': the id of the deck to change, as returned by list_decks or get_deck. Never invent an id. Archived decks cannot be written."),
  slideId: z
    .string()
    .min(1)
    .max(80)
    .optional()
    .describe("For action='update' single-slide edits: the id of the slide to replace, as returned by get_deck. Must be passed together with slide, and cannot be combined with slides."),
  slide: z
    .unknown()
    .optional()
    .describe("For action='update' single-slide edits: the complete replacement slide object (one of the 5 layouts, including speakerNotes/defenseNotes). The server binds it to slideId. Must be passed together with slideId."),
});
export type AgentDeckWriteInput = z.infer<typeof AgentDeckWriteSchema>;
