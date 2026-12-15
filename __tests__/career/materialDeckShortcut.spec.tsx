import { render, screen, waitFor } from "@testing-library/react";
import { MaterialRecordsSection } from "@/components/career/application-profile/MaterialRecordsSection";

vi.mock("@/actions/applicationProfile.actions", () => ({
  archiveApplicationMaterial: vi.fn(),
  unarchiveApplicationMaterial: vi.fn(),
  addApplicationMaterialEvidence: vi.fn(),
  createApplicationMaterial: vi.fn(),
  updateApplicationMaterial: vi.fn(),
}));

function material(id: string, type: string, title: string) {
  return {
    id,
    type,
    title,
    notes: null,
    evidence: [],
  };
}

const originalScrollIntoView = window.HTMLElement.prototype.scrollIntoView;

afterEach(() => {
  Object.defineProperty(window.HTMLElement.prototype, "scrollIntoView", {
    configurable: true,
    value: originalScrollIntoView,
  });
});

describe("career material Deck shortcuts", () => {
  it("links active editable and legacy work materials to the preselected Deck wizard, but not unsupported custom records", () => {
    render(
      <MaterialRecordsSection
        title="Experience"
        items={[
          material("project-1", "PROJECT", "Recommendation project"),
          material("internship-1", "INTERNSHIP", "Platform internship"),
          material("research-1", "RESEARCH", "Recommendation research"),
        ]}
        creatableTypes={["PROJECT", "INTERNSHIP", "RESEARCH"]}
        readonlyItems={[
          material("employment-1", "EMPLOYMENT", "Full-time work"),
          material("custom-1", "CUSTOM", "Custom fact"),
        ]}
        readonlyTitle="Legacy"
        onChanged={vi.fn()}
      />,
    );

    for (const id of ["project-1", "internship-1", "research-1", "employment-1"]) {
      expect(screen.getByTestId(`material-${id}-deck-ai`)).toHaveAttribute(
        "href",
        `/dashboard/extensions/decks?createFrom=CAREER_MATERIAL&sourceId=${id}`,
      );
    }
    expect(screen.queryByTestId("material-custom-1-deck-ai")).not.toBeInTheDocument();
  });

  it("expands and scrolls to a deep-linked editable material once", async () => {
    const scrollIntoView = vi.fn();
    Object.defineProperty(window.HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value: scrollIntoView,
    });
    render(
      <MaterialRecordsSection
        title="Projects"
        items={[material("project-1", "PROJECT", "Recommendation project")]}
        creatableTypes={["PROJECT"]}
        focusMaterialId="project-1"
        onChanged={vi.fn()}
      />,
    );

    await waitFor(() =>
      expect(scrollIntoView).toHaveBeenCalledWith({
        block: "center",
        behavior: "smooth",
      }),
    );
    expect(screen.getByTestId("material-project-1-toggle")).toHaveTextContent("Collapse");
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
  });
});
