import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ResumeExportControl } from "@/components/career/resume-variant/ResumeExportControl";
import { ResumePreview } from "@/components/career/resume-variant/ResumePreview";
import { ResumeVariantWorkspace } from "@/components/career/resume-variant/ResumeVariantWorkspace";
import { ResumePrintReady } from "@/components/career/resume-variant/ResumePrintReady";
import * as actions from "@/actions/resumeVariant.actions";
import { translate } from "@/i18n/translate";

vi.mock("@/i18n", () => {
  const t = (key: string) => translate("en", key);
  return { useI18n: () => ({ t }) };
});
vi.mock("@/lib/toast", () => ({ toastError: vi.fn(), toastSuccess: vi.fn() }));
vi.mock("@/actions/resumeVariant.actions", () => ({
  listResumeTargetJobs: vi.fn(async () => ({ success: true, data: [] })),
  setResumeContentHidden: vi.fn(), attachResumeMaterial: vi.fn(), addResumeEvidence: vi.fn(), syncResumeMaterialTitle: vi.fn(), updateResumeLayout: vi.fn(), updateResumeTargetJob: vi.fn(), compareResumeVersions: vi.fn(),
  ensureResumeWorkingDraft: vi.fn(), saveResumeVersionCheckpoint: vi.fn(), restoreResumeSnapshotToWorkingDraft: vi.fn(),
  findReusableResumeExport: vi.fn(),
  moveResumeSectionItem: vi.fn(), deleteResumeVersion: vi.fn(),
  getResumeVariant: vi.fn(), getResumeVariantVersion: vi.fn(), listResumeVariantVersions: vi.fn(),
  createResumeExpression: vi.fn(), createResumeSection: vi.fn(),
  createResumeSectionItem: vi.fn(), deleteResumeExpression: vi.fn(), deleteResumeSection: vi.fn(),
  deleteResumeSectionItem: vi.fn(), listResumeCareerMaterials: vi.fn(), reorderResumeExpressions: vi.fn(),
  reorderResumeSectionItems: vi.fn(), reorderResumeSections: vi.fn(), replaceResumeExpressionEvidence: vi.fn(),
  updateResumeExpression: vi.fn(), updateResumeHeaderSnapshot: vi.fn(), updateResumeSection: vi.fn(),
}));
const artifact = { id: "artifact-1", fileName: "张三_校园.pdf" };
const pdf = new Uint8Array([37, 80, 68, 70, 45]);
const bridge = {
  printToPDF: vi.fn(),
  readPreviewPreferences: vi.fn(() => null),
  writePreviewPreferences: vi.fn((raw: string) => raw),
};
let downloadClick: ReturnType<typeof vi.spyOn>;

function jsonResponse(value: unknown) {
  return { ok: true, json: async () => value };
}
function blobResponse(blob: Blob, fileName?: string) {
  return {
    ok: true,
    blob: async () => blob,
    headers: { get: (name: string) => name.toLowerCase() === "content-disposition" && fileName ? `attachment; filename*=UTF-8''${encodeURIComponent(fileName)}` : null },
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(actions.listResumeCareerMaterials).mockResolvedValue({ success: true, data: [] });
  vi.mocked(actions.listResumeTargetJobs).mockResolvedValue({ success: true, data: [] });
  window.vocatryaResume = bridge;
  bridge.printToPDF.mockResolvedValue({ ok: true, bytes: pdf });
  vi.mocked(actions.findReusableResumeExport).mockResolvedValue({ success: true, data: null });
  vi.stubGlobal("fetch", vi.fn(async (url: string, options?: RequestInit) => {
    if (options?.method === "POST" && String(url).includes("format=DOCX") && String(url).includes("ephemeral=1")) {
      return blobResponse(new Blob([pdf]), "张三_校园.docx");
    }
    if (options?.method === "POST" && String(url).includes("format=DOCX")) return jsonResponse({ ...artifact, fileName: "张三_校园.docx" });
    if (options?.method === "POST") return jsonResponse(artifact);
    return blobResponse(new Blob([pdf], { type: "application/pdf" }));
  }));
  URL.createObjectURL = vi.fn(() => "blob:stored-artifact");
  URL.revokeObjectURL = vi.fn();
  downloadClick = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
});
afterEach(() => { delete window.vocatryaResume; vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function control(status = "FROZEN", archived = false) {
  render(<ResumeExportControl versionId="version-1" status={status} archived={archived} fileBaseName="张三_校园" />);
  return { button: screen.getByRole("button", { name: archived ? "Download PDF" : "Export PDF" }) };
}

it("disables PDF export with an explanation outside Electron", () => {
  delete window.vocatryaResume;
  const { button } = control();
  expect(button).toBeDisabled();
  expect(screen.getByText("PDF export is available in the desktop app only.")).toBeInTheDocument();
  expect(fetch).not.toHaveBeenCalled();
});

it.each(["FROZEN", "SUBMITTED"])("renders, persists, then downloads stored PDF bytes for %s", async (status) => {
  const { button } = control(status);
  fireEvent.click(button);
  await waitFor(() => expect(downloadClick).toHaveBeenCalledOnce());
  expect(bridge.printToPDF).toHaveBeenCalledWith("version-1");
  expect(fetch).toHaveBeenNthCalledWith(1, "/api/profile/resume-artifacts?versionId=version-1", expect.objectContaining({ method: "POST", headers: { "Content-Type": "application/pdf" } }));
  expect(fetch).toHaveBeenNthCalledWith(2, "/api/profile/resume-artifacts/artifact-1", { cache: "no-store" });
  expect(downloadClick.mock.instances[0]).toHaveAttribute("download", artifact.fileName);
});

it("reuses a stored artifact without printing or persisting, including archived variants", async () => {
  vi.mocked(actions.findReusableResumeExport).mockResolvedValue({ success: true, data: artifact });
  const { button } = control("FROZEN", true);
  fireEvent.click(button);
  await waitFor(() => expect(downloadClick).toHaveBeenCalledOnce());
  expect(bridge.printToPDF).not.toHaveBeenCalled();
  expect(fetch).toHaveBeenCalledOnce();
});

it("refuses new artifacts on an archived draft", async () => {
  const { button } = control("DRAFT", true);
  fireEvent.click(button);
  expect(await screen.findByRole("alert")).toHaveTextContent("This archived resume has no stored PDF");
  expect(bridge.printToPDF).not.toHaveBeenCalled();
});

it("exports an editable draft PDF directly without freezing or persisting an artifact", async () => {
  const { button } = control("DRAFT");
  fireEvent.click(button);
  await waitFor(() => expect(downloadClick).toHaveBeenCalledOnce());
  expect(bridge.printToPDF).toHaveBeenCalledWith("version-1");
  expect(fetch).not.toHaveBeenCalled();
  expect(downloadClick.mock.instances[0]).toHaveAttribute("download", "张三_校园.pdf");
  expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
});

it.each(["print_failed", "load_failed", "timeout"])("reports render failure %s with retry", async (code) => {
  bridge.printToPDF.mockResolvedValue({ ok: false, code });
  const { button } = control();
  fireEvent.click(button);
  expect(await screen.findByRole("alert")).toHaveTextContent(code === "timeout" ? "timed out" : "Could not render");
  expect(screen.getByRole("button", { name: "Export PDF" })).toBeEnabled();
});

it("reports persistent save failure distinctly", async () => {
  vi.mocked(fetch).mockResolvedValue({ ok: false } as Response);
  const { button } = control();
  fireEvent.click(button);
  expect(await screen.findByRole("alert")).toHaveTextContent("Could not save the PDF");
});

it("reports lookup failure before rendering and generic download failure after reuse", async () => {
  vi.mocked(actions.findReusableResumeExport).mockResolvedValueOnce({ success: false, message: "lookup failed" });
  const { button } = control();
  fireEvent.click(button);
  expect(await screen.findByRole("alert")).toHaveTextContent("Could not check for a stored PDF");
  expect(bridge.printToPDF).not.toHaveBeenCalled();
  vi.mocked(actions.findReusableResumeExport).mockResolvedValueOnce({ success: true, data: artifact });
  vi.mocked(fetch).mockResolvedValueOnce({ ok: false, json: async () => ({ error: "failed" }) } as Response);
  fireEvent.click(button);
  await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Could not download the stored PDF"));
});

it("reports missing stored bytes distinctly", async () => {
  vi.mocked(actions.findReusableResumeExport).mockResolvedValue({ success: true, data: artifact });
  vi.mocked(fetch).mockResolvedValue({ ok: false, json: async () => ({ code: "ARTIFACT_BYTES_MISSING" }) } as Response);
  const { button } = control();
  fireEvent.click(button);
  expect(await screen.findByRole("alert")).toHaveTextContent("The stored PDF is missing");
});

it("shows progress and locks double clicks through persistence", async () => {
  let resolvePrint!: (value: { ok: true; bytes: Uint8Array }) => void;
  bridge.printToPDF.mockImplementation(() => new Promise((resolve) => { resolvePrint = resolve; }));
  const { button } = control();
  fireEvent.click(button); fireEvent.click(button);
  await screen.findByRole("button", { name: "Rendering PDF…" });
  expect(screen.getByRole("button", { name: "Rendering PDF…" })).toBeDisabled();
  expect(bridge.printToPDF).toHaveBeenCalledOnce();
  await act(async () => { resolvePrint({ ok: true, bytes: pdf }); });
  await waitFor(() => expect(downloadClick).toHaveBeenCalledOnce());
});

it("keeps a failed draft export editable and retries without any freeze step", async () => {
  const graph = { id: "version-1", status: "DRAFT", layoutConfig: null, headerSnapshot: null, resumeVariant: { id: "variant-1", name: "Campus", archivedAt: null }, submittedAttempts: [], sections: [] };
  vi.mocked(actions.getResumeVariant).mockResolvedValue({ success: true, data: { name: "Campus", currentVersionId: "version-1" } });
  vi.mocked(actions.listResumeVariantVersions).mockResolvedValue({ success: true, data: [{ id: "version-1", versionNumber: 1, status: "DRAFT", currentVersion: true }] });
  vi.mocked(actions.getResumeVariantVersion).mockResolvedValue({ success: true, data: graph });
  bridge.printToPDF.mockResolvedValueOnce({ ok: false, code: "print_failed" }).mockResolvedValueOnce({ ok: true, bytes: pdf });
  render(<ResumeVariantWorkspace variantId="variant-1" />);
  fireEvent.click(await screen.findByRole("button", { name: "Export PDF" }));
  await screen.findByRole("alert");
  expect(screen.getByRole("button", { name: "Save snapshot" })).toBeInTheDocument();
  expect(actions.saveResumeVersionCheckpoint).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Export PDF" }));
  await waitFor(() => expect(downloadClick).toHaveBeenCalledOnce());
  expect(bridge.printToPDF).toHaveBeenCalledTimes(2);
  expect(actions.saveResumeVersionCheckpoint).not.toHaveBeenCalled();
});

const sections = [{ id: "section", title: "经历", items: [{ id: "item", materialTitleSnapshot: "编译器", careerMaterialItem: { title: "Live renamed title" }, expressions: [{ id: "expression", sortOrder: 0, content: "开发中文简历" }, { id: "empty", sortOrder: 1, content: "   " }] }] }];
it("print preview keeps resume content and omits preview notice, placeholders and empty expressions", () => {
  render(<ResumePreview print headerSnapshot='{"fullName":"张三"}' sections={sections} />);
  const preview = screen.getByTestId("resume-print-preview");
  for (const text of ["张三", "经历", "编译器", "开发中文简历"]) expect(preview).toHaveTextContent(text);
  expect(preview).not.toHaveTextContent(translate("en", "resumeVariants.previewReadOnly"));
  expect(preview).not.toHaveTextContent(translate("en", "applicationProfile.emptyValue"));
  expect(preview).not.toHaveTextContent("Live renamed title");
  expect(preview.querySelectorAll("li")).toHaveLength(1);
  expect(within(preview).queryByRole("button")).not.toBeInTheDocument();
});
it("default preview retains its existing notice, placeholder and empty expressions", () => {
  render(<ResumePreview headerSnapshot={null} sections={sections} />);
  const preview = screen.getByTestId("resume-browser-preview");
  expect(preview).toHaveTextContent(translate("en", "resumeVariants.previewReadOnly"));
  expect(preview).toHaveTextContent(translate("en", "applicationProfile.emptyValue"));
  expect(preview.querySelectorAll("li")).toHaveLength(2);
});
it("print preview with an empty header has no placeholder", () => {
  render(<ResumePreview print headerSnapshot={null} sections={[]} />);
  expect(screen.getByTestId("resume-print-preview").textContent).toBe("");
});
it("signals readiness only after fonts resolve and clears it on unmount", async () => {
  let ready!: () => void;
  const fonts = { ready: new Promise<void>((resolve) => { ready = resolve; }) };
  Object.defineProperty(document, "fonts", { configurable: true, value: fonts });
  const { unmount } = render(<><ResumePreview print headerSnapshot={null} sections={[]} /><ResumePrintReady versionId="version-1" /></>);
  expect(document.documentElement.dataset.resumePrintReady).toBeUndefined();
  await act(async () => { ready(); });
  expect(document.documentElement.dataset.resumePrintReady).toBe("version-1");
  unmount();
  expect(document.documentElement.dataset.resumePrintReady).toBeUndefined();
});

it("keeps the draft unexported when flushing edits before export fails", async () => {
  const beforeExport = vi.fn(async () => false);
  render(<ResumeExportControl versionId="version-1" status="DRAFT" archived={false} beforeExport={beforeExport} />);
  fireEvent.click(screen.getByRole("button", { name: "Export PDF" }));
  await waitFor(() => expect(beforeExport).toHaveBeenCalledOnce());
  expect(bridge.printToPDF).not.toHaveBeenCalled();
});

it("exports draft DOCX through the ephemeral server endpoint without persistence", async () => {
  const user = userEvent.setup();
  control("DRAFT");
  await user.click(screen.getByRole("button", { name: "Export options" }));
  await user.click(await screen.findByRole("menuitem", { name: "Export DOCX" }));
  await waitFor(() => expect(downloadClick).toHaveBeenCalledOnce());
  expect(fetch).toHaveBeenCalledWith("/api/profile/resume-artifacts?versionId=version-1&format=DOCX&ephemeral=1", { method: "POST" });
  expect(downloadClick.mock.instances[0]).toHaveAttribute("download", "张三_校园.docx");
});

it("exports immutable DOCX through the persistent artifact flow", async () => {
  const user = userEvent.setup();
  control("FROZEN");
  await user.click(screen.getByRole("button", { name: "Export options" }));
  await user.click(await screen.findByRole("menuitem", { name: "Export DOCX" }));
  await waitFor(() => expect(downloadClick).toHaveBeenCalledOnce());
  expect(fetch).toHaveBeenNthCalledWith(1, "/api/profile/resume-artifacts?versionId=version-1&format=DOCX", { method: "POST" });
  expect(fetch).toHaveBeenNthCalledWith(2, "/api/profile/resume-artifacts/artifact-1", { cache: "no-store" });
});
