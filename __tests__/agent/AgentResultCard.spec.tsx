import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const sendMessage = vi.fn();
const transferToRole = vi.fn();
let activeRole: string = "pilot";
vi.mock("@/components/agent/AgentChatProvider", () => ({
  useAgentChat: () => ({ sendMessage, transferToRole, activeRole }),
}));

import { AgentResultCard } from "@/components/agent/AgentResultCard";

const resultPart = (output: unknown, state = "output-available") =>
  ({
    type: "tool-add_job",
    toolCallId: "c1",
    state,
    input: { company: "Acme", jobTitle: "Engineer" },
    output,
  }) as any;

const outputPart = (toolName: string, output: unknown) =>
  ({
    type: `tool-${toolName}`,
    toolCallId: "c1",
    state: "output-available",
    input: {},
    output,
  }) as any;

describe("AgentResultCard read_webpage", () => {
  it("renders a compact card with title, final link, fetch time and truncation", () => {
    render(
      <AgentResultCard
        part={outputPart("read_webpage", {
          ok: true,
          url: "https://a.com/x",
          finalUrl: "https://a.com/y",
          title: "高级前端工程师",
          fetchedAt: "2026-11-19T00:00:00.000Z",
          truncated: true,
          content: "SECRET PAGE BODY",
        })}
      />,
    );
    expect(screen.getByText("高级前端工程师")).toBeInTheDocument();
    expect(screen.getByRole("link")).toHaveAttribute("href", "https://a.com/y");
    expect(screen.queryByText(/SECRET PAGE BODY/)).toBeNull();
    expect(screen.getByText(/truncated|截断/i)).toBeInTheDocument();
  });
  it("shows the failure code", () => {
    render(<AgentResultCard part={outputPart("read_webpage", { ok: false, code: "URL_NOT_USER_SUPPLIED" })} />);
    expect(screen.getByText(/URL_NOT_USER_SUPPLIED/)).toBeInTheDocument();
  });
});

describe("AgentResultCard", () => {
  it("names the created job, links to it, and reports the description", () => {
    render(
      <AgentResultCard
        part={resultPart({
          created: true,
          jobId: "job-123",
          resolutions: [
            { id: "c", label: "Acme", created: true },
            { id: "t", label: "Engineer", created: false },
          ],
          descriptionSource: "pasted",
          descriptionChars: 6200,
          descriptionCompleteness: "full",
        })}
      />,
    );
    expect(screen.getByText(/Engineer/)).toBeInTheDocument();
    expect(screen.getByRole("link")).toHaveAttribute(
      "href",
      expect.stringContaining("job-123"),
    );
    expect(screen.getByText(/6200|6,200/)).toBeInTheDocument();
    expect(screen.getByText(/full/i)).toBeInTheDocument();
  });

  it("shows the one-click undo affordance on a low-risk optimistic write receipt", () => {
    render(
      <AgentResultCard
        part={resultPart({
          created: true,
          jobId: "job-undo",
          resolutions: [],
          undo: {
            version: 1,
            toolName: "add_job",
            action: "create",
            status: "available",
            entityKind: "job",
            entityId: "job-undo",
          },
        })}
      />,
    );
    expect(screen.getByRole("button", { name: "Undo" })).toBeInTheDocument();
    expect(screen.getByText(/Applied immediately/)).toBeInTheDocument();
  });

  it("renders a user_memory receipt with its one-click undo affordance", () => {
    render(
      <AgentResultCard
        part={outputPart("user_memory", {
          status: "written",
          action: "upsert",
          saved: true,
          deleted: false,
          created: true,
          memoryId: "mem-1",
          category: "career_goal",
          key: "target_cities",
          content: "Prefer remote backend roles in Shanghai.",
          source: "AI_EXTRACTED",
          undo: {
            version: 1,
            toolName: "user_memory",
            action: "upsert",
            status: "available",
            entityKind: "user_memory",
            entityId: "mem-1",
            category: "career_goal",
            key: "target_cities",
            content: "Prefer remote backend roles in Shanghai.",
            source: "AI_EXTRACTED",
            created: true,
          },
        })}
      />,
    );
    expect(screen.getByText("Memory saved")).toBeInTheDocument();
    expect(screen.getByText("Prefer remote backend roles in Shanghai.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Undo" })).toBeInTheDocument();
  });

  it("names entities it newly created, not ones it matched", () => {
    render(
      <AgentResultCard
        part={resultPart({
          created: true,
          jobId: "job-1",
          resolutions: [
            { id: "c", label: "Acme", created: true },
            { id: "t", label: "Engineer", created: false },
          ],
        })}
      />,
    );
    expect(screen.getByText(/new/i).textContent).toContain("Acme");
    expect(screen.getByText(/new/i).textContent).not.toContain("Engineer");
  });

  it("reports a duplicate and says no second job was created", () => {
    render(
      <AgentResultCard
        part={resultPart({
          created: false,
          resolutions: [],
          duplicateOf: { id: "job-9", title: "Engineer", company: "Acme" },
        })}
      />,
    );
    expect(screen.getByText(/no second job/i)).toBeInTheDocument();
    expect(screen.getByRole("link")).toHaveAttribute(
      "href",
      expect.stringContaining("job-9"),
    );
  });

  it("never leaks the helper's agent-facing guidance or a raw job id into the copy", () => {
    const { container } = render(
      <AgentResultCard
        part={resultPart({
          created: false,
          resolutions: [],
          duplicateOf: {
            id: "b7f1c2de-0000-4444-8888-abcdefabcdef",
            title: "Engineer",
            company: "Acme",
          },
        })}
      />,
    );
    const text = container.textContent ?? "";
    expect(text).not.toContain("update_job");
    expect(text).not.toContain("allowDuplicate");
    expect(text).not.toContain("b7f1c2de-0000-4444-8888-abcdefabcdef");
  });

  it("renders the validation branch", () => {
    render(
      <AgentResultCard
        part={resultPart({
          created: false,
          resolutions: [],
          validationError: "dueDate: invalid datetime",
        })}
      />,
    );
    expect(screen.getByText(/dueDate/)).toBeInTheDocument();
  });

  it("renders a declined branch for output-denied", () => {
    render(<AgentResultCard part={resultPart(undefined, "output-denied")} />);
    expect(screen.getByText(/cancel|declin/i)).toBeInTheDocument();
  });

  it("renders a failed branch for output-error", () => {
    render(
      <AgentResultCard
        part={
          { ...resultPart(undefined, "output-error"), errorText: "boom" } as any
        }
      />,
    );
    expect(screen.getByText(/not added/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /retry/i })).toBeInTheDocument();
  });

  const getResumePart = (output: unknown) => ({
    type: "tool-get_resume",
    toolCallId: "c2",
    state: "output-available",
    input: {},
    output,
  });

  it("names the resume it read without dumping the text", () => {
    render(
      <AgentResultCard
        part={
          getResumePart({
            status: "ok",
            resumeId: "r1",
            title: "Senior Engineer Resume",
            resumeText: "SECRET RESUME BODY",
            chars: 18,
            truncated: false,
            source: "default",
          }) as any
        }
      />,
    );
    expect(screen.getByText(/Senior Engineer Resume/)).toBeInTheDocument();
    expect(screen.queryByText(/SECRET RESUME BODY/)).not.toBeInTheDocument();
  });

  it("offers a picker when the resume is ambiguous", () => {
    render(
      <AgentResultCard
        part={
          getResumePart({
            status: "needs_selection",
            resumes: [
              { id: "r1", title: "Engineer Resume" },
              { id: "r2", title: "PM Resume" },
            ],
          }) as any
        }
      />,
    );
    expect(screen.getByLabelText("Select a resume")).toBeInTheDocument();
  });

  it("says so when there are no resumes rather than inventing one", () => {
    render(<AgentResultCard part={getResumePart({ status: "no_resumes" }) as any} />);
    expect(screen.getByText(/don't have any resumes/i)).toBeInTheDocument();
  });

  it("renders the score card and the review body from a review result", () => {
    render(
      <AgentResultCard
        part={
          {
            type: "tool-review_resume",
            toolCallId: "c9",
            state: "output-available",
            input: {},
            output: {
              status: "ok",
              resumeId: "r1",
              title: "Senior Engineer Resume",
              scores: { overall: 78, impact: 72, clarity: 81, atsCompatibility: 69 },
              body: "## Summary\n\nSolid resume.",
              saved: true,
            },
          } as any
        }
      />,
    );
    expect(screen.getByText("Impact")).toBeInTheDocument();
    expect(screen.getByText("72")).toBeInTheDocument();
    expect(screen.queryByText(/could not be saved/i)).not.toBeInTheDocument();
  });

  // On screen either way; silently unsaved is the bad outcome.
  it("says so when the review could not be saved", () => {
    render(
      <AgentResultCard
        part={
          {
            type: "tool-review_resume",
            toolCallId: "c9",
            state: "output-available",
            input: {},
            output: {
              status: "ok",
              resumeId: "r1",
              title: "Senior Engineer Resume",
              scores: { overall: 78, impact: 72, clarity: 81, atsCompatibility: 69 },
              body: "## Summary",
              saved: false,
              saveError: "Database is locked.",
            },
          } as any
        }
      />,
    );
    expect(screen.getByText(/not saved/i)).toBeInTheDocument();
    expect(screen.getByText(/database is locked/i)).toBeInTheDocument();
  });

  it("reports a failed review generation without a score card", () => {
    render(
      <AgentResultCard
        part={
          {
            type: "tool-review_resume",
            toolCallId: "c9",
            state: "output-available",
            input: {},
            output: {
              status: "generation_failed",
              title: "Senior Engineer Resume",
              reason: "The review could not be generated. Try again in a moment.",
            },
          } as any
        }
      />,
    );
    expect(screen.queryByText("Impact")).not.toBeInTheDocument();
    expect(screen.getByText(/could not be generated/i)).toBeInTheDocument();
  });

  it("renders the match score, recommendation and body from the tool output", () => {
    render(
      <AgentResultCard
        part={outputPart("match_job", {
          status: "ok",
          jobId: "job-1",
          jobTitle: "Senior Backend Engineer",
          company: "Northwind Cloud",
          resumeId: "r9",
          resumeTitle: "Senior Engineer Resume",
          scores: { matchScore: 72, recommendation: "good match" },
          body: "## Summary\n\nStrong backend overlap.",
          saved: true,
        })}
      />,
    );
    expect(screen.getByText(/good match/i)).toBeInTheDocument();
    expect(screen.getByText(/Strong backend overlap/i)).toBeInTheDocument();
  });

  it("tells the user to open a job when there is none in context", () => {
    render(<AgentResultCard part={outputPart("match_job", { status: "no_job" })} />);
    expect(screen.getByText(/open the job/i)).toBeInTheDocument();
  });

  it("reports a match save failure instead of hiding it", () => {
    render(
      <AgentResultCard
        part={outputPart("match_job", {
          status: "ok",
          jobId: "job-1",
          jobTitle: "Senior Backend Engineer",
          company: "Northwind Cloud",
          resumeId: "r9",
          resumeTitle: "Senior Engineer Resume",
          scores: { matchScore: 72, recommendation: "good match" },
          body: "## Summary",
          saved: false,
          saveError: "Database is locked.",
        })}
      />,
    );
    expect(screen.getByText(/Database is locked/i)).toBeInTheDocument();
  });

  it("renders the letter and where it was saved", () => {
    render(
      <AgentResultCard
        part={outputPart("generate_cover_letter", {
          status: "ok",
          jobId: "job-1",
          jobTitle: "Senior Backend Engineer",
          company: "Northwind Cloud",
          resumeId: "r9",
          resumeTitle: "Senior Engineer Resume",
          body: "Dear Hiring Manager,\n\nI am writing to apply.",
          coverLetterId: "cl-1",
          coverLetterTitle: "Senior Backend Engineer - Northwind Cloud",
          saved: true,
        })}
      />,
    );
    expect(screen.getByText(/Dear Hiring Manager/i)).toBeInTheDocument();
    expect(
      screen.getByText(/Senior Backend Engineer - Northwind Cloud/i),
    ).toBeInTheDocument();
  });

  it("tells the user to open a job when a letter has none in context", () => {
    render(
      <AgentResultCard
        part={outputPart("generate_cover_letter", { status: "no_job" })}
      />,
    );
    expect(screen.getByText(/open the job/i)).toBeInTheDocument();
  });

  it("explains a title-only job instead of failing silently", () => {
    render(
      <AgentResultCard
        part={outputPart("generate_cover_letter", {
          status: "no_description",
          jobTitle: "Senior Backend Engineer",
        })}
      />,
    );
    expect(screen.getByText(/description/i)).toBeInTheDocument();
  });

  it("still shows the letter when the save failed", () => {
    render(
      <AgentResultCard
        part={outputPart("generate_cover_letter", {
          status: "ok",
          jobId: "job-1",
          jobTitle: "Senior Backend Engineer",
          company: "Northwind Cloud",
          resumeId: "r9",
          resumeTitle: "Senior Engineer Resume",
          body: "Dear Hiring Manager,",
          saved: false,
          saveError: "Database is locked.",
        })}
      />,
    );
    expect(screen.getByText(/Dear Hiring Manager/i)).toBeInTheDocument();
    expect(screen.getByText(/Database is locked/i)).toBeInTheDocument();
  });

  // VOCA-S3: historical suggest_role outputs render read-only context without
  // the retired sibling role-transfer button.
  it("renders historical suggest_role output read-only without a transfer button", () => {
    activeRole = "pilot";
    render(
      <AgentResultCard
        part={outputPart("suggest_role", {
          role: "insight",
          question: "帮我分析这份简历和岗位的匹配度",
        })}
      />,
    );
    expect(screen.getByText(/better fit/i)).toBeInTheDocument();
    expect(screen.getAllByText(/Career Advisor/).length).toBeGreaterThan(0);
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(transferToRole).not.toHaveBeenCalled();
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("drops the transfer button when the suggested role is already active", () => {
    activeRole = "reflect";
    render(
      <AgentResultCard
        part={outputPart("suggest_role", {
          role: "reflect",
          question: "复盘一下这周",
        })}
      />,
    );
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });
});

describe("AgentResultCard questions_write receipts (AWR-S1)", () => {
  it("reports a semantic no-op instead of claiming the question was updated", () => {
    render(
      <AgentResultCard
        part={outputPart("questions_write", {
          action: "update",
          status: "ok",
          saved: true,
          questionId: "q-noop",
          question: "How do you handle conflict?",
          noChanges: true,
          changedFields: [],
          fieldDiffs: [],
        })}
      />,
    );
    expect(screen.getByText(/already matches the approved content/i)).toBeInTheDocument();
    expect(screen.queryByText("Updated this interview question.")).not.toBeInTheDocument();
    expect(screen.getByText("How do you handle conflict?")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open the question" })).toHaveAttribute(
      "href",
      "/dashboard/questions?question=q-noop",
    );
  });

  it("reports waiting-period conflicts with field names and current visible values", () => {
    const { container } = render(
      <AgentResultCard
        part={outputPart("questions_write", {
          action: "update",
          status: "failed",
          saved: false,
          questionId: "q-conflict",
          conflictFields: ["answer"],
          latestSnapshot: {
            answer: { value: "<p>manual <strong>current</strong> answer</p>" },
          },
          validationError: "The answer changed after approval.",
        })}
      />,
    );
    expect(screen.getByText(/changed after approval; nothing was written/i)).toBeInTheDocument();
    expect(screen.getByText(/Conflict keys: answer/i)).toBeInTheDocument();
    expect(screen.getByText(/manual current answer/i)).toBeInTheDocument();
    expect(container.querySelector("strong")).toBeNull();
    expect(screen.getByRole("link", { name: "Open the question" })).toHaveAttribute(
      "href",
      "/dashboard/questions?question=q-conflict",
    );
  });

  it("marks missing original-value evidence separately from waiting-period drift", () => {
    render(
      <AgentResultCard
        part={outputPart("questions_write", {
          action: "update",
          status: "failed",
          saved: false,
          questionId: "q-missing-evidence",
          conflictFields: ["answer"],
          evidenceMissingFields: ["answer"],
          latestSnapshot: {
            answer: { value: "<p>current answer</p>" },
          },
          validationError: "Cannot safely verify this write because the original values captured during approval are missing for: answer.",
        })}
      />,
    );
    expect(screen.getByText(/original values captured for approval are missing/i)).toBeInTheDocument();
    expect(screen.getByText(/Evidence-missing keys: answer/i)).toBeInTheDocument();
    expect(screen.queryByText(/Conflict keys: answer/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/changed after approval; nothing was written/i)).not.toBeInTheDocument();
  });

  it("links created and duplicate batch rows without hiding partial failures", () => {
    render(
      <AgentResultCard
        part={outputPart("questions_write", {
          action: "create",
          status: "partial",
          saved: true,
          createdCount: 1,
          duplicateCount: 1,
          failedCount: 1,
          items: [
            { index: 0, question: "Created question", status: "created", questionId: "q-created" },
            { index: 1, question: "Duplicate question", status: "duplicate", existingQuestionId: "q-existing" },
            { index: 2, question: "Failed question", status: "failed", detail: "invalid" },
          ],
          newTags: [],
        })}
      />,
    );
    expect(screen.getByText(/Created 1, skipped 1 duplicates, failed 1/i)).toBeInTheDocument();
    expect(screen.getAllByRole("link", { name: "Open the question" })).toHaveLength(2);
    expect(screen.getByText("Failed question")).toBeInTheDocument();
    expect(screen.getByText("invalid")).toBeInTheDocument();
  });
});
