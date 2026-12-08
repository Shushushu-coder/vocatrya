// UPD-ENTRY/UPD-ENGINE/UPD-SAFETY: the titlebar version capsule and its
// popover — up-to-date/new-version/offline states, honest web and dev-host
// degradation, live download progress + cancel, the in-flight-work gate
// before install, and the stable↔rc channel switch in Settings → About.
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import VersionUpdateEntry from "@/components/desktop/VersionUpdateEntry";
import UpdateChannelSettings from "@/components/settings/UpdateChannelSettings";
import { I18nProvider, type Locale } from "@/i18n";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}));

const nullLocaleLoader = async (): Promise<Locale | null> => null;

function renderEntry(locale: Locale = "en") {
  return render(
    <I18nProvider initialLocale={locale} loadPersistedLocale={nullLocaleLoader}>
      <VersionUpdateEntry checkDelayMs={0} />
    </I18nProvider>,
  );
}

function renderChannelSettings(locale: Locale = "en") {
  return render(
    <I18nProvider initialLocale={locale} loadPersistedLocale={nullLocaleLoader}>
      <UpdateChannelSettings />
    </I18nProvider>,
  );
}

const versionInfo = (over: Record<string, unknown> = {}) => ({
  current: "1.3.0",
  latest: null,
  updateAvailable: false,
  releaseUrl: null,
  ...over,
});

const checkState = (over: Partial<VocatryaUpdateCheckState> = {}): VocatryaUpdateCheckState => ({
  status: "checked",
  channel: "stable",
  checkedAt: "2026-01-01T00:00:00.000Z",
  latestTag: null,
  latestVersion: null,
  updateAvailable: false,
  releaseUrl: null,
  releaseNotesBody: null,
  error: null,
  ...over,
});

const availableCheckState = (over: Partial<VocatryaUpdateCheckState> = {}): VocatryaUpdateCheckState =>
  checkState({
    latestTag: "v1.4.0",
    latestVersion: "1.4.0",
    updateAvailable: true,
    releaseUrl: "https://github.com/x/releases/v1.4.0",
    releaseNotesBody: "## en\n\n- New stuff\n\n## zh-CN\n\n- 新内容\n",
    ...over,
  });

const updateState = (over: Partial<VocatryaUpdateState> = {}): VocatryaUpdateState => ({
  supported: true,
  reason: "ok",
  channel: "stable",
  currentVersion: "1.3.0",
  operation: null,
  lastInstall: null,
  check: checkState(),
  ...over,
});

function makeBridge(state = updateState(), overrides: Record<string, unknown> = {}) {
  const listeners = new Set<(s: unknown) => void>();
  let currentState = state;
  const bridge = {
    getState: vi.fn().mockResolvedValue(state),
    setChannel: vi.fn().mockResolvedValue(state),
    checkForUpdate: vi.fn().mockImplementation(() =>
      Promise.resolve({ ok: true, state: currentState }),
    ),
    startDownload: vi.fn().mockResolvedValue({ ok: true }),
    cancelDownload: vi.fn().mockResolvedValue({ ok: true, cancelled: true }),
    install: vi.fn().mockResolvedValue({ ok: true }),
    onProgress: vi.fn((cb: (s: unknown) => void) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    }),
    ...overrides,
  } as unknown as VocatryaUpdateBridge;
  return {
    bridge,
    push: (s: VocatryaUpdateState) => {
      currentState = s;
      act(() => listeners.forEach((cb) => cb(s)));
    },
  };
}

const routes = {
  version: { ok: true as boolean, data: versionInfo() },
  notes: {
    ok: true as boolean,
    data: {
      current: { version: "1.3.0", notes: "- Current notes" },
      latest: { version: "1.4.0", notes: "- New stuff", url: "https://example.com/r" },
    },
  },
  activity: {
    ok: true as boolean,
    data: { activeConversations: 0, activeTasks: 0, busy: false },
  },
};

const routeData = (data: unknown, url: string) =>
  typeof data === "function" ? data(url) : data;

const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
  const url = String(input);
  if (url.startsWith("/api/version")) {
    return routes.version.ok
      ? { ok: true, json: async () => routeData(routes.version.data, url) }
      : { ok: false, status: 500, json: async () => ({}) };
  }
  if (url.startsWith("/api/release-notes")) {
    return routes.notes.ok
      ? { ok: true, json: async () => routeData(routes.notes.data, url) }
      : { ok: false, status: 500, json: async () => ({}) };
  }
  if (url.startsWith("/api/system/activity")) {
    return routes.activity.ok
      ? { ok: true, json: async () => routes.activity.data }
      : { ok: false, status: 500, json: async () => ({}) };
  }
  throw new Error(`unexpected fetch ${url}`);
});

function markDesktopShell() {
  window.vocatryaWindow = { setTheme: vi.fn() };
}

beforeAll(() => {
  // Radix popover reach-ins jsdom doesn't implement.
  Element.prototype.scrollIntoView = vi.fn();
  if (!Element.prototype.hasPointerCapture) {
    Element.prototype.hasPointerCapture = () => false;
  }
  if (!Element.prototype.setPointerCapture) {
    Element.prototype.setPointerCapture = () => {};
  }
  if (!Element.prototype.releasePointerCapture) {
    Element.prototype.releasePointerCapture = () => {};
  }
});

beforeEach(() => {
  vi.clearAllMocks();
  routes.version = { ok: true, data: versionInfo() };
  routes.notes = {
    ok: true,
    data: {
      current: { version: "1.3.0", notes: "- Current notes" },
      latest: { version: "1.4.0", notes: "- New stuff", url: "https://example.com/r" },
    },
  };
  routes.activity = { ok: true, data: { activeConversations: 0, activeTasks: 0, busy: false } };
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  delete window.vocatryaWindow;
  delete window.vocatryaUpdate;
  vi.unstubAllGlobals();
});

async function openPopover(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByTestId("version-capsule"));
  await waitFor(() => expect(screen.getByTestId("update-popover")).toBeInTheDocument());
}

describe("version capsule", () => {
  it("shows the current version and no badge when up to date", async () => {
    renderEntry();
    await waitFor(() =>
      expect(screen.getByTestId("version-capsule")).toHaveTextContent("v1.3.0"),
    );
    expect(screen.queryByTestId("version-dot")).toBeNull();
  });

  it("badges the capsule when a newer release exists", async () => {
    routes.version.data = versionInfo({
      latest: "v1.4.0",
      updateAvailable: true,
      releaseUrl: "https://github.com/x/releases/v1.4.0",
    });
    renderEntry();
    await waitFor(() => expect(screen.getByTestId("version-dot")).toBeInTheDocument());
  });

  it("shows the up-to-date status and the honest web-only note", async () => {
    const user = userEvent.setup();
    renderEntry();
    await waitFor(() =>
      expect(screen.getByTestId("version-capsule")).toHaveTextContent("v1.3.0"),
    );
    await openPopover(user);
    expect(screen.getByTestId("update-status")).toHaveTextContent("up to date");
    // No bridge on a browser session — the entry states the desktop-only
    // fact and keeps the download-page link, it never fakes an installer.
    expect(screen.getByTestId("update-desktop-only")).toBeInTheDocument();
    expect(screen.getByTestId("update-download-link")).toHaveAttribute(
      "href",
      "https://github.com/Shushushu-coder/vocatrya/releases",
    );
    expect(screen.queryByTestId("update-now")).toBeNull();
  });

  it("links to the releases index rather than a versioned release page", async () => {
    routes.version.data = versionInfo({
      latest: "v1.4.0",
      updateAvailable: true,
      releaseUrl: "https://github.com/Shushushu-coder/vocatrya/releases/tag/v1.4.0",
    });
    const user = userEvent.setup();
    renderEntry();
    await openPopover(user);
    expect(screen.getByTestId("update-download-link")).toHaveAttribute(
      "href",
      "https://github.com/Shushushu-coder/vocatrya/releases",
    );
  });

  it("reports a failed check without crashing or faking state", async () => {
    routes.version.ok = false;
    const user = userEvent.setup();
    renderEntry();
    await openPopover(user);
    await waitFor(() =>
      expect(screen.getByTestId("update-status")).toHaveTextContent(
        "Couldn't check for updates",
      ),
    );
  });

  it("honors an explicit checkFailed signal from the version route", async () => {
    routes.version.data = versionInfo({ checkFailed: true });
    const user = userEvent.setup();
    renderEntry();
    await openPopover(user);
    await waitFor(() =>
      expect(screen.getByTestId("update-status")).toHaveTextContent(
        "Couldn't check for updates",
      ),
    );
  });

  it("forces version and release-notes refreshes on a web fallback recheck", async () => {
    (routes.version as any).data = (url: string) => {
      const forced = url.includes("force=1");
      return versionInfo({
        latest: forced ? "v1.4.1" : "v1.4.0",
        updateAvailable: true,
        releaseUrl: forced ? "https://example.com/r141" : "https://example.com/r140",
      });
    };
    (routes.notes as any).data = (url: string) => {
      const forced = url.includes("force=1");
      return {
        current: { version: "1.3.0", notes: "- Current notes" },
        latest: {
          version: forced ? "1.4.1" : "1.4.0",
          notes: forced ? "- Fresh stuff" : "- Old stuff",
          url: forced ? "https://example.com/r141" : "https://example.com/r140",
        },
      };
    };
    const user = userEvent.setup();
    renderEntry();
    await openPopover(user);
    await waitFor(() => expect(screen.getByTestId("update-notes")).toHaveTextContent("Old stuff"));
    await waitFor(() => expect(screen.getByTestId("update-recheck")).toBeEnabled());
    fetchMock.mockClear();

    await user.click(screen.getByTestId("update-recheck"));
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some(([input]) =>
          String(input).startsWith("/api/version?channel=stable&force=1"),
        ),
      ).toBe(true),
    );
    await waitFor(() =>
      expect(screen.getByTestId("update-notes")).toHaveTextContent("Fresh stuff"),
    );
    const noteUrls = fetchMock.mock.calls
      .map(([input]) => String(input))
      .filter((url) => url.startsWith("/api/release-notes"));
    expect(noteUrls).toEqual(["/api/release-notes?channel=stable&force=1"]);
  });

  it("keeps the version-capsule text in zh-CN", async () => {
    routes.version.data = versionInfo({ latest: "v1.4.0", updateAvailable: true });
    const user = userEvent.setup();
    renderEntry("zh-CN");
    await waitFor(() =>
      expect(screen.getByTestId("version-capsule")).toHaveTextContent("v1.3.0"),
    );
    await openPopover(user);
    expect(screen.getByTestId("update-status")).toHaveTextContent("发现新版本");
    expect(screen.getByTestId("update-desktop-only")).toHaveTextContent("一键更新");
  });
});

describe("desktop update flow", () => {
  it("offers the dev-host degradation when the bridge says unsupported", async () => {
    markDesktopShell();
    const { bridge } = makeBridge(updateState({ supported: false, reason: "unpackaged" }));
    window.vocatryaUpdate = bridge;
    routes.version.data = versionInfo({ latest: "v1.4.0", updateAvailable: true });
    const user = userEvent.setup();
    renderEntry();
    await openPopover(user);
    await waitFor(() =>
      expect(screen.getByTestId("update-desktop-only")).toHaveTextContent(
        "development builds",
      ),
    );
    expect(screen.queryByTestId("update-now")).toBeNull();
  });

  it("runs Update now → downloading → ready → install through bridge snapshots", async () => {
    markDesktopShell();
    const { bridge, push } = makeBridge(updateState({ check: availableCheckState() }));
    window.vocatryaUpdate = bridge;
    routes.version.data = versionInfo({ latest: "v1.4.0", updateAvailable: true });
    const user = userEvent.setup();
    renderEntry();
    await openPopover(user);
    await waitFor(() => expect(screen.getByTestId("update-now")).toBeInTheDocument());

    await user.click(screen.getByTestId("update-now"));
    await waitFor(() => expect(bridge.startDownload).toHaveBeenCalledTimes(1));

    push(
      updateState({
        check: availableCheckState(),
        operation: {
          phase: "downloading",
          version: "1.4.0",
          receivedBytes: 50 * 1024 * 1024,
          totalBytes: 100 * 1024 * 1024,
        },
      }),
    );
    await waitFor(() =>
      expect(screen.getByTestId("update-progress")).toHaveTextContent("50%"),
    );

    push(
      updateState({
        check: availableCheckState(),
        operation: { phase: "ready", version: "1.4.0" },
      }),
    );
    await waitFor(() => expect(screen.getByTestId("update-install")).toBeInTheDocument());
    expect(screen.getByTestId("update-notes")).toHaveTextContent("New stuff");

    // Nothing in flight — install proceeds without the busy gate.
    await user.click(screen.getByTestId("update-install"));
    await waitFor(() => expect(bridge.install).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId("update-busy-confirm")).toBeNull();
  });

  it("cancels an in-flight download and reports the cancelled state", async () => {
    markDesktopShell();
    const { bridge, push } = makeBridge(
      updateState({
        operation: {
          phase: "downloading",
          version: "1.4.0",
          receivedBytes: 10 * 1024 * 1024,
          totalBytes: 100 * 1024 * 1024,
        },
      }),
    );
    window.vocatryaUpdate = bridge;
    routes.version.data = versionInfo({ latest: "v1.4.0", updateAvailable: true });
    const user = userEvent.setup();
    renderEntry();
    await openPopover(user);
    await waitFor(() => expect(screen.getByTestId("update-cancel")).toBeInTheDocument());

    await user.click(screen.getByTestId("update-cancel"));
    await waitFor(() => expect(bridge.cancelDownload).toHaveBeenCalledTimes(1));

    push(updateState({ operation: { phase: "cancelled" } }));
    await waitFor(() =>
      expect(screen.getByTestId("update-cancelled")).toHaveTextContent("cancelled"),
    );
  });

  it("gates install behind an explicit confirmation when work is in flight", async () => {
    markDesktopShell();
    const { bridge } = makeBridge(
      updateState({ operation: { phase: "ready", version: "1.4.0" } }),
    );
    window.vocatryaUpdate = bridge;
    routes.version.data = versionInfo({ latest: "v1.4.0", updateAvailable: true });
    routes.activity.data = { activeConversations: 2, activeTasks: 1, busy: true };
    const user = userEvent.setup();
    renderEntry();
    await openPopover(user);
    await waitFor(() => expect(screen.getByTestId("update-install")).toBeInTheDocument());

    await user.click(screen.getByTestId("update-install"));
    // The gate must appear before any install IPC fires.
    await waitFor(() =>
      expect(screen.getByTestId("update-busy-confirm")).toBeInTheDocument(),
    );
    expect(bridge.install).not.toHaveBeenCalled();
    expect(screen.getByTestId("update-busy-confirm")).toHaveTextContent("2");
    expect(screen.getByTestId("update-busy-confirm")).toHaveTextContent("1");

    // "Wait" backs out; a later click re-checks and still gates.
    await user.click(screen.getByTestId("update-busy-wait"));
    expect(bridge.install).not.toHaveBeenCalled();

    await user.click(screen.getByTestId("update-install"));
    await waitFor(() =>
      expect(screen.getByTestId("update-busy-confirm")).toBeInTheDocument(),
    );
    await user.click(screen.getByTestId("update-busy-proceed"));
    await waitFor(() => expect(bridge.install).toHaveBeenCalledTimes(1));
  });

  it("surfaces the install refusal code when the bridge rejects", async () => {
    markDesktopShell();
    const { bridge } = makeBridge(
      updateState({ operation: { phase: "ready", version: "1.4.0" } }),
      { install: vi.fn().mockResolvedValue({ ok: false, code: "CHECKSUM_MISMATCH" }) },
    );
    window.vocatryaUpdate = bridge;
    routes.version.data = versionInfo({ latest: "v1.4.0", updateAvailable: true });
    const user = userEvent.setup();
    renderEntry();
    await openPopover(user);
    await waitFor(() => expect(screen.getByTestId("update-install")).toBeInTheDocument());
    await user.click(screen.getByTestId("update-install"));
    await waitFor(() =>
      expect(screen.getByTestId("update-error")).toHaveTextContent("CHECKSUM_MISMATCH"),
    );
  });

  it("forces a fresh main-process check when the user clicks recheck", async () => {
    markDesktopShell();
    const { bridge } = makeBridge();
    window.vocatryaUpdate = bridge;
    const user = userEvent.setup();
    renderEntry();
    await openPopover(user);
    await waitFor(() =>
      expect(bridge.checkForUpdate).toHaveBeenCalledWith({ automatic: true }),
    );
    await waitFor(() => expect(screen.getByTestId("update-recheck")).toBeEnabled());

    await user.click(screen.getByTestId("update-recheck"));
    await waitFor(() =>
      expect(bridge.checkForUpdate).toHaveBeenLastCalledWith({ force: true }),
    );
    expect(
      fetchMock.mock.calls.some(([input]) => String(input).startsWith("/api/version")),
    ).toBe(false);
    expect(
      fetchMock.mock.calls.some(([input]) => String(input).startsWith("/api/release-notes")),
    ).toBe(false);
  });

  it("renders main-process check failure honestly instead of as up to date", async () => {
    markDesktopShell();
    const { bridge } = makeBridge(
      updateState({
        check: checkState({
          status: "error",
          checkedAt: null,
          error: { code: "DOWNLOAD_FAILED" },
        }),
      }),
    );
    window.vocatryaUpdate = bridge;
    const user = userEvent.setup();
    renderEntry();
    await openPopover(user);
    await waitFor(() =>
      expect(screen.getByTestId("update-status")).toHaveTextContent(
        "Couldn't check for updates",
      ),
    );
  });

  it("parses the main-process release body in the current locale", async () => {
    markDesktopShell();
    const { bridge } = makeBridge(updateState({ check: availableCheckState() }));
    window.vocatryaUpdate = bridge;
    const user = userEvent.setup();
    renderEntry("zh-CN");
    await openPopover(user);
    await waitFor(() =>
      expect(screen.getByTestId("update-notes")).toHaveTextContent("新内容"),
    );
    expect(screen.getByTestId("update-notes")).not.toHaveTextContent("New stuff");
  });

  it("re-checks through the main process after the pushed channel changes", async () => {
    markDesktopShell();
    const { bridge, push } = makeBridge();
    window.vocatryaUpdate = bridge;
    renderEntry();
    await waitFor(() =>
      expect(bridge.checkForUpdate).toHaveBeenCalledWith({ automatic: true }),
    );
    expect(
      fetchMock.mock.calls.some(([input]) => String(input).startsWith("/api/version")),
    ).toBe(false);

    push(
      updateState({
        channel: "rc",
        check: checkState({ channel: "rc", status: "idle", checkedAt: null }),
      }),
    );
    await waitFor(() =>
      expect(bridge.checkForUpdate).toHaveBeenCalledTimes(2),
    );
    expect(bridge.checkForUpdate).toHaveBeenLastCalledWith({ automatic: true });
  });

  it("shows checkFailed and keeps Recheck enabled if checkForUpdate rejects while check state is idle", async () => {
    const { bridge } = makeBridge(
      updateState({
        check: checkState({ status: "idle", checkedAt: null, latestTag: null, latestVersion: null }),
      }),
    );
    (bridge.checkForUpdate as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error("IPC disconnected"),
    );
    window.vocatryaUpdate = bridge;
    const user = userEvent.setup();
    renderEntry();

    await waitFor(() => expect(bridge.checkForUpdate).toHaveBeenCalledTimes(1));
    await user.click(screen.getByTestId("version-capsule"));

    await waitFor(() =>
      expect(screen.getByTestId("update-status")).toHaveTextContent(
        /Couldn't check for updates right now/i,
      ),
    );
    expect(screen.getByTestId("update-recheck")).not.toBeDisabled();
  });

  it("suppresses the webOnly fallback copy inside the Electron desktop shell", async () => {
    markDesktopShell();
    const { bridge } = makeBridge();
    window.vocatryaUpdate = bridge;
    render(
      <I18nProvider initialLocale="en" loadPersistedLocale={nullLocaleLoader}>
        <VersionUpdateEntry checkDelayMs={0} webOnly />
      </I18nProvider>,
    );
    await waitFor(() => expect(screen.queryByTestId("version-capsule")).toBeNull());
    expect(bridge.getState).not.toHaveBeenCalled();
    expect(bridge.checkForUpdate).not.toHaveBeenCalled();
  });

  it("triggers an automatic recheck when opening the popover in desktop mode", async () => {
    markDesktopShell();
    const { bridge } = makeBridge();
    window.vocatryaUpdate = bridge;
    const user = userEvent.setup();
    renderEntry();
    await waitFor(() => expect(bridge.checkForUpdate).toHaveBeenCalledTimes(1));

    await openPopover(user);
    await waitFor(() => expect(bridge.checkForUpdate).toHaveBeenCalledTimes(2));
    expect(bridge.checkForUpdate).toHaveBeenLastCalledWith({ automatic: true });
  });
});

describe("update channel setting (Settings → About)", () => {
  it("writes the rc channel through the bridge and confirms the echo", async () => {
    const { bridge } = makeBridge();
    (bridge.setChannel as ReturnType<typeof vi.fn>).mockResolvedValue(
      updateState({ channel: "rc" }),
    );
    window.vocatryaUpdate = bridge;
    const user = userEvent.setup();
    renderChannelSettings();
    await waitFor(() =>
      expect(screen.getByTestId("update-channel-switch")).toBeInTheDocument(),
    );
    expect(screen.getByTestId("update-channel-switch")).not.toBeChecked();

    await user.click(screen.getByTestId("update-channel-switch"));
    await waitFor(() =>
      expect(bridge.setChannel).toHaveBeenCalledWith("rc"),
    );
    await waitFor(() =>
      expect(screen.getByTestId("update-channel-switch")).toBeChecked(),
    );
  });

  it("rolls back when the write does not confirm the intent", async () => {
    const { bridge } = makeBridge();
    (bridge.setChannel as ReturnType<typeof vi.fn>).mockResolvedValue(
      updateState({ channel: "stable" }),
    );
    window.vocatryaUpdate = bridge;
    const user = userEvent.setup();
    renderChannelSettings();
    await waitFor(() =>
      expect(screen.getByTestId("update-channel-switch")).toBeInTheDocument(),
    );
    await user.click(screen.getByTestId("update-channel-switch"));
    await waitFor(() =>
      expect(screen.getByTestId("update-channel-switch")).not.toBeChecked(),
    );
  });

  it("states honest unavailability when no bridge exists", async () => {
    renderChannelSettings();
    await waitFor(() =>
      expect(screen.getByTestId("update-channel-unavailable")).toBeInTheDocument(),
    );
    expect(screen.queryByTestId("update-channel-switch")).toBeNull();
  });
});
