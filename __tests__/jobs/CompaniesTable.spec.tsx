import userEvent from "@testing-library/user-event";
import { changeCompanies, deleteCompanyById } from "@/actions/company.actions";
import CompaniesTable from "@/components/admin/CompaniesTable";
import { render, screen } from "@testing-library/react";

vi.mock("@/actions/company.actions", () => ({
  deleteCompanyById: vi.fn(),
  changeCompanies: vi.fn(),
  setCompanyWatched: vi.fn(),
}));

vi.mock("@/lib/toast", () => ({
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}));

const company = {
  id: "co1",
  label: "ByteDance",
  value: "bytedance",
  logoUrl: "",
  watched: false,
  watchedAt: null,
  atsToken: null,
  atsProvider: null,
  atsHost: null,
  _count: { jobsTotal: 3, jobsApplied: 2, jobsRejected: 1, contacts: 4 },
} as any;

function renderTable(scope?: "mine" | "watchlist") {
  return render(
    <CompaniesTable
      companies={[company]}
      reloadCompanies={vi.fn()}
      editCompany={vi.fn()}
      scope={scope}
    />,
  );
}

describe("CompaniesTable", () => {
  it("asks before unlinking career records when job counts are zero", async () => {
    const user = userEvent.setup({ skipHover: true });
    vi.mocked(deleteCompanyById).mockResolvedValue({ success: true });
    render(
      <CompaniesTable
        companies={[{ ...company, _count: { jobsApplied: 0, careerEmploymentDetails: 1 } }]}
        reloadCompanies={vi.fn()}
        editCompany={vi.fn()}
      />,
    );
    expect(screen.getByRole("columnheader", { name: "Experiences" })).toBeVisible();
    await user.click(screen.getByRole("button", { name: /toggle menu/i }));
    await user.click(screen.getByRole("menuitem", { name: /delete/i }));
    expect(screen.getByRole("alertdialog")).toHaveTextContent("(1 total)");
    expect(deleteCompanyById).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: /unlink and delete/i }));
    expect(deleteCompanyById).toHaveBeenCalledWith("co1", 1);
  });

  it("edits selected names together and confirms all links before deleting", async () => {
    const user = userEvent.setup({ skipHover: true });
    vi.mocked(changeCompanies).mockResolvedValue({ success: true });
    const second = { ...company, id: "co2", label: "Acme", _count: { careerEmploymentDetails: 1 } };
    render(
      <CompaniesTable
        companies={[{ ...company, _count: {} }, second]}
        reloadCompanies={vi.fn()}
        editCompany={vi.fn()}
      />,
    );
    const all = screen.getByRole("checkbox", { name: /select all loaded/i });
    await user.click(all);
    await user.click(screen.getByRole("button", { name: "Rename companies" }));
    await user.type(screen.getByRole("textbox", { name: "Acme" }), " UK");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(changeCompanies).toHaveBeenCalledWith({
      action: "rename", rows: [{ id: "co2", label: "Acme", name: "Acme UK" }],
    });
    await user.click(all);
    await user.click(screen.getByRole("button", { name: "Delete companies" }));
    expect(screen.getByRole("dialog")).toHaveTextContent("records (1)");
    expect(changeCompanies).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole("button", { name: /unlink and delete/i }));
    expect(changeCompanies).toHaveBeenLastCalledWith({
      action: "delete",
      rows: [
        { id: "co1", label: company.label, careerCount: 0 },
        { id: "co2", label: "Acme", careerCount: 1 },
      ],
    });
  });

  // Narrow numeric columns would otherwise wrap a multi-character CJK header
  // one character per line; the header must stay on a single line.
  it.each(["Total Jobs", "Jobs Applied", "Rejected", "Contacts"])(
    "keeps the %s count header on one line",
    (name) => {
      renderTable("mine");
      expect(screen.getByRole("columnheader", { name })).toHaveClass(
        "whitespace-nowrap",
      );
    },
  );

  it.each(["Board", "Jobs"])(
    "keeps the watchlist %s header on one line",
    (name) => {
      renderTable("watchlist");
      expect(screen.getByRole("columnheader", { name })).toHaveClass(
        "whitespace-nowrap",
      );
    },
  );
});
