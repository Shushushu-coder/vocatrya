import { render, screen } from "@testing-library/react";
import { PatrolDashboardClient } from "@/components/patrol/PatrolDashboardClient";
import { getPatrolDashboardData } from "@/actions/patrol.actions";
import type { PatrolDashboardData, PatrolSourceDTO } from "@/lib/patrol/service";

vi.mock("@/actions/patrol.actions", () => ({ getPatrolDashboardData: vi.fn() }));

it("restores sources when re-entering with an older empty navigation snapshot", async () => {
  const empty: PatrolDashboardData = { sources: [], postings: [], counts: { NEW: 0, ACCEPTED: 0, DISMISSED: 0 } };
  const source = { id: "saved", companyName: "OPPO", listUrl: "https://careers.oppo.com",
    seedKeywords: [], locations: [], isEnabled: true } as unknown as PatrolSourceDTO;
  vi.mocked(getPatrolDashboardData).mockResolvedValue({ success: true, data: { ...empty, sources: [source] } });
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false })));
  try {
    const first = render(<PatrolDashboardClient initialData={{ ...empty, sources: [source] }} jobMutationsEnabled />);
    first.unmount();
    render(<PatrolDashboardClient initialData={empty} jobMutationsEnabled />);
    expect(screen.getByRole("status")).toBeTruthy();
    expect(await screen.findByText("OPPO")).toBeTruthy();
  } finally {
    vi.unstubAllGlobals();
  }
});
