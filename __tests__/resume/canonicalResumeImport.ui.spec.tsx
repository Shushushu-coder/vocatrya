import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";
import { CanonicalResumeImport } from "@/components/career/resume-variant/CanonicalResumeImport";
import zhCN from "@/i18n/messages/zh-CN.json";
import en from "@/i18n/messages/en.json";
import { importFixture, importRawText } from "../helpers/canonicalImportFixture";
import ResumeVariantsPage from "@/app/dashboard/profile/resumes/page";
const mocks = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn(), fetch: vi.fn(), runtime: vi.fn() }));
let searchParams = new URLSearchParams();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: mocks.push, replace: mocks.replace }), usePathname: () => "/dashboard/profile/resumes", useSearchParams: () => searchParams }));
vi.mock("@/i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock("@/i18n/server", () => ({ getServerI18n: async () => ({ t: (key: string) => key }) }));
vi.mock("@/actions/career.runtime", () => ({ getCareerRuntimeSnapshot: mocks.runtime }));
vi.mock("@/components/career/CareerRuntimeNotice", () => ({ CareerRuntimeNotice: () => null }));
vi.mock("@/actions/resumeVariant.actions", () => ({ listResumeVariants: async () => ({ success: true, data: [] }), archiveResumeVariant: vi.fn(), createResumeVariant: vi.fn(), renameResumeVariant: vi.fn() }));
const preview = { parsed: importFixture, rawText: importRawText, name: "Synthetic", approval: "signed",
  summary: { created: 4, reused: 0, conflicts: ["phone"] } };
beforeEach(() => { searchParams = new URLSearchParams(); vi.stubGlobal("fetch", mocks.fetch); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const choose = async () => {
  fireEvent.click(screen.getByText("canonicalImport.open"));
  fireEvent.change(screen.getByLabelText("canonicalImport.choose"), { target: { files: [new File(["%PDF"], "Synthetic.pdf", { type: "application/pdf" })] } });
  fireEvent.click(await screen.findByText("canonicalImport.start"));
};

it("keeps validation retry copy format-specific and bilingual without PDF conversion advice for PDFs", () => {
  expect(zhCN.canonicalImport.errors.IMPORT_VALIDATION_FAILED_PDF).not.toContain("导出");
  expect(en.canonicalImport.errors.IMPORT_VALIDATION_FAILED_PDF).not.toMatch(/export/i);
  expect(zhCN.canonicalImport.errors.IMPORT_VALIDATION_FAILED_DOCX).toContain("导出为 PDF");
  expect(en.canonicalImport.errors.IMPORT_VALIDATION_FAILED_DOCX).toMatch(/export the Word file as a PDF/i);
  expect(zhCN.canonicalImport.retryBillingHint).toContain("额度");
  expect(en.canonicalImport.retryBillingHint).toMatch(/credit/i);
});

it("ignores the removed toolbar deep link and still opens from its own import button", () => {
  searchParams = new URLSearchParams("import-resume=true");
  mocks.fetch.mockClear();
  render(<CanonicalResumeImport />);
  expect(screen.queryByLabelText("canonicalImport.choose")).toBeNull();
  fireEvent.click(screen.getByText("canonicalImport.open"));
  expect(screen.getByLabelText("canonicalImport.choose")).toBeInTheDocument();
  expect(mocks.replace).not.toHaveBeenCalled();
  expect(mocks.fetch).not.toHaveBeenCalled();
});
it("fresh/full canonical list exposes Import Resume; legacy runtime does not", async () => {
  mocks.runtime.mockResolvedValue({ origin: "fresh", mode: "AB_ENABLED", rolloutScope: "full" });
  render(await ResumeVariantsPage());
  expect(screen.getByText("canonicalImport.open")).toBeVisible();
  cleanup();
  mocks.runtime.mockResolvedValue({ origin: "legacy", mode: "LEGACY_ONLY", rolloutScope: "none" });
  render(await ResumeVariantsPage());
  expect(screen.queryByText("canonicalImport.open")).not.toBeInTheDocument();
});
it("shows upload/loading/review and cancel discards the draft without confirm", async () => {
  let resolve!: (response: unknown) => void;
  mocks.fetch.mockImplementation(() => new Promise((done) => { resolve = done; }));
  render(<CanonicalResumeImport />); await choose();
  expect(screen.getByRole("status")).toHaveTextContent("canonicalImport.stage.uploading");
  resolve({ ok: true, json: async () => preview });
  await screen.findByTestId("canonical-import-review");
  expect(screen.getByText(/canonicalImport.conflicts/)).toBeInTheDocument();
  expect(screen.getAllByText(/P95 从 480ms 降至 120ms/).length).toBeGreaterThan(0);
  fireEvent.click(screen.getByText("common.cancel"));
  expect(screen.queryByTestId("canonical-import-review")).not.toBeInTheDocument();
  expect(mocks.fetch).toHaveBeenCalledTimes(1);
});
it("confirms only once despite double click and opens canonical workspace", async () => {
  mocks.fetch.mockResolvedValueOnce({ ok: true, json: async () => preview });
  let resolve!: (response: unknown) => void;
  mocks.fetch.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
  render(<CanonicalResumeImport />); await choose(); await screen.findByTestId("canonical-import-review");
  const confirm = screen.getByText("canonicalImport.confirm");
  fireEvent.click(confirm); fireEvent.click(confirm);
  expect(mocks.fetch).toHaveBeenCalledTimes(2);
  expect(screen.getByRole("status")).toHaveTextContent("canonicalImport.saving");
  resolve({ ok: true, json: async () => ({ variantId: "new-variant" }) });
  await waitFor(() => expect(mocks.push).toHaveBeenCalledWith("/dashboard/profile/resumes/new-variant"));
});
it("rejects oversized files locally before upload", async () => {
  render(<CanonicalResumeImport />);
  fireEvent.click(screen.getByText("canonicalImport.open"));
  const oversized = new File(["%PDF"], "Large.pdf", { type: "application/pdf" });
  Object.defineProperty(oversized, "size", { value: 11 * 1024 * 1024 });
  fireEvent.change(screen.getByLabelText("canonicalImport.choose"), { target: { files: [oversized] } });
  expect(await screen.findByRole("alert")).toHaveTextContent("canonicalImport.errors.FILE_TOO_LARGE_DETAIL");
  expect(screen.getByText("canonicalImport.chooseAnother")).toBeInTheDocument();
  expect(mocks.fetch).not.toHaveBeenCalled();
});
it("renders safe extraction and save errors without raw server output", async () => {
  mocks.fetch.mockResolvedValueOnce({ ok: false, json: async () => ({ code: "UNSUPPORTED_FORMAT", error: "secret stack" }) });
  render(<CanonicalResumeImport />); await choose();
  expect(await screen.findByRole("alert")).toHaveTextContent("canonicalImport.errors.UNSUPPORTED_FORMAT");
  expect(screen.queryByText("secret stack")).not.toBeInTheDocument();
});
it("surfaces AI environment failures instead of the parse-failure copy", async () => {
  mocks.fetch.mockResolvedValueOnce({ ok: false, json: async () => ({ code: "STRUCTURED_OUTPUT_NOT_VERIFIED" }) });
  render(<CanonicalResumeImport />); await choose();
  expect(await screen.findByRole("alert")).toHaveTextContent("canonicalImport.errors.AI_UNAVAILABLE");
});
it("maps granular parsing error codes and displays retry billing hint", async () => {
  for (const [serverCode, expectedKey] of [
    ["AI_EXECUTION_TIMEOUT", "AI_EXECUTION_TIMEOUT"],
    ["STRUCTURED_OUTPUT_TRUNCATED", "STRUCTURED_OUTPUT_TRUNCATED"],
    ["STRUCTURED_OUTPUT_PARSE_FAILED", "AI_OUTPUT_INVALID"],
    ["IMPORT_VALIDATION_FAILED", "IMPORT_VALIDATION_FAILED_PDF"],
  ] as const) {
    mocks.fetch.mockResolvedValueOnce({ ok: false, json: async () => ({ code: serverCode }) });
    render(<CanonicalResumeImport />); await choose();
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(`canonicalImport.errors.${expectedKey}`);
    expect(alert).toHaveTextContent("canonicalImport.retryBillingHint");
    expect(screen.getByText("canonicalImport.openAiSettings")).toBeInTheDocument();
    cleanup();
  }
});
it("uses the DOCX-specific validation retry copy without exposing diagnostics", async () => {
  mocks.fetch.mockResolvedValueOnce({ ok: false, json: async () => ({ code: "IMPORT_VALIDATION_FAILED", diagnostic: "internal-only" }) });
  render(<CanonicalResumeImport />);
  fireEvent.click(screen.getByText("canonicalImport.open"));
  fireEvent.change(screen.getByLabelText("canonicalImport.choose"), {
    target: { files: [new File(["PK\u0003\u0004docx"], "Synthetic.docx", { type: "" })] },
  });
  fireEvent.click(await screen.findByText("canonicalImport.start"));
  const alert = await screen.findByRole("alert");
  expect(alert).toHaveTextContent("canonicalImport.errors.IMPORT_VALIDATION_FAILED_DOCX");
  expect(alert).not.toHaveTextContent("internal-only");
});

it("renders uncovered source segments panel in review when present", async () => {
  mocks.fetch.mockResolvedValueOnce({
    ok: true,
    json: async () => ({ ...preview, uncoveredSegments: ["附注：可实习 6 个月"] }),
  });
  render(<CanonicalResumeImport />); await choose();
  const panel = await screen.findByTestId("canonical-import-uncovered");
  expect(panel).toHaveTextContent("附注：可实习 6 个月");
});
it("save failure keeps the review available for an idempotent retry", async () => {
  mocks.fetch.mockResolvedValueOnce({ ok: true, json: async () => preview })
    .mockResolvedValueOnce({ ok: false, json: async () => ({ code: "SAVE_FAILED" }) });
  render(<CanonicalResumeImport />); await choose(); await screen.findByTestId("canonical-import-review");
  fireEvent.click(screen.getByText("canonicalImport.confirm"));
  expect(await screen.findByRole("alert")).toHaveTextContent("canonicalImport.errors.SAVE_FAILED");
  expect(screen.getByTestId("canonical-import-review")).toBeInTheDocument();
  expect(screen.getByText("canonicalImport.confirm")).toBeEnabled();
});
it("keeps all items checked by default and sends the unchecked refs with confirm", async () => {
  mocks.fetch.mockResolvedValueOnce({ ok: true, json: async () => preview })
    .mockResolvedValueOnce({ ok: true, json: async () => ({ variantId: "v" }) });
  render(<CanonicalResumeImport />); await choose(); await screen.findByTestId("canonical-import-review");
  const boxes = screen.getAllByRole("checkbox");
  // Profile exclusion first, then one checkbox per parsed item — all kept.
  expect(boxes).toHaveLength(5);
  for (const box of boxes.slice(1)) expect(box).toBeChecked();
  fireEvent.click(boxes[1]);
  fireEvent.click(boxes[3]);
  expect(screen.getByText("canonicalImport.selectionSummary")).toBeVisible();
  expect(screen.queryByText("canonicalImport.summary")).not.toBeInTheDocument();
  fireEvent.click(screen.getByText("canonicalImport.confirm"));
  await waitFor(() => expect(mocks.fetch).toHaveBeenCalledTimes(2));
  const body = JSON.parse(String(mocks.fetch.mock.calls[1][1].body));
  expect(body.excludedItemRefs).toEqual(["s0.it0", "s2.it0"]);
  expect(body.excludeProfileImport).toBe(false);
});
it("excludes the profile backfill via its own flag and blocks an all-excluded confirm", async () => {
  mocks.fetch.mockResolvedValueOnce({ ok: true, json: async () => preview });
  render(<CanonicalResumeImport />); await choose(); await screen.findByTestId("canonical-import-review");
  const boxes = screen.getAllByRole("checkbox");
  fireEvent.click(boxes[0]);
  for (const box of boxes.slice(1)) fireEvent.click(box);
  expect(screen.getByText("canonicalImport.confirm")).toBeDisabled();
  // Un-excluding one item re-enables confirm and ships the profile flag.
  mocks.fetch.mockResolvedValueOnce({ ok: true, json: async () => ({ variantId: "v" }) });
  fireEvent.click(boxes[2]);
  fireEvent.click(screen.getByText("canonicalImport.confirm"));
  await waitFor(() => expect(mocks.fetch).toHaveBeenCalledTimes(2));
  const body = JSON.parse(String(mocks.fetch.mock.calls[1][1].body));
  expect(body.excludedItemRefs).toEqual(["s0.it0", "s2.it0", "s3.it0"]);
  expect(body.excludeProfileImport).toBe(true);
});
