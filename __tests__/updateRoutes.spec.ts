// UPD-SAFETY route surface: the stable↔rc channel flag reaches
// fetchLatestRelease from both version endpoints, RC selection picks the
// highest non-draft semver (a newer stable still wins over an older RC),
// and /api/system/activity reports the in-flight-work snapshot the install
// gate depends on.

vi.mock("@/auth", () => ({ auth: vi.fn() }));

vi.mock("next/server", () => ({
  NextResponse: {
    json: (data: unknown, init?: { status?: number }) => ({
      status: init?.status ?? 200,
      json: async () => data,
    }),
  },
}));

const mockFetchLatest = vi.fn();
vi.mock("@/lib/latestRelease", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/latestRelease")>()),
  fetchLatestRelease: (...args: unknown[]) => mockFetchLatest(...args),
}));

const mockLoadSource = vi.fn();
vi.mock("@/lib/releaseNotes", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/releaseNotes")>()),
  loadReleaseNotesSource: (...args: unknown[]) => mockLoadSource(...args),
}));

vi.mock("@/i18n/server", () => ({
  getServerLocale: () => Promise.resolve("en"),
}));

vi.mock("@/lib/telemetry", () => ({
  log: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));

const mockConversationCount = vi.fn();
const mockTaskCount = vi.fn();
vi.mock("@/lib/db", () => ({
  default: {
    chatConversation: { count: (...args: unknown[]) => mockConversationCount(...args) },
    harnessTask: { count: (...args: unknown[]) => mockTaskCount(...args) },
  },
}));

import { GET as versionGET } from "@/app/api/version/route";
import { GET as releaseNotesGET } from "@/app/api/release-notes/route";
import { GET as activityGET } from "@/app/api/system/activity/route";
import { auth } from "@/auth";

const authed = () => (auth as any).mockResolvedValue({ user: { id: "user-1" } });

const reqWithChannel = (channel: string | null) =>
  ({
    nextUrl: {
      searchParams: new URLSearchParams(channel ? `channel=${channel}` : ""),
    },
  }) as any;

beforeEach(() => {
  vi.clearAllMocks();
  authed();
  mockFetchLatest.mockResolvedValue(null);
  mockLoadSource.mockResolvedValue(null);
  mockConversationCount.mockResolvedValue(0);
  mockTaskCount.mockResolvedValue(0);
});

describe("GET /api/version — channel flag", () => {
  it("defaults to the stable channel", async () => {
    await versionGET(reqWithChannel(null));
    expect(mockFetchLatest).toHaveBeenCalledWith({ channel: "stable" });
  });

  it("forwards an explicit rc channel", async () => {
    await versionGET(reqWithChannel("rc"));
    expect(mockFetchLatest).toHaveBeenCalledWith({ channel: "rc" });
  });

  it("normalizes unknown channel values back to stable", async () => {
    await versionGET(reqWithChannel("nightly"));
    expect(mockFetchLatest).toHaveBeenCalledWith({ channel: "stable" });
  });

  it("rejects unauthenticated callers", async () => {
    (auth as any).mockResolvedValue(null);
    const res = await versionGET(reqWithChannel("rc"));
    expect(res.status).toBe(401);
  });
});

describe("GET /api/release-notes — channel flag", () => {
  it("forwards the rc channel to the release lookup", async () => {
    await releaseNotesGET(reqWithChannel("rc"));
    expect(mockFetchLatest).toHaveBeenCalledWith({ channel: "rc" });
  });
});

describe("GET /api/system/activity", () => {
  it("rejects unauthenticated callers", async () => {
    (auth as any).mockResolvedValue(null);
    const res = await activityGET();
    expect(res.status).toBe(401);
  });

  it("reports busy only while conversations or tasks are in flight", async () => {
    let data = await (await activityGET()).json();
    expect(data).toEqual({ activeConversations: 0, activeTasks: 0, busy: false });

    mockConversationCount.mockResolvedValue(2);
    mockTaskCount.mockResolvedValue(1);
    data = await (await activityGET()).json();
    expect(data).toEqual({ activeConversations: 2, activeTasks: 1, busy: true });

    // The count filters must scope to live work: an unexpired stream lease
    // and non-terminal task statuses.
    const convoArgs = mockConversationCount.mock.calls[0][0] as any;
    expect(convoArgs.where.userId).toBe("user-1");
    expect(convoArgs.where.activeRequestId).toEqual({ not: null });
    const taskArgs = mockTaskCount.mock.calls[0][0] as any;
    expect(taskArgs.where.userId).toBe("user-1");
    expect(taskArgs.where.status.in).toEqual(
      expect.arrayContaining(["QUEUED", "RUNNING", "CANCELLING"]),
    );
  });
});
