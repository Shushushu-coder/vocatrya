import { describe, it, expect, vi, afterEach } from "vitest";
import { isNewerVersion } from "@/lib/version";
import { fetchLatestRelease } from "@/lib/latestRelease";

describe("isNewerVersion", () => {
  it("detects a newer patch, minor and major", () => {
    expect(isNewerVersion("1.1.18", "1.1.17")).toBe(true);
    expect(isNewerVersion("1.2.0", "1.1.17")).toBe(true);
    expect(isNewerVersion("2.0.0", "1.1.17")).toBe(true);
  });

  it("returns false for the same or an older version", () => {
    expect(isNewerVersion("1.1.17", "1.1.17")).toBe(false);
    expect(isNewerVersion("1.1.16", "1.1.17")).toBe(false);
    expect(isNewerVersion("1.0.99", "1.1.0")).toBe(false);
  });

  it("ignores a leading v on either side", () => {
    expect(isNewerVersion("v1.2.0", "1.1.17")).toBe(true);
    expect(isNewerVersion("v1.1.17", "v1.1.17")).toBe(false);
  });

  it("compares segments numerically, not lexically", () => {
    expect(isNewerVersion("1.10.0", "1.9.0")).toBe(true);
    expect(isNewerVersion("1.9.0", "1.10.0")).toBe(false);
  });

  it("treats missing segments as zero", () => {
    expect(isNewerVersion("1.2", "1.1.17")).toBe(true);
    expect(isNewerVersion("1.1", "1.1.17")).toBe(false);
  });

  it("lets the numeric core dominate over any prerelease suffix", () => {
    expect(isNewerVersion("1.2.0-beta.1", "1.1.17")).toBe(true);
    expect(isNewerVersion("1.1.17-beta.1", "1.1.16")).toBe(true);
    expect(isNewerVersion("1.1.17-beta.1", "1.1.17")).toBe(false);
  });

  it("ranks a stable release above its own prereleases", () => {
    // The beta→GA path: a user on 1.2.0-beta.2 must be offered 1.2.0.
    expect(isNewerVersion("1.2.0", "1.2.0-beta.2")).toBe(true);
    expect(isNewerVersion("v1.2.0", "1.2.0-rc")).toBe(true);
    expect(isNewerVersion("1.2.0-rc", "1.2.0")).toBe(false);
    expect(isNewerVersion("1.2.0-beta.2", "1.2.0-beta.2")).toBe(false);
  });

  it("orders prerelease identifiers by semver rules", () => {
    expect(isNewerVersion("1.2.0-beta.2", "1.2.0-beta.1")).toBe(true);
    expect(isNewerVersion("1.2.0-beta.10", "1.2.0-beta.2")).toBe(true);
    expect(isNewerVersion("1.2.0-rc", "1.2.0-beta.2")).toBe(true);
    expect(isNewerVersion("1.2.0-beta.1", "1.2.0-beta")).toBe(true);
    expect(isNewerVersion("1.2.0-alpha", "1.2.0-alpha.1")).toBe(false);
  });

  it("ignores build metadata suffixes", () => {
    expect(isNewerVersion("1.2.0+build.5", "1.2.0")).toBe(false);
    expect(isNewerVersion("1.2.0", "1.2.0-beta.1+exp")).toBe(true);
  });

  it("returns false when either side does not parse", () => {
    expect(isNewerVersion("latest", "1.1.17")).toBe(false);
    expect(isNewerVersion("1.2.0", "")).toBe(false);
    expect(isNewerVersion("", "")).toBe(false);
  });
});

describe("fetchLatestRelease transport contract", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function stubReleaseFetch(response: { ok: boolean; status?: number; payload?: unknown }) {
    const spy = vi.fn().mockResolvedValue({
      ok: response.ok,
      status: response.status ?? (response.ok ? 200 : 500),
      json: async () => response.payload ?? {},
    });
    vi.stubGlobal("fetch", spy);
    return spy;
  }

  it("sends a GitHub-compatible user agent and uses the ten-minute revalidate window", async () => {
    const fetchSpy = stubReleaseFetch({
      ok: true,
      payload: { tag_name: "v1.4.1", html_url: "https://example.com/r" },
    });
    await fetchLatestRelease();
    const init = fetchSpy.mock.calls[0][1] as any;
    expect(init.headers).toMatchObject({
      Accept: "application/vnd.github+json",
      "User-Agent": "vocatrya-update",
    });
    expect(init.next).toEqual({ revalidate: 600 });
    expect(init.cache).toBeUndefined();
  });

  it("uses no-store without a Next revalidate hint when force is requested", async () => {
    const fetchSpy = stubReleaseFetch({
      ok: true,
      payload: { tag_name: "v1.4.1" },
    });
    await fetchLatestRelease({ force: true });
    const init = fetchSpy.mock.calls[0][1] as any;
    expect(init.cache).toBe("no-store");
    expect(init.next).toBeUndefined();
  });

  it("keeps legacy null-on-HTTP-failure by default but throws in strict route mode", async () => {
    stubReleaseFetch({ ok: false, status: 403 });
    await expect(fetchLatestRelease()).resolves.toBeNull();
    await expect(fetchLatestRelease({ throwOnFailure: true })).rejects.toThrow(/HTTP 403/);
  });
});
