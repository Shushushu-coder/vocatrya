import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { I18nProvider } from "@/i18n";
import { ResumeVariantList } from "@/components/career/resume-variant/ResumeVariantList";
import { ResumeVariantWorkspace } from "@/components/career/resume-variant/ResumeVariantWorkspace";
import { SubmitResumePicker } from "@/components/career/resume-variant/SubmitResumePicker";
import { ApplicationTimelineTab } from "@/components/myjobs/job-details/ApplicationTimelineTab";
import type { ApplicationTimelineDTO } from "@/lib/career/applicationTimeline";
import {
  getResumeVariant,
  getResumeVariantVersion,
  listResumeCareerMaterials,
  listResumeVariants,
  listResumeVariantVersions,
  listSubmittableResumeVersions,
  cloneResumeVersionAsDraft,
  moveResumeSectionItem,
  saveResumeVersionCheckpoint,
  restoreResumeSnapshotToWorkingDraft,
  ensureResumeWorkingDraft,
  deleteResumeVersion,
  updateResumeHeaderSnapshot,
  updateResumeSectionItemMeta,
  syncResumeEducationSection,
  syncResumeHeaderFromProfile,
} from "@/actions/resumeVariant.actions";
import { getApplicationTimeline } from "@/actions/application.actions";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}));

vi.mock("@/lib/toast", () => ({
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
}));

vi.mock("@/actions/resumeVariant.actions", () => ({
  listResumeTargetJobs: vi.fn(async () => ({ success: true, data: [] })),
  setResumeContentHidden: vi.fn(), attachResumeMaterial: vi.fn(), addResumeEvidence: vi.fn(), syncResumeMaterialTitle: vi.fn(), updateResumeLayout: vi.fn(), updateResumeTargetJob: vi.fn(), compareResumeVersions: vi.fn(), createBlankResumeDraft: vi.fn(),
  archiveResumeVariant: vi.fn(),
  unarchiveResumeVariant: vi.fn(),
  duplicateResumeVariant: vi.fn(),
  setDefaultResumeVariant: vi.fn(),
  clearDefaultResumeVariant: vi.fn(),
  cloneResumeVersionAsDraft: vi.fn(),
  createResumeExpression: vi.fn(),
  createResumeSection: vi.fn(),
  createResumeSectionItem: vi.fn(),
  createResumeVariant: vi.fn(),
  deleteResumeExpression: vi.fn(),
  deleteResumeSection: vi.fn(),
  deleteResumeSectionItem: vi.fn(),
  moveResumeSectionItem: vi.fn(),
  saveResumeVersionCheckpoint: vi.fn(),
  restoreResumeSnapshotToWorkingDraft: vi.fn(),
  ensureResumeWorkingDraft: vi.fn(),
  deleteResumeVersion: vi.fn(),
  getResumeVariant: vi.fn(),
  getResumeVariantVersion: vi.fn(),
  listResumeCareerMaterials: vi.fn(),
  listResumeVariants: vi.fn(),
  listResumeVariantVersions: vi.fn(),
  listSubmittableResumeVersions: vi.fn(),
  renameResumeVariant: vi.fn(),
  reorderResumeExpressions: vi.fn(),
  reorderResumeSectionItems: vi.fn(),
  reorderResumeSections: vi.fn(),
  replaceResumeExpressionEvidence: vi.fn(),
  updateResumeExpression: vi.fn(),
  updateResumeHeaderSnapshot: vi.fn(),
  updateResumeSection: vi.fn(),
  updateResumeSectionItemMeta: vi.fn(),
  syncResumeEducationSection: vi.fn(),
  syncResumeHeaderFromProfile: vi.fn(),
}));

vi.mock("@/actions/application.actions", () => ({
  getApplicationTimeline: vi.fn(),
  getSubmittedResumeBindings: vi.fn(),
  createApplicationProcessStep: vi.fn(),
  updateApplicationProcessStep: vi.fn(),
  completeApplicationProcessStep: vi.fn(),
  deleteApplicationProcessStep: vi.fn(),
  getInterviewReflection: vi.fn(),
  saveInterviewReflection: vi.fn(),
  attachAttemptResumeVersion: vi.fn(),
}));

const listVariants = vi.mocked(listResumeVariants);
const getVariant = vi.mocked(getResumeVariant);
const listVersions = vi.mocked(listResumeVariantVersions);
const getVersion = vi.mocked(getResumeVariantVersion);
const listMaterials = vi.mocked(listResumeCareerMaterials);
const listSubmittable = vi.mocked(listSubmittableResumeVersions);
const saveCheckpoint = vi.mocked(saveResumeVersionCheckpoint);
const cloneDraft = vi.mocked(cloneResumeVersionAsDraft);
const getTimeline = vi.mocked(getApplicationTimeline);

function draftGraph(overrides: Record<string, unknown> = {}) {
  return {
    id: "ver-1",
    status: "DRAFT",
    headerSnapshot: null,
    resumeVariant: { id: "var-1", name: "Campus", archivedAt: null },
    submittedAttempts: [],
    sections: [],
    ...overrides,
  };
}

describe("Resume Variant V1 product polish UI", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    listMaterials.mockResolvedValue({ success: true, data: [] });
    HTMLElement.prototype.scrollIntoView = vi.fn();
  });

  it("explains what/why/next on the variant list empty state", async () => {
    listVariants.mockResolvedValue({ success: true, data: [] });
    render(<ResumeVariantList />);

    const empty = await screen.findByTestId("resume-variant-empty-state");
    expect(empty).toHaveTextContent(
      "Resume versions let you build different resumes from your career materials",
    );
    expect(empty).toHaveTextContent("Create a resume");
    expect(empty).toHaveTextContent("Add sections and career materials");
    expect(empty).toHaveTextContent("Edit resume wording");
    expect(empty).toHaveTextContent("Preview, export, or save a snapshot");
    expect(
      within(empty).getByRole("button", { name: "Create resume" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "Complete application profile" }),
    ).toHaveAttribute("href", "/dashboard/profile/application");
    expect(screen.getByTestId("resume-variant-name-input")).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Create resume" })).toHaveLength(2);
    expect(empty.textContent).not.toMatch(/import|legacy|sync existing resume/i);
  });

  it("focuses the existing create name input from the empty-state CTA", async () => {
    listVariants.mockResolvedValue({ success: true, data: [] });
    render(<ResumeVariantList />);
    const empty = await screen.findByTestId("resume-variant-empty-state");
    await userEvent.click(within(empty).getByRole("button", { name: "Create resume" }));
    expect(screen.getByTestId("resume-variant-name-input")).toHaveFocus();
  });

  it("saves a labelled snapshot without a freeze confirmation or permanent-delete wording", async () => {
    getVariant.mockResolvedValue({
      success: true,
      data: { name: "Campus", currentVersionId: "ver-1" },
    });
    listVersions.mockResolvedValue({
      success: true,
      data: [
        { id: "ver-1", versionNumber: 1, status: "DRAFT", currentVersion: true },
      ],
    });
    getVersion.mockResolvedValue({ success: true, data: draftGraph() });
    saveCheckpoint.mockResolvedValue({ success: true, data: { workingDraftId: "ver-2" } });

    render(<ResumeVariantWorkspace variantId="var-1" />);
    await userEvent.click(await screen.findByRole("button", { name: "Save snapshot" }));
    const label = await screen.findByLabelText("Snapshot label");
    await userEvent.type(label, "Compress to one page");
    await userEvent.click(screen.getAllByRole("button", { name: "Save snapshot" }).at(-1)!);

    await waitFor(() => expect(saveCheckpoint).toHaveBeenCalledWith({ versionId: "ver-1", label: "Compress to one page" }));
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Freeze version" })).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Version status")).not.toBeInTheDocument();
  });

  it("edits education five-tuples inline, exposes manual sync and hides the education library group", async () => {
    getVariant.mockResolvedValue({ success: true, data: { name: "Campus", currentVersionId: "ver-1" } });
    listVersions.mockResolvedValue({ success: true, data: [{ id: "ver-1", versionNumber: 1, status: "DRAFT", currentVersion: true }] });
    const item = {
      id: "edu-item", itemKind: "EDUCATION", careerMaterialItemId: "mat-edu", materialTitleSnapshot: "University · BSc Computer Science",
      itemMetaSnapshot: JSON.stringify({ primaryTitle: "University", secondaryTitle: "BSc Computer Science", dateRangeText: "2022 – 2026", locationText: "Shanghai", summaryLine: "GPA 3.9/4.0" }),
      sortOrder: 0, careerMaterialItem: { id: "mat-edu", title: "University", type: "EDUCATION", archivedAt: null }, expressions: [{ id: "edu-exp", kind: "BODY", content: "BSc Computer Science", sortOrder: 0, evidenceStatus: "UNLINKED", evidenceLinks: [] }],
    };
    getVersion.mockResolvedValue({ success: true, data: draftGraph({
      sections: [{ id: "sec-edu", title: "Education", systemKind: "EDUCATION", sortOrder: 0, items: [item] }],
    }) });
    listMaterials.mockResolvedValue({ success: true, data: [
      { id: "mat-edu", title: "Education library entry", type: "EDUCATION", evidence: [] },
      { id: "mat-project", title: "Project library entry", type: "PROJECT", evidence: [] },
    ] });
    vi.mocked(updateResumeSectionItemMeta).mockResolvedValue({ success: true, data: item });
    const user = userEvent.setup();
    render(<ResumeVariantWorkspace variantId="var-1" />);

    expect(await screen.findByRole("button", { name: "Sync from career profile" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add education" })).toBeInTheDocument();
    expect(screen.queryByText("Education library entry")).not.toBeInTheDocument();
    expect(screen.getByText("Project library entry")).toBeInTheDocument();
    expect(screen.queryByLabelText("Move to section")).not.toBeInTheDocument();
    const educationItemRow = document.querySelector('[data-resume-sortable="edu-item"]') as HTMLElement;
    expect(educationItemRow).toBeTruthy();
    expect(within(educationItemRow).queryByLabelText(/Drag to assemble or reorder/)).not.toBeInTheDocument();

    const primary = screen.getByLabelText("Primary title (school/company/project)");
    await user.clear(primary);
    await user.type(primary, "Version-local school");
    await user.tab();
    await waitFor(() => expect(updateResumeSectionItemMeta).toHaveBeenCalledWith({
      itemId: "edu-item",
      meta: {
        primaryTitle: "Version-local school",
        secondaryTitle: "BSc Computer Science",
        dateRangeText: "2022 – 2026",
        locationText: "Shanghai",
        summaryLine: "GPA 3.9/4.0",
      },
    }));
  });

  it("autosaves the extended header on blur without a manual save button", async () => {
    getVariant.mockResolvedValue({ success: true, data: { name: "Campus", currentVersionId: "ver-1" } });
    listVersions.mockResolvedValue({ success: true, data: [{ id: "ver-1", versionNumber: 1, status: "DRAFT", currentVersion: true }] });
    getVersion.mockResolvedValue({ success: true, data: draftGraph({
      headerSnapshot: JSON.stringify({ fullName: "Chen", targetRole: "Backend Engineer", wechatId: "chen-wx", currentCity: "Shanghai", graduationCohort: "2026" }),
    }) });
    vi.mocked(updateResumeHeaderSnapshot).mockResolvedValue({ success: true, data: {} });
    const user = userEvent.setup();
    render(<ResumeVariantWorkspace variantId="var-1" />);

    expect(await screen.findByLabelText("Target role")).toHaveValue("Backend Engineer");
    expect(screen.getByLabelText("WeChat ID")).toHaveValue("chen-wx");
    expect(screen.getByLabelText("Current city")).toHaveValue("Shanghai");
    expect(screen.getByLabelText("Graduation cohort")).toHaveValue("2026");
    expect(screen.getByRole("button", { name: "Sync header from application profile" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Save" })).not.toBeInTheDocument();

    const name = screen.getByLabelText("Full name");
    await user.clear(name);
    await user.type(name, "Chen Qiming");
    await user.tab();
    await waitFor(() => expect(updateResumeHeaderSnapshot).toHaveBeenCalledWith(expect.objectContaining({
      versionId: "ver-1",
      fullName: "Chen Qiming",
      targetRole: "Backend Engineer",
      wechatId: "chen-wx",
      currentCity: "Shanghai",
      graduationCohort: "2026",
    })));
  });

  it("moves an item to another section and hides the preview", async () => {
    getVariant.mockResolvedValue({ success: true, data: { name: "Campus", currentVersionId: "ver-1" } });
    listVersions.mockResolvedValue({ success: true, data: [{ id: "ver-1", versionNumber: 1, status: "DRAFT", currentVersion: true }] });
    getVersion.mockResolvedValue({ success: true, data: draftGraph({
      sections: [
        { id: "sec-a", title: "Experience", systemKind: null, sortOrder: 0, items: [{ id: "item-1", itemKind: "MANUAL", careerMaterialItemId: null, materialTitleSnapshot: "Compiler", sortOrder: 0, careerMaterialItem: null, expressions: [] }] },
        { id: "sec-b", title: "Projects", systemKind: null, sortOrder: 1, items: [] },
      ],
    }) });
    vi.mocked(moveResumeSectionItem).mockResolvedValue({ success: true });
    const user = userEvent.setup();
    render(<ResumeVariantWorkspace variantId="var-1" />);
    await user.selectOptions(await screen.findByLabelText("Move to section"), "sec-b");
    await waitFor(() => expect(moveResumeSectionItem).toHaveBeenCalledWith({ itemId: "item-1", targetSectionId: "sec-b", beforeItemId: null }));
    await user.click(screen.getByRole("button", { name: "Hide preview" }));
    expect(screen.queryByTestId("resume-paged-preview")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Show preview" }));
    const pane = screen.getByTestId("resume-preview-pane");
    const separator = screen.getByRole("separator", { name: "Drag to resize the preview" });
    separator.focus();
    await user.keyboard("{ArrowLeft}");
    expect(pane.style.getPropertyValue("--resume-preview-width")).toBe("504px");
  });

  it("preselects a historical version without cloning or jumping to current draft", async () => {
    getVariant.mockResolvedValue({
      success: true,
      data: { name: "Campus", currentVersionId: "ver-2" },
    });
    listVersions.mockResolvedValue({
      success: true,
      data: [
        { id: "ver-1", versionNumber: 1, status: "SUBMITTED", currentVersion: false },
        { id: "ver-2", versionNumber: 2, status: "DRAFT", currentVersion: true },
      ],
    });
    getVersion.mockResolvedValue({
      success: true,
      data: draftGraph({
        id: "ver-1",
        status: "SUBMITTED",
        submittedAttempts: [{ id: "att-1" }],
      }),
    });

    render(
      <ResumeVariantWorkspace variantId="var-1" initialVersionId="ver-1" />,
    );
    expect(await screen.findByText(/Read-only/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /History snapshots/ }));
    expect(
      await screen.findByRole("button", { name: /v1[\s\S]*Submitted/ }),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(getVersion).toHaveBeenCalledWith("ver-1"),
    );
    expect(getVersion).not.toHaveBeenCalledWith("ver-2");
    expect(cloneDraft).not.toHaveBeenCalled();
  });

  it("fails closed when the requested version id is missing from the loaded variant list", async () => {
    getVariant.mockResolvedValue({
      success: true,
      data: { name: "Campus", currentVersionId: "ver-1" },
    });
    listVersions.mockResolvedValue({
      success: true,
      data: [
        { id: "ver-1", versionNumber: 1, status: "DRAFT", currentVersion: true },
      ],
    });
    getVersion.mockResolvedValue({ success: true, data: draftGraph() });

    render(
      <ResumeVariantWorkspace variantId="var-1" initialVersionId="ver-other" />,
    );
    // Fail closed: an explicitly requested but unlisted version must surface
    // the safe not-found state instead of silently opening the current version.
    expect(await screen.findByText("Resume variant not found.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Back to My Resumes" })).toHaveAttribute(
      "href",
      "/dashboard/profile/resumes",
    );
    expect(getVersion).not.toHaveBeenCalled();
  });

  it("opens the current version when no initial version is requested", async () => {
    getVariant.mockResolvedValue({
      success: true,
      data: { name: "Campus", currentVersionId: "ver-2" },
    });
    listVersions.mockResolvedValue({
      success: true,
      data: [
        { id: "ver-1", versionNumber: 1, status: "FROZEN", currentVersion: false },
        { id: "ver-2", versionNumber: 2, status: "DRAFT", currentVersion: true },
      ],
    });
    getVersion.mockResolvedValue({
      success: true,
      data: draftGraph({ id: "ver-2", status: "DRAFT" }),
    });

    render(<ResumeVariantWorkspace variantId="var-1" />);
    await waitFor(() => expect(getVersion).toHaveBeenCalledWith("ver-2"));
    expect(getVersion).not.toHaveBeenCalledWith("ver-1");
    expect(await screen.findByRole("button", { name: "Save snapshot" })).toBeInTheDocument();
  });

  it("keeps unlinked evidence quiet while preserving the evidence action", async () => {
    getVariant.mockResolvedValue({
      success: true,
      data: { name: "Campus", currentVersionId: "ver-1" },
    });
    listVersions.mockResolvedValue({
      success: true,
      data: [
        { id: "ver-1", versionNumber: 1, status: "DRAFT", currentVersion: true },
      ],
    });
    getVersion.mockResolvedValue({
      success: true,
      data: draftGraph({
        sections: [
          {
            id: "sec-1",
            title: "Experience",
            systemKind: null,
            sortOrder: 0,
            items: [
              {
                id: "item-1",
                itemKind: "MANUAL",
                careerMaterialItemId: null,
                sortOrder: 0,
                careerMaterialItem: null,
                expressions: [
                  {
                    id: "exp-1",
                    kind: "BULLET",
                    content: "Shipped a campus tool",
                    sortOrder: 0,
                    evidenceStatus: "UNLINKED",
                    evidenceLinks: [],
                  },
                ],
              },
            ],
          },
        ],
      }),
    });

    render(<ResumeVariantWorkspace variantId="var-1" />);
    expect((await screen.findAllByText("Shipped a campus tool")).length).toBeGreaterThan(0);
    expect(screen.queryByText(/Not linked to supporting facts/)).not.toBeInTheDocument();
    expect(screen.getByLabelText("Link evidence (0)")).toBeInTheDocument();
    expect(screen.getByText(/Add resume wording/)).toBeInTheDocument();
    expect(screen.queryByText("UNLINKED")).not.toBeInTheDocument();
  });

  it("does not show a permanent unlinked-evidence warning in zh-CN", async () => {
    getVariant.mockResolvedValue({
      success: true,
      data: { name: "Campus", currentVersionId: "ver-1" },
    });
    listVersions.mockResolvedValue({
      success: true,
      data: [
        { id: "ver-1", versionNumber: 1, status: "DRAFT", currentVersion: true },
      ],
    });
    getVersion.mockResolvedValue({
      success: true,
      data: draftGraph({
        sections: [
          {
            id: "sec-1",
            title: "经历",
            systemKind: null,
            sortOrder: 0,
            items: [
              {
                id: "item-1",
                itemKind: "MANUAL",
                careerMaterialItemId: null,
                sortOrder: 0,
                careerMaterialItem: null,
                expressions: [
                  {
                    id: "exp-1",
                    kind: "BULLET",
                    content: "完成校园工具",
                    sortOrder: 0,
                    evidenceStatus: "UNLINKED",
                    evidenceLinks: [],
                  },
                ],
              },
            ],
          },
        ],
      }),
    });

    render(
      <I18nProvider initialLocale="zh-CN">
        <ResumeVariantWorkspace variantId="var-1" />
      </I18nProvider>,
    );
    expect((await screen.findAllByText("完成校园工具")).length).toBeGreaterThan(0);
    expect(screen.queryByText(/未关联事实依据/)).not.toBeInTheDocument();
    expect(screen.getByLabelText("关联证据（0）")).toBeInTheDocument();
    expect(screen.queryByText("UNLINKED")).not.toBeInTheDocument();
  });

  it("warns only when the selected submit version is DRAFT", async () => {
    listSubmittable.mockResolvedValue({
      success: true,
      data: [
        {
          id: "var-1",
          name: "Campus",
          versions: [
            { id: "ver-draft", versionNumber: 2, status: "DRAFT" },
            { id: "ver-frozen", versionNumber: 1, status: "FROZEN" },
            { id: "ver-submitted", versionNumber: 3, status: "SUBMITTED" },
          ],
        },
      ],
    });
    render(<SubmitResumePicker attemptId="att-1" locked={false} onBound={vi.fn()} />);
    await userEvent.selectOptions(
      await screen.findByLabelText("Choose resume"),
      "var-1",
    );
    await userEvent.selectOptions(screen.getByLabelText("Choose version"), "ver-draft");
    expect(screen.getByTestId("submit-draft-lock-warning")).toHaveTextContent(
      "automatically freezes an immutable submission snapshot",
    );

    await userEvent.selectOptions(screen.getByLabelText("Choose version"), "ver-frozen");
    expect(screen.queryByTestId("submit-draft-lock-warning")).not.toBeInTheDocument();

    await userEvent.selectOptions(
      screen.getByLabelText("Choose version"),
      "ver-submitted",
    );
    expect(screen.queryByTestId("submit-draft-lock-warning")).not.toBeInTheDocument();
  });

  it("replaces empty selects with a create-resume path when no variants exist", async () => {
    listSubmittable.mockResolvedValue({ success: true, data: [] });
    render(<SubmitResumePicker attemptId="att-1" locked={false} onBound={vi.fn()} />);
    const empty = await screen.findByTestId("submit-resume-picker-empty");
    expect(empty).toHaveTextContent(
      "You don't have a resume version available to bind to this application yet.",
    );
    expect(
      screen.getByRole("link", { name: "Create a resume" }),
    ).toHaveAttribute("href", "/dashboard/profile/resumes");
    expect(screen.queryByLabelText("Choose resume")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Choose version")).not.toBeInTheDocument();
    expect(screen.queryByTestId("submit-resume-picker")).not.toBeInTheDocument();
  });

  it("shows an open-resume path when the selected variant has no versions", async () => {
    listSubmittable.mockResolvedValue({
      success: true,
      data: [{ id: "var-1", name: "Campus", versions: [] }],
    });
    render(<SubmitResumePicker attemptId="att-1" locked={false} onBound={vi.fn()} />);
    await userEvent.selectOptions(
      await screen.findByLabelText("Choose resume"),
      "var-1",
    );
    expect(
      await screen.findByTestId("submit-resume-picker-no-versions"),
    ).toHaveTextContent("This resume has no version available to bind yet.");
    expect(screen.getByRole("link", { name: "Open resume" })).toHaveAttribute(
      "href",
      "/dashboard/profile/resumes/var-1",
    );
    expect(screen.queryByLabelText("Choose version")).not.toBeInTheDocument();
  });

  it("keeps the archived historical timeline link pointing at the submitted version", async () => {
    const data: ApplicationTimelineDTO = {
      opportunityId: "job-1",
      timeZone: "Asia/Shanghai",
      attempts: [
        {
          id: "att-1",
          channelLabel: "Careers page",
          submittedAt: "2024-01-01T00:00:00.000Z",
          createdAt: "2024-01-01T00:00:00.000Z",
          archivedAt: null,
          currentStageCategory: "SUBMITTED",
          outcome: "ACTIVE",
          transferredFromAttemptId: null,
          transferredFrom: null,
          submittedResume: {
            id: "ver-sub",
            title: "Campus",
            versionNumber: 1,
            resumeVariantId: "var-archived",
            resumeVariantVersionId: "ver-sub",
          },
          steps: [],
        },
      ],
    };
    getTimeline.mockResolvedValue({ success: true, data });
    render(<ApplicationTimelineTab jobId="job-1" refreshKey={0} canMutate />);
    const link = await screen.findByTestId("view-submitted-resume-version");
    expect(link).toHaveAttribute(
      "href",
      "/dashboard/profile/resumes/var-archived?version=ver-sub",
    );
  });

  it("keeps the archived filter visible when active list is empty and hides non-restore actions on archived rows", async () => {
    listVariants
      .mockResolvedValueOnce({ success: true, data: [] })
      .mockResolvedValueOnce({
        success: true,
        data: [
          {
            id: "var-arch",
            name: "Archived Resume",
            targetJobOpportunityId: null,
            targetJobTitle: null,
            archivedAt: "2026-12-01T00:00:00.000Z",
            isDefault: false,
            updatedAt: "2026-12-01T00:00:00.000Z",
            currentVersion: { id: "ver-1", versionNumber: 1, status: "FROZEN" },
          },
        ],
      });

    const user = userEvent.setup();
    render(<ResumeVariantList />);
    const toggle = await screen.findByLabelText(/Show archived/);
    expect(toggle).not.toBeChecked();
    expect(screen.getByTestId("resume-variant-empty-state")).toBeInTheDocument();

    await user.click(toggle);
    await waitFor(() => expect(listVariants).toHaveBeenLastCalledWith({ includeArchived: true }));
    expect(await screen.findByText("Archived Resume")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Actions" }));
    expect(await screen.findByRole("menuitem", { name: "Unarchive" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Rename" })).not.toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Duplicate resume" })).not.toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Set as default resume" })).not.toBeInTheDocument();
  });

  it("offers Continue editing on legacy frozen current versions, shows snapshot return banner, and hides restore when archived", async () => {
    const user = userEvent.setup();

    getVariant.mockResolvedValue({
      success: true,
      data: { name: "Legacy", currentVersionId: "ver-frozen" },
    });
    listVersions.mockResolvedValue({
      success: true,
      data: [{ id: "ver-frozen", versionNumber: 1, status: "FROZEN", currentVersion: true }],
    });
    getVersion.mockResolvedValue({
      success: true,
      data: draftGraph({ id: "ver-frozen", status: "FROZEN" }),
    });
    vi.mocked(ensureResumeWorkingDraft).mockResolvedValue({ success: true, data: { id: "ver-draft" } });

    const { unmount } = render(<ResumeVariantWorkspace variantId="var-1" />);
    const continueBtn = await screen.findByRole("button", { name: "Continue editing" });
    expect(screen.queryByRole("button", { name: "Restore to working draft" })).not.toBeInTheDocument();
    await user.click(continueBtn);
    await waitFor(() => expect(ensureResumeWorkingDraft).toHaveBeenCalledWith("var-1"));
    unmount();

    vi.clearAllMocks();
    listMaterials.mockResolvedValue({ success: true, data: [] });
    getVariant.mockResolvedValue({
      success: true,
      data: { name: "Campus", currentVersionId: "ver-2" },
    });
    listVersions.mockResolvedValue({
      success: true,
      data: [
        { id: "ver-1", versionNumber: 1, status: "FROZEN", currentVersion: false },
        { id: "ver-2", versionNumber: 2, status: "DRAFT", currentVersion: true },
      ],
    });
    getVersion
      .mockResolvedValueOnce({ success: true, data: draftGraph({ id: "ver-1", versionNumber: 1, status: "FROZEN" }) })
      .mockResolvedValueOnce({ success: true, data: draftGraph({ id: "ver-2", versionNumber: 2, status: "DRAFT" }) });

    const second = render(<ResumeVariantWorkspace variantId="var-1" initialVersionId="ver-1" />);
    const banner = await screen.findByTestId("historical-snapshot-banner");
    expect(banner).toHaveTextContent("Viewing historical snapshot v1 (read-only)");
    expect(screen.getByRole("button", { name: "Restore to working draft" })).toBeInTheDocument();
    await user.click(within(banner).getByRole("button", { name: "Return to working draft" }));
    await waitFor(() => expect(getVersion).toHaveBeenCalledWith("ver-2"));
    second.unmount();

    vi.clearAllMocks();
    listMaterials.mockResolvedValue({ success: true, data: [] });
    getVariant.mockResolvedValue({
      success: true,
      data: { name: "Archived", currentVersionId: "ver-1" },
    });
    listVersions.mockResolvedValue({
      success: true,
      data: [{ id: "ver-1", versionNumber: 1, status: "FROZEN", currentVersion: true }],
    });
    getVersion.mockResolvedValue({
      success: true,
      data: draftGraph({
        id: "ver-1",
        status: "FROZEN",
        resumeVariant: { id: "var-1", name: "Archived", archivedAt: "2026-12-01T00:00:00.000Z" },
      }),
    });

    render(<ResumeVariantWorkspace variantId="var-1" />);
    expect(await screen.findByText(/Read-only/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Continue editing" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Restore to working draft" })).not.toBeInTheDocument();
  });

  it("preserves focus and typed characters in secondaryTitle when saving primaryTitle on blur", async () => {
    const user = userEvent.setup();
    getVariant.mockResolvedValue({ success: true, data: { name: "Campus", currentVersionId: "ver-1" } });
    listVersions.mockResolvedValue({ success: true, data: [{ id: "ver-1", versionNumber: 1, status: "DRAFT", currentVersion: true }] });
    const item = {
      id: "proj-item",
      itemKind: "PROJECT",
      careerMaterialItemId: null,
      materialTitleSnapshot: "Project Alpha",
      itemMetaSnapshot: JSON.stringify({
        primaryTitle: "Project Alpha",
        secondaryTitle: null,
        dateRangeText: null,
        locationText: null,
        summaryLine: null,
      }),
      sortOrder: 0,
      careerMaterialItem: null,
      expressions: [],
    };
    getVersion.mockResolvedValue({
      success: true,
      data: draftGraph({
        sections: [{ id: "sec-1", title: "Projects", systemKind: "PROJECTS", sortOrder: 0, items: [item] }],
      }),
    });
    let resolveSave!: (value: { success: true; data: Record<string, unknown> }) => void;
    vi.mocked(updateResumeSectionItemMeta).mockImplementationOnce(
      () => new Promise((done) => { resolveSave = done; }),
    );

    render(<ResumeVariantWorkspace variantId="var-1" />);
    const primaryInput = await screen.findByLabelText("Primary title (school/company/project)");
    const secondaryInput = screen.getByLabelText("Secondary title (degree/role)");

    await user.clear(primaryInput);
    await user.type(primaryInput, "Project Beta");
    await user.tab();
    expect(secondaryInput).toHaveFocus();
    await user.type(secondaryInput, "Lead");

    resolveSave({
      success: true,
      data: {
        ...item,
        materialTitleSnapshot: "Project Beta",
        itemMetaSnapshot: JSON.stringify({
          primaryTitle: "Project Beta",
          secondaryTitle: null,
          dateRangeText: null,
          locationText: null,
          summaryLine: null,
        }),
      },
    });

    await waitFor(() => expect(updateResumeSectionItemMeta).toHaveBeenCalledTimes(1));
    expect(secondaryInput).toHaveFocus();
    expect(secondaryInput).toHaveValue("Lead");
  });

  it("does not save header on focus-blur without edits", async () => {
    const user = userEvent.setup();
    getVariant.mockResolvedValue({ success: true, data: { name: "Campus", currentVersionId: "ver-1" } });
    listVersions.mockResolvedValue({ success: true, data: [{ id: "ver-1", versionNumber: 1, status: "DRAFT", currentVersion: true }] });
    getVersion.mockResolvedValue({
      success: true,
      data: draftGraph({
        headerSnapshot: JSON.stringify({ fullName: "Ada Lovelace", headline: null, email: null, phone: null, address: null, links: [] }),
      }),
    });

    render(<ResumeVariantWorkspace variantId="var-1" />);
    const fullNameInput = await screen.findByLabelText("Full name");
    await user.click(fullNameInput);
    await user.tab();

    expect(updateResumeHeaderSnapshot).not.toHaveBeenCalled();
  });
});
