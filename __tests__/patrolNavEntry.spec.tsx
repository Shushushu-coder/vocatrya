import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { usePathname } from "next/navigation";
import { SIDEBAR_LINKS } from "@/lib/constants";
import Header, { getSidebarNavLabel } from "@/components/Header";
import Sidebar from "@/components/Sidebar";
import { SidebarProvider } from "@/context/SidebarContext";
import { CareerSurfacesProvider } from "@/context/CareerSurfacesContext";

vi.mock("next/navigation", () => ({
  usePathname: vi.fn().mockReturnValue("/dashboard"),
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));

vi.mock("@/components/agent/AgentChatProvider", () => ({
  useAgentChat: () => ({ open: vi.fn(), close: vi.fn(), isOpen: false, approvalPending: false }),
}));

const user = { id: "u1", name: "Test User", email: "test@example.com" };

function mockUnread(count: number) {
  vi.stubGlobal("fetch", vi.fn(async () => ({
    ok: true,
    json: async () => ({ success: true, count }),
  })));
}

function renderSidebar(expanded: boolean, freshNativeFull = false) {
  return render(
    <CareerSurfacesProvider freshNativeFull={freshNativeFull}>
      <SidebarProvider initialExpanded={expanded}>
        <Sidebar user={user} signOutAction={() => {}} />
      </SidebarProvider>
    </CareerSurfacesProvider>,
  );
}

describe("smart patrol primary navigation", () => {
  beforeEach(() => {
    (usePathname as any).mockReturnValue("/dashboard");
    mockUnread(0);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("sits directly below Jobs and above the legacy Automations entry", () => {
    const routes = SIDEBAR_LINKS.map((item) => item.route);
    const jobs = routes.indexOf("/dashboard/myjobs");
    expect(routes[jobs + 1]).toBe("/dashboard/patrol");
    expect(routes[jobs + 2]).toBe("/dashboard/automations");
    expect(getSidebarNavLabel("/dashboard/patrol", "Smart Patrol", (key) => key)).toBe("nav.patrol");
  });

  it("renders the expanded badge capped at 99+", async () => {
    mockUnread(123);
    renderSidebar(true);
    await waitFor(() => expect(screen.getByTestId("patrol-nav-badge")).toHaveTextContent("99+"));
    expect(screen.getByText("Smart Patrol").closest("a")).toHaveAttribute("href", "/dashboard/patrol");
  });

  it("renders the collapsed icon-rail badge", async () => {
    mockUnread(3);
    renderSidebar(false);
    await waitFor(() => expect(screen.getByTestId("patrol-nav-badge-collapsed")).toHaveTextContent("3"));
  });

  it("keeps patrol visible in fresh-native while legacy automations stay hidden", () => {
    renderSidebar(true, true);
    expect(screen.getByText("Smart Patrol")).toBeInTheDocument();
    expect(screen.queryByText("Automations")).not.toBeInTheDocument();
  });

  it("carries the patrol entry into the mobile sheet navigation", async () => {
    render(<Header />);
    fireEvent.click(screen.getByRole("button", { name: "Toggle Menu" }));
    expect(await screen.findByText("Smart Patrol")).toBeInTheDocument();
  });
});
