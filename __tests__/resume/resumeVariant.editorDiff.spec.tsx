import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ResumeVariantWorkspace } from "@/components/career/resume-variant/ResumeVariantWorkspace";
import { ResumeBuilderDnd, BuilderSortable, BuilderSortableGroup, ResumeMaterialLibrary, builderDropFromCollision, mapMaterialItemCollisionToSection, shouldMapMaterialItemHitToSection } from "@/components/career/resume-variant/ResumeBuilderDnd";
import { ResumeVersionDiffView } from "@/components/career/resume-variant/ResumeVersionDiffView";
import { diffResumeVersions } from "@/lib/career/resumeVersionDiff";
import { toastError } from "@/lib/toast";
import {
  createResumeExpression,
  getResumeVariant,
  getResumeVariantVersion,
  listResumeCareerMaterials,
  listResumeTargetJobs,
  listResumeVariantVersions,
  reorderResumeExpressions,
  saveResumeVersionCheckpoint,
  setResumeContentHidden,
  syncResumeEducationSection,
  syncResumeMaterialTitle,
  updateResumeExpression,
} from "@/actions/resumeVariant.actions";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }));
vi.mock("@/lib/toast", () => ({ toastError: vi.fn(), toastSuccess: vi.fn() }));
vi.mock("@/actions/resumeVariant.actions", () => ({
  listResumeTargetJobs: vi.fn(async () => ({ success: true, data: [] })),
  setResumeContentHidden: vi.fn(),
  attachResumeMaterial: vi.fn(),
  addResumeEvidence: vi.fn(),
  syncResumeMaterialTitle: vi.fn(),
  updateResumeLayout: vi.fn(),
  updateResumeTargetJob: vi.fn(),
  compareResumeVersions: vi.fn(),
  createBlankResumeDraft: vi.fn(),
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
  findReusableResumeExport: vi.fn(async () => ({ success: true, data: null })),
}));

const getVariant = vi.mocked(getResumeVariant);
const listVersions = vi.mocked(listResumeVariantVersions);
const getVersion = vi.mocked(getResumeVariantVersion);
const listMaterials = vi.mocked(listResumeCareerMaterials);
const createExpression = vi.mocked(createResumeExpression);
const setHidden = vi.mocked(setResumeContentHidden);
const updateExpression = vi.mocked(updateResumeExpression);
const saveCheckpoint = vi.mocked(saveResumeVersionCheckpoint);

function expression(id: string, content: string, sortOrder = 0) {
  return { id, kind: "BULLET", content, sortOrder, evidenceStatus: "UNLINKED", evidenceLinks: [] };
}

function item(id = "item-1", expressions = [expression("exp-1", "Shipped a campus tool")]) {
  return {
    id,
    itemKind: "MANUAL",
    careerMaterialItemId: null,
    materialTitleSnapshot: "Compiler project",
    itemMetaSnapshot: JSON.stringify({ primaryTitle: "Compiler project", secondaryTitle: "", dateRangeText: "", locationText: "", summaryLine: "" }),
    sortOrder: 0,
    careerMaterialItem: null,
    expressions,
  };
}

function draftGraph(overrides: Record<string, unknown> = {}) {
  return {
    id: "ver-1",
    status: "DRAFT",
    layoutConfig: null,
    headerSnapshot: null,
    resumeVariant: { id: "var-1", name: "Campus", archivedAt: null },
    submittedAttempts: [],
    sections: [{ id: "sec-1", title: "Experience", systemKind: null, sortOrder: 0, items: [item()] }],
    ...overrides,
  };
}

function setupWorkspace(graph = draftGraph()) {
  getVariant.mockResolvedValue({ success: true, data: { name: "Campus", currentVersionId: "ver-1", targetJobOpportunityId: null } });
  listVersions.mockResolvedValue({ success: true, data: [{ id: "ver-1", versionNumber: 1, status: "DRAFT", currentVersion: true }] });
  getVersion.mockResolvedValue({ success: true, data: graph });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(listResumeTargetJobs).mockResolvedValue({ success: true, data: [] });
  listMaterials.mockResolvedValue({ success: true, data: [] });
});

describe("RW2 editor workspace", () => {
  it("uses a compact toolbar, collapsible library, added marker, and no permanent unlinked warning", async () => {
    const materialItem = { ...item(), careerMaterialItemId: "mat-1", careerMaterialItem: { id: "mat-1", title: "Compiler project", type: "PROJECT", archivedAt: null } };
    setupWorkspace(draftGraph({ sections: [{ id: "sec-1", title: "Experience", systemKind: null, sortOrder: 0, items: [materialItem] }] }));
    listMaterials.mockResolvedValue({ success: true, data: [
      { id: "mat-1", title: "Compiler project", type: "PROJECT", summary: "Built a compiler", evidence: [{ id: "ev-1", kind: "OUTCOME", content: "Reduced compile time" }] },
    ] });
    const user = userEvent.setup();
    render(<ResumeVariantWorkspace variantId="var-1" />);

    expect(await screen.findByTestId("resume-workspace-toolbar")).toBeInTheDocument();
    expect((await screen.findAllByText("Compiler project")).length).toBeGreaterThan(0);
    expect(screen.getByText("Added")).toBeInTheDocument();
    expect(screen.queryByText(/Not linked to supporting facts/)).not.toBeInTheDocument();
    expect(screen.queryByText(/AI polish/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Target job comparison/i)).not.toBeInTheDocument();

    expect(screen.getByRole("tablist")).toBeInTheDocument();
    expect(screen.getByTestId("resume-workspace-left-rail")).toHaveClass("lg:w-64");
    await user.click(screen.getByRole("button", { name: "Collapse material library" }));
    expect(screen.getByRole("button", { name: "Expand material library" })).toBeInTheDocument();
    expect(screen.getByTestId("resume-workspace-left-rail")).toHaveClass("lg:w-11");
    expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
    expect(screen.queryByText("Built a compiler")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Expand material library" }));
    expect(await screen.findByText("Built a compiler")).toBeInTheDocument();
    expect(screen.getByTestId("resume-workspace-left-rail")).toHaveClass("lg:w-64");
    expect(screen.getByRole("tablist")).toBeInTheDocument();
  });

  it("supports Enter creation, Shift+Enter newline, IME safety, empty Backspace, and multiline paste splitting", async () => {
    let created = 0;
    createExpression.mockImplementation(async (input: { content: string; kind?: string | null }) => ({
      success: true,
      data: { id: `real-exp-${++created}`, kind: input.kind ?? "BULLET", content: input.content, sortOrder: created, evidenceStatus: "UNLINKED", evidenceLinks: [] },
    }));
    setupWorkspace();
    render(<ResumeVariantWorkspace variantId="var-1" />);

    const first = (await screen.findAllByLabelText("Edit resume wording"))[0];
    expect(fireEvent.keyDown(first, { key: "Enter", shiftKey: true })).toBe(true);
    expect(screen.getAllByLabelText("Edit resume wording")).toHaveLength(1);
    expect(fireEvent.keyDown(first, { key: "Enter", isComposing: true })).toBe(true);
    expect(screen.getAllByLabelText("Edit resume wording")).toHaveLength(1);

    expect(fireEvent.keyDown(first, { key: "Enter" })).toBe(false);
    await waitFor(() => expect(screen.getAllByLabelText("Edit resume wording")).toHaveLength(2));
    let editors = screen.getAllByLabelText("Edit resume wording");
    await waitFor(() => expect(editors[1]).toHaveFocus());

    expect(fireEvent.keyDown(editors[1], { key: "Backspace" })).toBe(false);
    await waitFor(() => expect(screen.getAllByLabelText("Edit resume wording")).toHaveLength(1));
    expect(screen.getAllByLabelText("Edit resume wording")[0]).toHaveFocus();

    expect(fireEvent.keyDown(screen.getAllByLabelText("Edit resume wording")[0], { key: "Enter" })).toBe(false);
    await waitFor(() => expect(screen.getAllByLabelText("Edit resume wording")).toHaveLength(2));
    editors = screen.getAllByLabelText("Edit resume wording");
    fireEvent.paste(editors[1], { clipboardData: { getData: () => "single line" } });
    expect(screen.queryByTestId(/paste-split-/)).not.toBeInTheDocument();

    fireEvent.paste(editors[1], { clipboardData: { getData: () => "- first split\n- second split" } });
    expect(await screen.findByTestId(/paste-split-/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Split into 2 bullets" }));
    await waitFor(() => expect(screen.getAllByLabelText("Edit resume wording")).toHaveLength(3));
    expect(screen.getAllByLabelText("Edit resume wording").map((node) => (node as HTMLTextAreaElement).value)).toEqual(expect.arrayContaining(["first split", "second split"]));
    await waitFor(() => expect(createExpression).toHaveBeenCalledTimes(2));
    expect(createExpression).toHaveBeenCalledWith(expect.objectContaining({ itemId: "item-1", content: "first split" }));
    expect(createExpression).toHaveBeenCalledWith(expect.objectContaining({ itemId: "item-1", content: "second split" }));
  });

  it("binds a typed Enter-created row to its real id and coalesces edits while creation is pending", async () => {
    let finishCreate!: (value: Awaited<ReturnType<typeof createResumeExpression>>) => void;
    createExpression.mockImplementation(() => new Promise<Awaited<ReturnType<typeof createResumeExpression>>>((resolve) => { finishCreate = resolve; }));
    updateExpression.mockResolvedValue({ success: true, data: {} });
    setupWorkspace();
    render(<ResumeVariantWorkspace variantId="var-1" />);

    const first = (await screen.findAllByLabelText("Edit resume wording"))[0];
    fireEvent.keyDown(first, { key: "Enter" });
    await waitFor(() => expect(screen.getAllByLabelText("Edit resume wording")).toHaveLength(2));
    const temporaryEditor = screen.getAllByLabelText("Edit resume wording")[1];
    fireEvent.change(temporaryEditor, { target: { value: "first version" } });
    fireEvent.blur(temporaryEditor);
    await waitFor(() => expect(createExpression).toHaveBeenCalledTimes(1));

    fireEvent.change(screen.getAllByLabelText("Edit resume wording")[1], { target: { value: "first version plus" } });
    fireEvent.blur(screen.getAllByLabelText("Edit resume wording")[1]);
    finishCreate({ success: true, data: { id: "real-new-expression", kind: "BULLET", content: "first version", sortOrder: 1, evidenceStatus: "UNLINKED", evidenceLinks: [] } });

    await waitFor(() => expect(updateExpression).toHaveBeenCalledWith({ expressionId: "real-new-expression", content: "first version plus", kind: "BULLET" }));
    expect(createExpression).toHaveBeenCalledTimes(1);
  });

  it("shows blur edits immediately and restores the confirmed wording when the server fails", async () => {
    let finishUpdate!: (value: Awaited<ReturnType<typeof updateResumeExpression>>) => void;
    updateExpression.mockImplementation(() => new Promise<Awaited<ReturnType<typeof updateResumeExpression>>>((resolve) => { finishUpdate = resolve; }));
    setupWorkspace();
    const user = userEvent.setup();
    render(<ResumeVariantWorkspace variantId="var-1" />);
    const editor = (await screen.findAllByLabelText("Edit resume wording"))[0];

    await user.clear(editor);
    await user.type(editor, "Shipped a scaled campus platform");
    fireEvent.blur(editor);
    expect((screen.getAllByLabelText("Edit resume wording")[0] as HTMLTextAreaElement).value).toBe("Shipped a scaled campus platform");
    await waitFor(() => expect(updateExpression).toHaveBeenCalledWith(expect.objectContaining({ expressionId: "exp-1", content: "Shipped a scaled campus platform" })));

    finishUpdate({ success: false, message: "server rejected edit" });
    await waitFor(() => expect((screen.getAllByLabelText("Edit resume wording")[0] as HTMLTextAreaElement).value).toBe("Shipped a campus tool"));
    expect(toastError).toHaveBeenCalledWith("server rejected edit", undefined, { sticky: true });
  });

  it("waits for queued wording saves before saving a snapshot", async () => {
    let finishUpdate!: (value: Awaited<ReturnType<typeof updateResumeExpression>>) => void;
    updateExpression.mockImplementation(() => new Promise<Awaited<ReturnType<typeof updateResumeExpression>>>((resolve) => { finishUpdate = resolve; }));
    saveCheckpoint.mockResolvedValue({ success: true, data: { workingDraftId: "ver-1" } });
    setupWorkspace();
    const user = userEvent.setup();
    render(<ResumeVariantWorkspace variantId="var-1" />);
    const editor = (await screen.findAllByLabelText("Edit resume wording"))[0];

    fireEvent.change(editor, { target: { value: "Queued wording edit" } });
    fireEvent.blur(editor);
    await waitFor(() => expect(updateExpression).toHaveBeenCalled());
    await user.click(screen.getByRole("button", { name: "Save snapshot" }));
    await user.click(screen.getAllByRole("button", { name: "Save snapshot" }).at(-1)!);
    expect(saveCheckpoint).not.toHaveBeenCalled();

    finishUpdate({ success: true, data: {} });
    await waitFor(() => expect(saveCheckpoint).toHaveBeenCalledWith({ versionId: "ver-1", label: null }));
  });

  it("updates hidden state and preview optimistically, then rolls back with a sticky error on failure", async () => {
    setHidden.mockResolvedValue({ success: false, message: "server rejected hide" });
    setupWorkspace();
    render(<ResumeVariantWorkspace variantId="var-1" />);
    const preview = await screen.findByTestId("resume-paged-preview");
    expect(within(preview).getAllByText("Shipped a campus tool").length).toBeGreaterThan(0);

    const editorRow = document.querySelector('[data-expression-id="exp-1"]') as HTMLElement;
    fireEvent.click(within(editorRow).getByRole("button", { name: "Hide" }));
    expect(editorRow).toHaveAttribute("data-hidden", "true");
    expect(within(preview).queryAllByText("Shipped a campus tool")).toHaveLength(0);

    await waitFor(() => expect(editorRow).toHaveAttribute("data-hidden", "false"));
    expect(within(preview).getAllByText("Shipped a campus tool").length).toBeGreaterThan(0);
    expect(toastError).toHaveBeenCalledWith("server rejected hide", undefined, { sticky: true });
  });

  it("reorders persisted expressions when Enter inserts a new bullet between existing bullets", async () => {
    const reorderExpressions = vi.mocked(reorderResumeExpressions);
    reorderExpressions.mockResolvedValue({ success: true, data: {} });
    createExpression.mockResolvedValue({
      success: true,
      data: { id: "exp-inserted", kind: "BULLET", content: "Middle bullet", sortOrder: 2, evidenceStatus: "UNLINKED", evidenceLinks: [] },
    });
    setupWorkspace(draftGraph({
      sections: [{
        id: "sec-1",
        title: "Experience",
        systemKind: "EXPERIENCE",
        sortOrder: 0,
        hiddenAt: null,
        items: [item("item-1", [expression("exp-1", "First bullet", 0), expression("exp-2", "Second bullet", 1)])],
      }],
    }));
    render(<ResumeVariantWorkspace variantId="var-1" />);

    const editors = await screen.findAllByLabelText("Edit resume wording");
    fireEvent.keyDown(editors[0], { key: "Enter" });
    await waitFor(() => expect(screen.getAllByLabelText("Edit resume wording")).toHaveLength(3));
    const inserted = screen.getAllByLabelText("Edit resume wording")[1];
    fireEvent.change(inserted, { target: { value: "Middle bullet" } });
    fireEvent.blur(inserted);

    await waitFor(() => expect(createExpression).toHaveBeenCalledWith({ itemId: "item-1", content: "Middle bullet", kind: "BULLET" }));
    await waitFor(() => expect(reorderExpressions).toHaveBeenCalledWith({
      itemId: "item-1",
      orderedIds: ["exp-1", "exp-inserted", "exp-2"],
    }));
  });

  it("refreshes the workspace graph after syncing education or material item metadata", async () => {
    const syncEducation = vi.mocked(syncResumeEducationSection);
    const syncMaterial = vi.mocked(syncResumeMaterialTitle);
    syncEducation.mockResolvedValue({ success: true, data: [] });
    syncMaterial.mockResolvedValue({ success: true, data: {} });

    const eduItem = {
      id: "item-edu",
      itemKind: "EDUCATION",
      careerMaterialItemId: "mat-edu",
      materialTitleSnapshot: "Old School",
      itemMetaSnapshot: JSON.stringify({ primaryTitle: "Old School", secondaryTitle: "BSc", dateRangeText: "", locationText: "", summaryLine: "" }),
      sortOrder: 0,
      hiddenAt: null,
      careerMaterialItem: { id: "mat-edu", title: "Old School", type: "EDUCATION", archivedAt: null },
      expressions: [],
    };
    const updatedEduItem = {
      ...eduItem,
      materialTitleSnapshot: "Synced University",
      itemMetaSnapshot: JSON.stringify({ primaryTitle: "Synced University", secondaryTitle: "MSc", dateRangeText: "", locationText: "", summaryLine: "" }),
    };

    getVariant.mockResolvedValue({ success: true, data: { name: "Campus", currentVersionId: "ver-1", targetJobOpportunityId: null } });
    listVersions.mockResolvedValue({ success: true, data: [{ id: "ver-1", versionNumber: 1, status: "DRAFT", currentVersion: true, label: null, frozenAt: null, createdAt: "2026-12-01T00:00:00.000Z", submittedAttempts: [] }] });
    listMaterials.mockResolvedValue({ success: true, data: [] });
    getVersion
      .mockResolvedValueOnce({
        success: true,
        data: {
          id: "ver-1", versionNumber: 1, status: "DRAFT", headerSnapshot: null, layoutConfig: null,
          resumeVariant: { id: "var-1", name: "Campus", archivedAt: null }, submittedAttempts: [],
          sections: [{ id: "sec-edu", title: "Education", systemKind: "EDUCATION", sortOrder: 0, hiddenAt: null, items: [eduItem] }],
        },
      })
      .mockResolvedValueOnce({
        success: true,
        data: {
          id: "ver-1", versionNumber: 1, status: "DRAFT", headerSnapshot: null, layoutConfig: null,
          resumeVariant: { id: "var-1", name: "Campus", archivedAt: null }, submittedAttempts: [],
          sections: [{ id: "sec-edu", title: "Education", systemKind: "EDUCATION", sortOrder: 0, hiddenAt: null, items: [updatedEduItem] }],
        },
      })
      .mockResolvedValueOnce({
        success: true,
        data: {
          id: "ver-1", versionNumber: 1, status: "DRAFT", headerSnapshot: null, layoutConfig: null,
          resumeVariant: { id: "var-1", name: "Campus", archivedAt: null }, submittedAttempts: [],
          sections: [{
            id: "sec-edu", title: "Education", systemKind: "EDUCATION", sortOrder: 0, hiddenAt: null,
            items: [{ ...updatedEduItem, materialTitleSnapshot: "Material Synced Title", itemMetaSnapshot: JSON.stringify({ primaryTitle: "Material Synced Title", secondaryTitle: "MSc", dateRangeText: "", locationText: "", summaryLine: "" }) }],
          }],
        },
      });

    render(<ResumeVariantWorkspace variantId="var-1" />);
    expect(await screen.findByDisplayValue("Old School")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Sync from career profile" }));
    await waitFor(() => expect(syncEducation).toHaveBeenCalledWith("sec-edu"));
    await waitFor(() => expect(screen.getByDisplayValue("Synced University")).toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: "Sync material title" }));
    await waitFor(() => expect(syncMaterial).toHaveBeenCalledWith("item-edu"));
    await waitFor(() => expect(screen.getByDisplayValue("Material Synced Title")).toBeInTheDocument());
  });
});

describe("RW2 drag and drop structure", () => {
  it("keeps library cards whole-card draggable without translating the original node", () => {
    render(
      <ResumeBuilderDnd disabled={false} onSort={vi.fn()} onAttach={vi.fn()} onMoveItem={vi.fn()}>
        <ResumeMaterialLibrary
          materials={[{ id: "mat-1", title: "Compiler project", type: "PROJECT", summary: "Built a compiler", evidence: [] }]}
          sections={[{ id: "sec-1", title: "Experience" }]}
          disabled={false}
          onAdd={vi.fn()}
          addedMaterialIds={new Set(["mat-1"])}
        />
      </ResumeBuilderDnd>,
    );
    const card = screen.getByTestId("library-entry-mat-1");
    expect(card.className).toContain("cursor-grab");
    expect(card.getAttribute("style") ?? "").not.toContain("translate");
    expect(screen.getByText("Added")).toBeInTheDocument();
  });

  it("uses a non-overlapping drag handle column and maps material item hits to their section", () => {
    render(
      <ResumeBuilderDnd disabled={false} onSort={vi.fn()} onAttach={vi.fn()} onMoveItem={vi.fn()}>
        <BuilderSortableGroup ids={["row-1"]}>
          <BuilderSortable data={{ id: "row-1", kind: "expression", parentId: "item-1", orderedIds: ["row-1"], label: "Row one" }} disabled={false}>
            <div>Row one</div>
          </BuilderSortable>
        </BuilderSortableGroup>
      </ResumeBuilderDnd>,
    );
    const handle = screen.getByLabelText(/Drag to assemble or reorder/);
    expect(handle.className).not.toContain("absolute");
    expect(shouldMapMaterialItemHitToSection(
      { kind: "material", materialId: "mat-1" },
      { kind: "item", id: "item-1", parentId: "sec-1", orderedIds: [] },
    )).toBe(true);
    expect(shouldMapMaterialItemHitToSection(
      { kind: "material", materialId: "mat-1", evidenceId: "ev-1" },
      { kind: "item", id: "item-1", parentId: "sec-1", orderedIds: [] },
    )).toBe(false);

    const sectionContainer = { id: "sec-1", data: { current: { kind: "section", id: "sec-1", parentId: "ver-1", orderedIds: [] } } };
    const itemContainer = { id: "item-1", data: { current: { kind: "item", id: "item-1", parentId: "sec-1", orderedIds: [] } } };
    const itemCollision = { id: "item-1", data: { droppableContainer: itemContainer, value: 0 } };
    expect(builderDropFromCollision(itemCollision as never)).toMatchObject({ id: "item-1", parentId: "sec-1" });
    expect(mapMaterialItemCollisionToSection(
      { kind: "material", materialId: "mat-1" },
      [itemCollision as never],
      [sectionContainer as never, itemContainer as never],
    )?.id).toBe("sec-1");
  });

  it("shows a DragOverlay preview while keyboard-dragging a builder row", async () => {
    render(
      <ResumeBuilderDnd disabled={false} onSort={vi.fn()} onAttach={vi.fn()} onMoveItem={vi.fn()}>
        <BuilderSortableGroup ids={["row-1"]}>
          <BuilderSortable data={{ id: "row-1", kind: "expression", parentId: "item-1", orderedIds: ["row-1"], label: "Row one" }} disabled={false}>
            <div>Row one</div>
          </BuilderSortable>
        </BuilderSortableGroup>
      </ResumeBuilderDnd>,
    );
    fireEvent.keyDown(screen.getByLabelText(/Drag to assemble or reorder/), { code: "Space" });
    expect(await screen.findByTestId("resume-drag-overlay")).toHaveTextContent("Row one");
  });
});

describe("RW2 readable diff view", () => {
  it("groups inline word diff entries by section and item without exposing sortOrder", () => {
    const baseSection = (content: string) => ({
      id: "sec-1",
      title: "Experience",
      sortOrder: 0,
      hiddenAt: null,
      items: [{
        id: "item-1",
        itemKind: "MANUAL",
        careerMaterialItemId: null,
        materialTitleSnapshot: "Compiler project",
        itemMetaSnapshot: null,
        sortOrder: 0,
        hiddenAt: null,
        careerMaterialItem: null,
        expressions: [{ id: "exp-1", kind: "BULLET", content, sortOrder: 0, hiddenAt: null, evidenceStatus: "UNLINKED", evidenceLinks: [] }],
      }],
    });
    const before = { id: "v1", headerSnapshot: null, layoutConfig: null, sections: [baseSection("Built a compiler")] };
    const after = { id: "v2", headerSnapshot: null, layoutConfig: null, sections: [baseSection("Built a fast compiler")] };
    const changes = diffResumeVersions(before as never, after as never);
    const { container } = render(<ResumeVersionDiffView changes={changes} before={before as never} after={after as never} />);
    expect(screen.getByTestId("resume-version-diff-view")).toBeInTheDocument();
    expect(screen.getByText("Experience")).toBeInTheDocument();
    expect(screen.getAllByText("Compiler project").length).toBeGreaterThan(0);
    expect(container.querySelector("ins")).toHaveTextContent("fast");
    expect(container.textContent).not.toContain("sortOrder");
  });
});
