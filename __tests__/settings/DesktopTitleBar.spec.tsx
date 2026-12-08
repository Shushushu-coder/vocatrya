import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { DesktopTitleBar } from "@/components/desktop/DesktopTitleBar";

let mockPathname = "/dashboard";

vi.mock("next/navigation", () => ({
  usePathname: () => mockPathname,
}));

// jsdom has no Navigation API — stub both it and the preload bridge marker
// the component uses to tell "running inside Electron" apart from web/test.
function installDesktopShell({ canGoBack = false, canGoForward = false } = {}) {
  const listeners = new Set<() => void>();
  const nav = {
    canGoBack,
    canGoForward,
    back: vi.fn<() => void>(),
    forward: vi.fn<() => void>(),
    emit: () => listeners.forEach((listener) => listener()),
  };
  Object.defineProperty(window, "navigation", {
    value: {
      get canGoBack() {
        return nav.canGoBack;
      },
      get canGoForward() {
        return nav.canGoForward;
      },
      back: () => nav.back(),
      forward: () => nav.forward(),
      addEventListener: (_t: string, l: () => void) => listeners.add(l),
      removeEventListener: (_t: string, l: () => void) => listeners.delete(l),
    },
    configurable: true,
  });
  Object.defineProperty(window, "vocatryaWindow", {
    value: { setTheme: vi.fn() },
    configurable: true,
  });
  return nav;
}

afterEach(() => {
  mockPathname = "/dashboard";
  delete (window as { navigation?: unknown }).navigation;
  delete (window as { vocatryaWindow?: unknown }).vocatryaWindow;
});

describe("DesktopTitleBar", () => {
  it("keeps both nav buttons disabled without usable history", () => {
    installDesktopShell();
    render(<DesktopTitleBar />);

    expect(screen.getByRole("button", { name: "Back" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Forward" })).toBeDisabled();
  });

  it("follows navigation state and triggers real history moves", async () => {
    const nav = installDesktopShell({ canGoBack: true });
    const user = userEvent.setup();
    render(<DesktopTitleBar />);

    const backButton = screen.getByRole("button", { name: "Back" });
    expect(backButton).toBeEnabled();
    await user.click(backButton);
    expect(nav.back).toHaveBeenCalledTimes(1);

    nav.canGoBack = false;
    nav.canGoForward = true;
    act(() => nav.emit());
    expect(backButton).toBeDisabled();
    const forwardButton = screen.getByRole("button", { name: "Forward" });
    expect(forwardButton).toBeEnabled();
    await user.click(forwardButton);
    expect(nav.forward).toHaveBeenCalledTimes(1);
  });

  it("binds Alt+ArrowLeft/ArrowRight to page back/forward", () => {
    const nav = installDesktopShell({ canGoBack: true, canGoForward: true });
    render(<DesktopTitleBar />);

    fireEvent.keyDown(window, { key: "ArrowLeft", altKey: true });
    expect(nav.back).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(window, { key: "ArrowRight", altKey: true });
    expect(nav.forward).toHaveBeenCalledTimes(1);
    // Plain arrows and other modifiers never navigate.
    fireEvent.keyDown(window, { key: "ArrowLeft" });
    fireEvent.keyDown(window, { key: "ArrowLeft", ctrlKey: true });
    expect(nav.back).toHaveBeenCalledTimes(1);
  });

  it("ignores the shortcut once history runs out", () => {
    const nav = installDesktopShell();
    render(<DesktopTitleBar />);

    fireEvent.keyDown(window, { key: "ArrowLeft", altKey: true });
    expect(nav.back).not.toHaveBeenCalled();
  });

  it("exposes the right no-drag slot and places shortcut help in the right utility group", () => {
    installDesktopShell();
    render(<DesktopTitleBar />);

    expect(document.getElementById("desktop-titlebar-actions-left")).toBeNull();
    const rightSlot = document.getElementById("desktop-titlebar-actions-right");
    expect(rightSlot).not.toBeNull();
    expect(rightSlot!.className).toContain("app-region-no-drag");

    const backButton = screen.getByRole("button", { name: "Back" });
    const forwardButton = screen.getByRole("button", { name: "Forward" });
    expect(backButton).toHaveAttribute("title", "Back (Alt+←)");
    expect(forwardButton).toHaveAttribute("title", "Forward (Alt+→)");

    const shortcuts = screen.getByRole("button", {
      name: "Keyboard shortcuts",
    });
    expect(
      forwardButton.compareDocumentPosition(shortcuts) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      shortcuts.compareDocumentPosition(rightSlot!) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("opens the grouped shortcut cheat sheet with a settings link on dashboard routes", async () => {
    installDesktopShell();
    mockPathname = "/dashboard/myjobs";
    const user = userEvent.setup();
    render(<DesktopTitleBar />);

    await user.click(
      screen.getByRole("button", { name: "Keyboard shortcuts" }),
    );
    expect(
      await screen.findByText("Expand or collapse the sidebar"),
    ).toBeInTheDocument();
    expect(screen.getByText("App window")).toBeInTheDocument();
    expect(screen.getByText("Global shortcut")).toBeInTheDocument();
    expect(screen.getByText("Show or hide the main window")).toBeInTheDocument();
    expect(screen.getByText("Off")).toBeInTheDocument();
    expect(screen.getByText("Common keys")).toBeInTheDocument();
    expect(screen.getByText("Send AI message")).toBeInTheDocument();
    expect(screen.getByText("Insert newline in AI input")).toBeInTheDocument();
    expect(screen.getByText("Close dialogs and popovers")).toBeInTheDocument();
    expect(screen.getByText("Go back one page")).toBeInTheDocument();
    expect(screen.getAllByText("Ctrl").length).toBeGreaterThan(0);
    expect(screen.getByText("=")).toBeInTheDocument();
    expect(screen.getAllByText("Alt")).toHaveLength(2);
    expect(
      screen.getByRole("link", { name: "Customize shortcuts" }),
    ).toHaveAttribute("href", "/dashboard/settings#shortcuts");
    await user.keyboard("{Escape}");
  });

  it("hides the settings link outside dashboard routes", async () => {
    installDesktopShell();
    mockPathname = "/signin";
    const user = userEvent.setup();
    render(<DesktopTitleBar />);

    await user.click(
      screen.getByRole("button", { name: "Keyboard shortcuts" }),
    );
    expect(
      await screen.findByText("Expand or collapse the sidebar"),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("link", { name: "Customize shortcuts" }),
    ).toBeNull();
    await user.keyboard("{Escape}");
  });
});
