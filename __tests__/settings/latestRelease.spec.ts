// UPD-SAFETY channel resolution: stable reads releases/latest verbatim;
// rc pages the recent releases and picks the highest non-draft semver — a
// newer stable still wins over an older RC, drafts never surface, and every
// transport failure degrades to "no update available".
import { fetchLatestRelease } from "@/lib/latestRelease";

afterEach(() => {
  vi.unstubAllGlobals();
});

function stubFetch(payload: unknown, ok = true) {
  const spy = vi.fn().mockResolvedValue({ ok, json: async () => payload });
  vi.stubGlobal("fetch", spy);
  return spy;
}

describe("fetchLatestRelease — stable channel", () => {
  it("queries releases/latest and returns the single release", async () => {
    const fetchSpy = stubFetch({
      tag_name: "v1.4.0",
      html_url: "https://example.com/r",
      body: "notes",
    });
    const release = await fetchLatestRelease();
    expect(release?.tag).toBe("v1.4.0");
    expect(release?.url).toBe("https://example.com/r");
    expect(String(fetchSpy.mock.calls[0][0])).toContain("/releases/latest");
  });

  it("degrades to null on a failed lookup", async () => {
    stubFetch({}, false);
    expect(await fetchLatestRelease()).toBeNull();
    // A transport throw propagates — the route's own try/catch degrades it.
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    await expect(fetchLatestRelease()).rejects.toThrow("offline");
  });
});

describe("fetchLatestRelease — rc channel", () => {
  it("picks the highest non-draft semver across the recent list", async () => {
    const fetchSpy = stubFetch([
      { tag_name: "v1.3.0", html_url: "u1", draft: false },
      { tag_name: "v1.5.0-rc.2", html_url: "u2", draft: false },
      { tag_name: "v1.5.0-rc.10", html_url: "u3", draft: false },
      { tag_name: "v9.9.9", html_url: "u9", draft: true }, // drafts never surface
    ]);
    const release = await fetchLatestRelease({ channel: "rc" });
    expect(release?.tag).toBe("v1.5.0-rc.10");
    expect(String(fetchSpy.mock.calls[0][0])).toContain("/releases?per_page=20");
  });

  it("lets a newer stable outrank an older prerelease", async () => {
    stubFetch([
      { tag_name: "v1.5.0-rc.10", html_url: "u3", draft: false },
      { tag_name: "v1.6.0", html_url: "u4", draft: false },
    ]);
    const release = await fetchLatestRelease({ channel: "rc" });
    expect(release?.tag).toBe("v1.6.0");
  });
});
