import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AgentApprovalCard } from "@/components/agent/AgentApprovalCard";

const part = (overrides: Record<string, unknown> = {}) =>
  ({
    type: "tool-add_job",
    toolCallId: "c1",
    state: "approval-requested",
    approval: { id: "ap1" },
    input: {
      company: "Acme Corp",
      jobTitle: "Senior Platform Engineer",
      location: "Remote",
      source: "LinkedIn",
      jobUrl: "https://example.com/jobs/1",
      salaryRange: "$180k",
      tags: ["Go", "Kubernetes"],
    },
    ...overrides,
  }) as any;

const longPaste = Array.from({ length: 200 }, () => "word").join(" ");

describe("AgentApprovalCard", () => {
  it("labels a suggested checklist as a plan to adopt and submits its approval", async () => {
    const onRespond = vi.fn();
    render(
      <AgentApprovalCard
        part={part({ type: "tool-today_plan", input: { action: "suggest", items: ["Prepare interview examples"], target: "today" } })}
        onRespond={onRespond}
      />,
    );
    expect(screen.getByText("Update today's checklist")).toBeInTheDocument();
    expect(screen.getByText("Prepare interview examples")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Adopt plan" }));
    expect(onRespond).toHaveBeenCalledWith({ id: "ap1", approved: true });
  });

  it("renders the arguments as labelled rows under a Needs approval pill", () => {
    render(<AgentApprovalCard part={part()} onRespond={vi.fn()} />);
    expect(screen.getByText("Needs approval")).toBeInTheDocument();
    expect(screen.getByText("Add job")).toBeInTheDocument();
    expect(screen.queryByText("add_job")).not.toBeInTheDocument();
    expect(screen.getByText("Acme Corp")).toBeInTheDocument();
    expect(screen.getByText("Senior Platform Engineer")).toBeInTheDocument();
    expect(screen.getByText("Remote")).toBeInTheDocument();
    expect(screen.getByText("LinkedIn")).toBeInTheDocument();
    expect(screen.getByText("$180k")).toBeInTheDocument();
    expect(screen.getByText(/Go/)).toBeInTheDocument();
  });

  it("renders authoritative old-to-new field diffs for update approvals", () => {
    render(
      <AgentApprovalCard
        part={part({
          type: "tool-update_job",
          input: { jobId: "job-1", location: "Remote", salaryRange: "" },
          toolMetadata: {
            vocatrya: {
              fieldDiffs: [
                { field: "location", before: "Shanghai", after: "Remote" },
                { field: "salaryRange", before: "30k", after: null, cleared: true },
              ],
            },
          },
        })}
        onRespond={vi.fn()}
      />,
    );
    expect(screen.getByTestId("agent-write-field-diffs")).toBeInTheDocument();
    expect(screen.getByText("Authoritative data comparison")).toBeInTheDocument();
    expect(screen.getByText("location")).toBeInTheDocument();
    expect(screen.getByText("Shanghai")).toBeInTheDocument();
    expect(screen.getAllByText("Remote").length).toBeGreaterThan(0);
    expect(screen.getByText("(cleared)")).toBeInTheDocument();
  });

  it("renders original evidence for derived grounded fields as plain text", () => {
    const { container } = render(
      <AgentApprovalCard
        part={part({
          input: { company: "Acme", jobTitle: "Engineer", deadlineOn: "2026-01-16" },
          toolMetadata: {
            vocatrya: {
              derivedEvidence: { deadlineOn: "下周五前截止 <b>not markup</b>" },
            },
          },
        })}
        onRespond={vi.fn()}
      />,
    );
    expect(screen.getByTestId("agent-derived-evidence")).toBeInTheDocument();
    expect(screen.getByText("Original evidence (check before write)")).toBeInTheDocument();
    expect(screen.getByText("deadlineOn")).toBeInTheDocument();
    expect(screen.getByText("下周五前截止 <b>not markup</b>")).toBeInTheDocument();
    expect(container.querySelector("b")).toBeNull();
  });

  it("renders a model-supplied URL as text, never as an anchor", () => {
    const { container } = render(
      <AgentApprovalCard part={part()} onRespond={vi.fn()} />,
    );
    expect(screen.getByText("https://example.com/jobs/1")).toBeInTheDocument();
    const anchors = Array.from(container.querySelectorAll("a"));
    expect(
      anchors.some((a) => a.getAttribute("href")?.includes("example.com")),
    ).toBe(false);
  });

  it("shows the pasted source, its size and a completeness badge before Confirm", () => {
    render(
      <AgentApprovalCard
        part={part()}
        pastedText={longPaste}
        onRespond={vi.fn()}
      />,
    );
    expect(screen.getByText(/pasted/i)).toBeInTheDocument();
    expect(
      screen.getByText(new RegExp(`${longPaste.length}`)),
    ).toBeInTheDocument();
    expect(screen.getByText(/full/i)).toBeInTheDocument();
  });

  it("labels a model-supplied description and classifies it as thin when it is", () => {
    render(
      <AgentApprovalCard
        part={part({
          input: {
            company: "Acme",
            jobTitle: "Eng",
            jobDescription: "Backend role, remote.",
          },
        })}
        onRespond={vi.fn()}
      />,
    );
    expect(screen.getByText(/model-supplied/i)).toBeInTheDocument();
    expect(screen.getByText(/title-only/i)).toBeInTheDocument();
  });

  it("uses Confirm and Cancel, not Approve and Deny", () => {
    render(<AgentApprovalCard part={part()} onRespond={vi.fn()} />);
    expect(
      screen.getByRole("button", { name: /confirm/i }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /cancel/i })).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /approve/i }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /deny/i }),
    ).not.toBeInTheDocument();
  });

  it("responds approved with the approval id from the tool part", async () => {
    const onRespond = vi.fn();
    render(<AgentApprovalCard part={part()} onRespond={onRespond} />);
    await userEvent.click(screen.getByRole("button", { name: /confirm/i }));
    expect(onRespond).toHaveBeenCalledWith({ id: "ap1", approved: true });
  });

  it("carries an optional decline reason back to the model", async () => {
    const onRespond = vi.fn();
    render(<AgentApprovalCard part={part()} onRespond={onRespond} />);
    await userEvent.click(screen.getByRole("button", { name: /cancel/i }));
    const reason = screen.getByPlaceholderText(/what was wrong/i);
    await userEvent.type(reason, "wrong company");
    await userEvent.click(screen.getByRole("button", { name: /send/i }));
    expect(onRespond).toHaveBeenCalledWith({
      id: "ap1",
      approved: false,
      reason: "wrong company",
    });
  });

  it("cancels with no reason if the user does not give one", async () => {
    const onRespond = vi.fn();
    render(<AgentApprovalCard part={part()} onRespond={onRespond} />);
    await userEvent.click(screen.getByRole("button", { name: /cancel/i }));
    await userEvent.click(screen.getByRole("button", { name: /skip/i }));
    expect(onRespond).toHaveBeenCalledWith({ id: "ap1", approved: false });
  });

  it("replaces the buttons with a waiting state once responded", () => {
    render(
      <AgentApprovalCard
        part={part({
          state: "approval-responded",
          approval: { id: "ap1", approved: true },
        })}
        onRespond={vi.fn()}
      />,
    );
    expect(
      screen.queryByRole("button", { name: /confirm/i }),
    ).not.toBeInTheDocument();
    expect(screen.getByText(/waiting/i)).toBeInTheDocument();
  });

  it("renders nothing for a state it does not own", () => {
    const { container } = render(
      <AgentApprovalCard
        part={part({ state: "input-available" })}
        onRespond={vi.fn()}
      />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  // AWU-APPROVAL: the card follows the approval through execution — the
  // request settles into a status line with the parameters one tap away.
  it("shows an approved respond as running, not as a fresh request", () => {
    render(
      <AgentApprovalCard
        part={part({
          state: "approval-responded",
          approval: { id: "ap1", approved: true },
        })}
        onRespond={vi.fn()}
      />,
    );
    expect(screen.getByText(/approved/i)).toBeInTheDocument();
    expect(screen.queryByText("Needs approval")).not.toBeInTheDocument();
    expect(screen.queryByText("Show details")).not.toBeInTheDocument();
  });

  it("shows a denied respond as declined with its reason", () => {
    render(
      <AgentApprovalCard
        part={part({
          state: "approval-responded",
          approval: { id: "ap1", approved: false, reason: "wrong company" },
        })}
        onRespond={vi.fn()}
      />,
    );
    expect(screen.getByText("Declined")).toBeInTheDocument();
    expect(screen.getByText(/wrong company/)).toBeInTheDocument();
    expect(screen.queryByText(/waiting/i)).not.toBeInTheDocument();
  });

  it("collapses the parameters on an executed call", () => {
    const { container } = render(
      <AgentApprovalCard
        part={part({
          state: "output-available",
          approval: { id: "ap1", approved: true },
          output: { created: true, jobId: "j1" },
        })}
        onRespond={vi.fn()}
      />,
    );
    expect(screen.getByText("Executed")).toBeInTheDocument();
    const details = container.querySelector("details");
    expect(details).toBeInTheDocument();
    expect(details).not.toHaveAttribute("open");
    expect(screen.getByText("Show details")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /confirm/i })).not.toBeInTheDocument();
  });

  it("shows a denied output as declined", () => {
    render(
      <AgentApprovalCard
        part={part({
          state: "output-denied",
          approval: { id: "ap1", approved: false, reason: "duplicate" },
        })}
        onRespond={vi.fn()}
      />,
    );
    expect(screen.getByText("Declined")).toBeInTheDocument();
    expect(screen.getByText(/duplicate/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /confirm/i })).not.toBeInTheDocument();
  });

  it("shows a failed call with its error text", () => {
    render(
      <AgentApprovalCard
        part={part({
          state: "output-error",
          approval: { id: "ap1", approved: true },
          errorText: "provider unreachable",
        })}
        onRespond={vi.fn()}
      />,
    );
    expect(screen.getByText("Failed")).toBeInTheDocument();
    expect(screen.getByText(/provider unreachable/)).toBeInTheDocument();
  });

  it("renders span-extracted verbatim description on the approval card when model uses span anchors", () => {
    const jd = "岗位职责：负责核心推荐系统架构设计与性能优化，主导大规模离线与在线特征工程。任职要求：熟悉分布式系统与 Go/C++。";
    const priorMessages = [
      {
        id: "u-1",
        role: "user",
        parts: [{ type: "text", text: `帮我记录这个岗位：\n${jd}` }],
      },
    ] as any;
    render(
      <AgentApprovalCard
        part={part({
          input: {
            company: "Acme Corp",
            jobTitle: "推荐算法工程师",
            jobDescriptionStart: "岗位职责：负责核心推荐系统",
            jobDescriptionEnd: "分布式系统与 Go/C++。",
          },
        })}
        priorMessages={priorMessages}
        onRespond={vi.fn()}
      />,
    );
    expect(screen.getByText(/pasted/i)).toBeInTheDocument();
    expect(screen.getByText(new RegExp(`${jd.length}`))).toBeInTheDocument();
    expect(screen.queryByText(/no job description/i)).not.toBeInTheDocument();
  });

  it("does not claim a plain output that never carried an approval", () => {
    const { container } = render(
      <AgentApprovalCard
        part={part({ state: "output-available", approval: undefined, output: {} })}
        onRespond={vi.fn()}
      />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  describe("questions_write approvals (AWR-S1)", () => {
    const questionPart = (overrides: Record<string, unknown> = {}) =>
      ({
        type: "tool-questions_write",
        toolCallId: "q1",
        state: "approval-requested",
        approval: { id: "ap1" },
        input: { action: "update", questionId: "q-uuid-1", answer: "new answer body" },
        ...overrides,
      }) as any;

    it("positions an update by stem and folder, demoting the UUID to technical detail", () => {
      render(
        <AgentApprovalCard
          part={questionPart({
            toolMetadata: {
              vocatrya: {
                writeTarget: {
                  questionId: "q-uuid-1",
                  question: "How do you handle conflict in a team?",
                  folder: "Behavioral",
                },
              },
            },
          })}
          onRespond={vi.fn()}
        />,
      );
      expect(screen.getByText("How do you handle conflict in a team?")).toBeInTheDocument();
      expect(screen.getByText("Behavioral")).toBeInTheDocument();
      expect(screen.getByTestId("question-write-target-id")).toBeInTheDocument();
    });

    it("shows a null folder target as explicitly unfiled rather than omitting positioning", () => {
      render(
        <AgentApprovalCard
          part={questionPart({
            toolMetadata: {
              vocatrya: {
                writeTarget: {
                  questionId: "q-uuid-1",
                  question: "How do you handle conflict in a team?",
                  folder: null,
                },
              },
            },
          })}
          onRespond={vi.fn()}
        />,
      );
      expect(screen.getByText("Unfiled")).toBeInTheDocument();
    });

    it("renders stored-HTML answer diffs as visible text, never markup", () => {
      const { container } = render(
        <AgentApprovalCard
          part={questionPart({
            toolMetadata: {
              vocatrya: {
                fieldDiffs: [
                  {
                    field: "answer",
                    before: "<p>old <strong>visible</strong> answer</p>",
                    after: "<p>new visible answer</p>",
                  },
                ],
              },
            },
          })}
          onRespond={vi.fn()}
        />,
      );
      expect(screen.getByTestId("agent-write-field-diffs")).toBeInTheDocument();
      expect(screen.getByText(/old\s+visible\s+answer/)).toBeInTheDocument();
      expect(screen.getByText(/new visible answer/)).toBeInTheDocument();
      expect(container.querySelector("strong")).toBeNull();
    });

    it("collapses long diff values behind an expand toggle that reveals the full text", async () => {
      const longAnswer = `<p>${"detailed answer segment ".repeat(20)}</p>`;
      render(
        <AgentApprovalCard
          part={questionPart({
            toolMetadata: {
              vocatrya: {
                fieldDiffs: [{ field: "answer", before: "<p>short</p>", after: longAnswer }],
              },
            },
          })}
          onRespond={vi.fn()}
        />,
      );
      const fullText = "detailed answer segment ".repeat(20).trim();
      expect(screen.queryByText(fullText)).not.toBeInTheDocument();
      await userEvent.click(screen.getAllByRole("button", { name: "Show all" })[0]!);
      expect(screen.getByText(new RegExp(fullText.slice(0, 60)))).toBeInTheDocument();
    });

    it("marks an explicit empty answer as cleared rather than absent", () => {
      render(
        <AgentApprovalCard
          part={questionPart({
            input: { action: "update", questionId: "q-uuid-1", answer: "" },
            toolMetadata: {
              vocatrya: {
                fieldDiffs: [
                  { field: "answer", before: "<p>prior answer</p>", after: null, cleared: true },
                ],
              },
            },
          })}
          onRespond={vi.fn()}
        />,
      );
      expect(screen.getAllByText(/cleared/i).length).toBeGreaterThan(0);
    });

    it("marks pre-screened duplicate items on batch create approvals", () => {
      render(
        <AgentApprovalCard
          part={questionPart({
            input: {
              action: "create",
              items: [
                { question: "What is a closure?", answer: "a".repeat(12) },
                { question: "Explain event delegation", answer: "b".repeat(12) },
              ],
            },
            toolMetadata: {
              vocatrya: {
                createItems: [
                  { index: 0, question: "What is a closure?", duplicate: true },
                  { index: 1, question: "Explain event delegation", duplicate: false },
                ],
              },
            },
          })}
          onRespond={vi.fn()}
        />,
      );
      expect(screen.getByText("What is a closure?")).toBeInTheDocument();
      expect(screen.getByTestId("question-duplicate-badge")).toBeInTheDocument();
      expect(screen.getAllByTestId("question-duplicate-badge")).toHaveLength(1);
    });
  });
});
