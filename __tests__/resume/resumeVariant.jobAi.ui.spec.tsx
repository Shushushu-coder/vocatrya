import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { I18nProvider } from "@/i18n";
import { SubmitResumePicker } from "@/components/career/resume-variant/SubmitResumePicker";
import { CustomizeResumeForJobDialog } from "@/components/career/resume-variant/CustomizeResumeForJobDialog";
import { ResumeExpressionEditor } from "@/components/career/resume-variant/ResumeExpressionEditor";
import { ResumeTargetJobComparePanel } from "@/components/career/resume-variant/ResumeTargetJobComparePanel";
import {
  duplicateResumeVariant,
  listResumeTargetJobs,
  listResumeVariants,
  listSubmittableResumeVersions,
} from "@/actions/resumeVariant.actions";
import { attachAttemptResumeVersion } from "@/actions/application.actions";
import { polishResumeExpression } from "@/actions/resumePolish.actions";
import { getResumeTargetJobCompare } from "@/actions/resumeJobCompare.actions";

const push = vi.fn();

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push, refresh: vi.fn() }),
}));

vi.mock("@/lib/toast", () => ({ toastError: vi.fn(), toastSuccess: vi.fn() }));

vi.mock("@/actions/resumeVariant.actions", () => ({
  listSubmittableResumeVersions: vi.fn(),
  listResumeVariants: vi.fn(),
  listResumeTargetJobs: vi.fn(),
  duplicateResumeVariant: vi.fn(),
}));
vi.mock("@/actions/application.actions", () => ({
  attachAttemptResumeVersion: vi.fn(),
}));
vi.mock("@/actions/resumePolish.actions", () => ({
  polishResumeExpression: vi.fn(),
}));
vi.mock("@/actions/resumeJobCompare.actions", () => ({
  getResumeTargetJobCompare: vi.fn(),
}));

const listSubmittable = vi.mocked(listSubmittableResumeVersions);
const listVariants = vi.mocked(listResumeVariants);
const listJobs = vi.mocked(listResumeTargetJobs);
const duplicateVariant = vi.mocked(duplicateResumeVariant);
const polish = vi.mocked(polishResumeExpression);
const compare = vi.mocked(getResumeTargetJobCompare);

function renderUi(node: React.ReactNode) {
  return render(<I18nProvider>{node}</I18nProvider>);
}

describe("RW2 job AI focused UI", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("auto-selects the recommended job-customized active draft and shows summary snapshot copy", async () => {
    listSubmittable.mockResolvedValue({
      success: true,
      data: [
        {
          id: "targeted",
          name: "Acme Frontend",
          targetJobOpportunityId: "job-1",
          currentVersionId: "v-target",
          isDefault: false,
          updatedAt: "2026-01-03T00:00:00Z",
          versions: [
            { id: "v-target", versionNumber: 3, status: "DRAFT", currentVersion: true, sectionCount: 4, label: "working" },
          ],
        },
        {
          id: "default",
          name: "Main",
          targetJobOpportunityId: null,
          currentVersionId: "v-main",
          isDefault: true,
          updatedAt: "2026-01-02T00:00:00Z",
          versions: [{ id: "v-main", versionNumber: 1, status: "FROZEN", currentVersion: false, sectionCount: 3 }],
        },
      ],
    });

    renderUi(<SubmitResumePicker attemptId="attempt-1" jobOpportunityId="job-1" locked={false} onBound={vi.fn()} />);

    expect(await screen.findByTestId("submit-resume-version-summary")).toHaveTextContent("Acme Frontend");
    expect(screen.getByTestId("submit-resume-version-summary")).toHaveTextContent("working");
    expect(screen.getByTestId("submit-resume-version-summary")).toHaveTextContent("4 个章节");
    expect(screen.getByTestId("submit-resume-badges")).toHaveTextContent("推荐 · 岗位定制");
    expect(screen.getByTestId("submit-draft-lock-warning")).toHaveTextContent("自动定格一份不可变投递快照");
    expect(screen.getByTestId("submit-draft-lock-warning")).not.toHaveTextContent("锁死编辑器");
    expect(listSubmittable).toHaveBeenCalledWith({ jobOpportunityId: "job-1" });
    expect((screen.getByLabelText("选择版本") as HTMLSelectElement).value).toBe("v-target");
  });

  it("creates a job customization with target binding and explicit empty provenance when not launched from analysis", async () => {
    listVariants.mockResolvedValue({
      success: true,
      data: [{ id: "v1", name: "Main", isDefault: true, updatedAt: "2026-01-01T00:00:00Z" }],
    });
    listJobs.mockResolvedValue({
      success: true,
      data: [{ id: "job-1", title: "Frontend", company: { label: "Acme" } }],
    });
    duplicateVariant.mockResolvedValue({ success: true, data: { id: "copy-1" } });

    renderUi(<CustomizeResumeForJobDialog jobOpportunityId="job-1" />);
    await userEvent.click(screen.getByTestId("customize-resume-for-job-trigger"));
    const name = await screen.findByLabelText("新简历名称");
    expect((name as HTMLInputElement).value).toBe("Main - Acme·Frontend");
    await userEvent.click(screen.getByTestId("customize-resume-create"));

    await waitFor(() => expect(duplicateVariant).toHaveBeenCalledWith({
      sourceVariantId: "v1",
      name: "Main - Acme·Frontend",
      targetJobOpportunityId: "job-1",
      sourceMatchAnalysisId: null,
      targetJdVersionId: null,
    }));
    expect(push).toHaveBeenCalledWith("/dashboard/profile/resumes/copy-1?leftTab=job");
  });

  it("shows lazily loaded JD requirements and deep-match gaps in the compare panel", async () => {
    compare.mockResolvedValue({
      success: true,
      data: {
        job: { id: "job-1", title: "Frontend", companyName: "Acme", archived: false },
        jd: { id: "jd-1", versionNumber: 2, capturedAt: "2026-01-01T00:00:00Z", coreSummary: "React\nTypeScript" },
        deepMatch: {
          id: "analysis-1",
          createdAt: "2026-01-02T00:00:00Z",
          completedAt: "2026-01-02T01:00:00Z",
          overallScore: 80,
          gaps: "Missing performance evidence",
          resumeOptimizationOpportunities: "Quantify React optimization",
          resumeLabel: "Main · v2",
        },
      },
    });

    renderUi(<ResumeTargetJobComparePanel jobOpportunityId="job-1" />);
    expect(await screen.findByTestId("target-job-jd-summary")).toHaveTextContent("React");
    expect(screen.getByTestId("target-job-deepmatch")).toHaveTextContent("Missing performance evidence");
    expect(screen.getByTestId("target-job-deepmatch")).toHaveTextContent("Quantify React optimization");
    expect(compare).toHaveBeenCalledWith("job-1");
  });

  it("only writes an AI polish candidate after explicit replacement", async () => {
    polish.mockResolvedValue({
      success: true,
      data: {
        status: "OK",
        candidates: [{ text: "Improved bullet [补充具体提升比例]", changeSummary: "Kept facts and added placeholder" }],
      },
    });
    const apply = vi.fn();
    const expression = {
      id: "expr-1",
      kind: "BULLET" as const,
      content: "Original bullet",
      sortOrder: 0,
      evidenceStatus: "UNLINKED" as const,
      evidenceLinks: [],
    };
    renderUi(
      <ResumeExpressionEditor
        expression={expression}
        value="Original bullet"
        editable
        onValueChange={vi.fn()}
        onBlur={vi.fn()}
        onEnter={vi.fn()}
        onBackspaceEmpty={vi.fn()}
        onPasteLines={vi.fn()}
        onSplitPaste={vi.fn()}
        onToggleKind={vi.fn()}
        onToggleHidden={vi.fn()}
        onOpenEvidence={vi.fn()}
        onDelete={vi.fn()}
        onApplyPolish={apply}
        registerRef={vi.fn()}
      />,
    );

    await userEvent.click(screen.getByTestId("polish-expression-expr-1"));
    await userEvent.click(screen.getByTestId("polish-instruction-QUANTIFY"));
    await userEvent.click(screen.getByTestId("polish-generate"));
    const candidates = await screen.findByTestId("polish-candidates");
    expect(candidates).toHaveTextContent("Improved bullet");
    const textarea = screen.getByLabelText("编辑简历表述");
    const actionsRow = screen.getByTestId("expression-actions-expr-1");
    expect(textarea.parentElement).not.toContainElement(actionsRow);
    expect(screen.getByTestId("polish-panel-expr-1")).not.toHaveClass("ml-7");
    expect(polish).toHaveBeenCalledWith({ expressionId: "expr-1", instruction: "QUANTIFY" });
    expect(apply).not.toHaveBeenCalled();
    await userEvent.click(screen.getByTestId("polish-replace-0"));
    expect(apply).toHaveBeenCalledWith("Improved bullet [补充具体提升比例]");
  });

  it("keeps typing in CustomizeResumeForJobDialog without reloading or disabling the name input", async () => {
    listVariants.mockResolvedValue({
      success: true,
      data: [{ id: "v1", name: "Main", isDefault: true, updatedAt: "2026-01-01T00:00:00Z" }],
    });
    listJobs.mockResolvedValue({
      success: true,
      data: [{ id: "job-1", title: "Frontend", company: { label: "Acme" } }],
    });

    renderUi(<CustomizeResumeForJobDialog jobOpportunityId="job-1" />);
    await userEvent.click(screen.getByTestId("customize-resume-for-job-trigger"));
    const name = (await screen.findByLabelText("新简历名称")) as HTMLInputElement;
    expect(name.value).toBe("Main - Acme·Frontend");
    const variantCallsAfterOpen = listVariants.mock.calls.length;
    const jobCallsAfterOpen = listJobs.mock.calls.length;

    await userEvent.type(name, " V2");
    expect(name).toBeEnabled();
    expect(name.value).toBe("Main - Acme·Frontend V2");
    expect(listVariants).toHaveBeenCalledTimes(variantCallsAfterOpen);
    expect(listJobs).toHaveBeenCalledTimes(jobCallsAfterOpen);
  });

  it("flushes pending draft changes before polishing and aborts polish if flush fails", async () => {
    const onBeforePolish = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    polish.mockResolvedValue({
      success: true,
      data: {
        status: "OK",
        candidates: [{ text: "Polished after flush", changeSummary: "Clean rewrite" }],
      },
    });
    const expression = {
      id: "expr-1",
      kind: "BULLET" as const,
      content: "Edited bullet",
      sortOrder: 0,
      evidenceStatus: "UNLINKED" as const,
      evidenceLinks: [],
    };
    renderUi(
      <ResumeExpressionEditor
        expression={expression}
        value="Edited bullet"
        editable
        onValueChange={vi.fn()}
        onBlur={vi.fn()}
        onEnter={vi.fn()}
        onBackspaceEmpty={vi.fn()}
        onPasteLines={vi.fn()}
        onSplitPaste={vi.fn()}
        onToggleKind={vi.fn()}
        onToggleHidden={vi.fn()}
        onOpenEvidence={vi.fn()}
        onDelete={vi.fn()}
        onBeforePolish={onBeforePolish}
        onApplyPolish={vi.fn()}
        registerRef={vi.fn()}
      />,
    );

    await userEvent.click(screen.getByTestId("polish-expression-expr-1"));
    await userEvent.click(screen.getByTestId("polish-generate"));
    expect(onBeforePolish).toHaveBeenCalledTimes(1);
    expect(polish).not.toHaveBeenCalled();

    await userEvent.click(screen.getByTestId("polish-generate"));
    expect(onBeforePolish).toHaveBeenCalledTimes(2);
    expect(polish).toHaveBeenCalledTimes(1);
    expect(await screen.findByTestId("polish-candidates")).toHaveTextContent("Polished after flush");
  });

  it("resets selected variant and version when jobOpportunityId changes in SubmitResumePicker", async () => {
    listSubmittable
      .mockResolvedValueOnce({
        success: true,
        data: [
          {
            id: "var-job-1",
            name: "Job 1 Resume",
            targetJobOpportunityId: "job-1",
            currentVersionId: "ver-job-1",
            isDefault: false,
            versions: [{ id: "ver-job-1", versionNumber: 1, status: "DRAFT", currentVersion: true }],
          },
        ],
      })
      .mockResolvedValueOnce({
        success: true,
        data: [
          {
            id: "var-job-2",
            name: "Job 2 Resume",
            targetJobOpportunityId: "job-2",
            currentVersionId: "ver-job-2",
            isDefault: false,
            versions: [{ id: "ver-job-2", versionNumber: 2, status: "DRAFT", currentVersion: true }],
          },
        ],
      });

    const { rerender } = renderUi(
      <SubmitResumePicker attemptId="a1" jobOpportunityId="job-1" locked={false} onBound={vi.fn()} />,
    );
    expect(await screen.findByTestId("submit-resume-version-summary")).toHaveTextContent("Job 1 Resume");

    rerender(
      <I18nProvider>
        <SubmitResumePicker attemptId="a1" jobOpportunityId="job-2" locked={false} onBound={vi.fn()} />
      </I18nProvider>,
    );
    expect(await screen.findByTestId("submit-resume-version-summary")).toHaveTextContent("Job 2 Resume");
    expect((screen.getByLabelText("选择版本") as HTMLSelectElement).value).toBe("ver-job-2");
  });
});

