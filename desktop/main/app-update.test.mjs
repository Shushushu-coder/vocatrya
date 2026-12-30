import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";

const {
  compareVersions,
  createAppUpdateService,
  createUpdateChannelStore,
  expectedInstallerName,
  isNewerVersion,
  parseSha256Sums,
  registerAppUpdateIpc,
  UPDATE_CHANNELS,
} = createRequire(import.meta.url)("./app-update.js");

const INSTALLER_NAME = expectedInstallerName("1.4.0");
const INSTALLER_BODY = Buffer.from(`fake-nsis-payload-${"x".repeat(512)}`);
const INSTALLER_SHA = crypto.createHash("sha256").update(INSTALLER_BODY).digest("hex");

function makeRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "vocatrya-update-"));
}

function makeStore(root, initial) {
  const filePath = path.join(root, "config", "update-channel.json");
  const store = createUpdateChannelStore({ filePath });
  if (initial) store.write(initial);
  return store;
}

// A controllable loopback server standing in for api.github.com and the
// asset CDN. `allowedHttpHosts: ["127.0.0.1"]` scopes plain HTTP to this
// test rig only — the real whitelist stays HTTPS.
async function startServer(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  return {
    server,
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function releasePayload({ tag = "v1.4.0", installerName = INSTALLER_NAME, withSums = true, base }) {
  const assets = [
    {
      name: installerName,
      browser_download_url: `${base}/assets/${installerName}`,
      size: INSTALLER_BODY.length,
    },
  ];
  if (withSums) {
    assets.push({
      name: "SHA256SUMS.txt",
      browser_download_url: `${base}/assets/SHA256SUMS.txt`,
      size: 100,
    });
  }
  return { tag_name: tag, html_url: `${base}/releases/${tag}`, draft: false, assets, body: "notes" };
}

function standardHandler({ base, payload, sumsBody, installerBody = INSTALLER_BODY }) {
  return (req, res) => {
    const url = new URL(req.url, base);
    if (url.pathname.endsWith("/releases/latest")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(payload));
      return;
    }
    if (url.pathname.includes("/releases") && !url.pathname.includes("/assets")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(Array.isArray(payload) ? payload : [payload]));
      return;
    }
    if (url.pathname === "/assets/SHA256SUMS.txt") {
      if (sumsBody == null) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(sumsBody);
      return;
    }
    if (url.pathname.startsWith("/assets/")) {
      res.writeHead(200, { "content-type": "application/octet-stream", "content-length": installerBody.length });
      res.end(installerBody);
      return;
    }
    res.writeHead(404);
    res.end();
  };
}

function makeService(root, { apiBaseUrl, channel = "stable", spawnImpl, requestQuit, isPackaged = true, platform = "win32", appVersion = "1.0.0", snapshots, electronNet } = {}) {
  return createAppUpdateService({
    isPackaged,
    platform,
    appVersion,
    apiBaseUrl,
    electronNet,
    allowedHttpHosts: ["127.0.0.1"],
    cacheDir: path.join(root, "updates"),
    channelStore: makeStore(root, channel),
    emitState: snapshots ? (s) => snapshots.push(s) : undefined,
    requestQuit,
    spawnImpl,
    execPath: "C:\\Apps\\Vocatrya\\Vocatrya.exe",
    pid: 4242,
    logger: { log: () => {}, warn: () => {}, error: () => {} },
  });
}

const validSums = () => `${INSTALLER_SHA}  ${INSTALLER_NAME}\n`;

function makeFakeElectronNet(onRequest) {
  const requests = [];
  return {
    requests,
    request(options) {
      const request = new EventEmitter();
      request.options = options;
      request.headers = {};
      request.setHeader = (name, value) => {
        request.headers[name] = value;
      };
      request.abort = vi.fn();
      request.end = vi.fn(() => onRequest(request, options));
      requests.push(request);
      return request;
    },
  };
}

function emitElectronJson(request, payload, statusCode = 200) {
  setImmediate(() => {
    const response = new PassThrough();
    response.statusCode = statusCode;
    response.headers = { "content-type": "application/json" };
    request.emit("response", response);
    setImmediate(() => response.end(JSON.stringify(payload)));
  });
}

function makeUpdateIpcHarness(service) {
  const handlers = new Map();
  const ipcMain = {
    handle: (channel, handler) => handlers.set(channel, handler),
    removeHandler: (channel) => handlers.delete(channel),
  };
  const mainFrame = { url: "http://127.0.0.1:3737/index.html" };
  const webContents = { mainFrame };
  const win = { webContents };
  registerAppUpdateIpc(ipcMain, {
    service,
    getWindow: () => win,
    getOrigin: () => "http://127.0.0.1:3737",
  });
  return {
    handlers,
    event: { sender: webContents, senderFrame: mainFrame },
  };
}

describe("parseSha256Sums", () => {
  it("parses sha256sum-format lines into a name→hash map", () => {
    const text = `${INSTALLER_SHA}  ${INSTALLER_NAME}\n${"a".repeat(64)}  other.zip\n`;
    const entries = parseSha256Sums(text);
    expect(entries.get(INSTALLER_NAME)).toBe(INSTALLER_SHA);
    expect(entries.get("other.zip")).toBe("a".repeat(64));
  });

  it("returns null for empty or malformed manifests", () => {
    expect(parseSha256Sums("")).toBeNull();
    expect(parseSha256Sums("not a checksum file")).toBeNull();
    expect(parseSha256Sums("zzzz  file.exe")).toBeNull();
    expect(parseSha256Sums(null)).toBeNull();
  });
});

describe("compareVersions / isNewerVersion", () => {
  it("orders numeric cores and ranks stable above prerelease", () => {
    expect(compareVersions("1.4.0", "1.3.0")).toBe(1);
    expect(compareVersions("v1.4.0-rc", "1.4.0")).toBe(-1);
    expect(isNewerVersion("1.4.0", "1.3.0")).toBe(true);
    expect(isNewerVersion("1.3.0", "1.3.0")).toBe(false);
    expect(isNewerVersion("1.4.0-beta.2", "1.4.0-beta.10")).toBe(false);
    expect(isNewerVersion("garbage", "1.0.0")).toBe(false);
  });
});

describe("update channel store", () => {
  it("defaults to stable and round-trips rc", () => {
    const root = makeRoot();
    const store = makeStore(root);
    expect(store.read()).toBe("stable");
    store.write("rc");
    expect(createUpdateChannelStore({ filePath: store.filePath }).read()).toBe("rc");
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("rejects invalid channels and falls back to stable on a corrupt file", () => {
    const root = makeRoot();
    const store = makeStore(root);
    expect(() => store.write("nightly")).toThrow(/stable or rc/);
    fs.mkdirSync(path.dirname(store.filePath), { recursive: true });
    fs.writeFileSync(store.filePath, "{oops", "utf8");
    expect(store.read()).toBe("stable");
    fs.rmSync(root, { recursive: true, force: true });
  });
});

describe("assertAllowedUrl", () => {
  const service = () =>
    createAppUpdateService({
      isPackaged: true,
      platform: "win32",
      appVersion: "1.0.0",
      cacheDir: path.join(makeRoot(), "u"),
      allowedHttpHosts: [],
    });

  it("accepts whitelisted HTTPS hosts", () => {
    const s = service();
    expect(s.assertAllowedUrl("https://api.github.com/x").hostname).toBe("api.github.com");
    expect(s.assertAllowedUrl("https://objects.githubusercontent.com/y").hostname).toBe(
      "objects.githubusercontent.com",
    );
    expect(s.assertAllowedUrl("https://github.com/z").hostname).toBe("github.com");
  });

  it("rejects non-whitelisted hosts, subdomains, and plain http", () => {
    const s = service();
    const codeOf = (fn) => {
      try {
        fn();
        return null;
      } catch (error) {
        return error.code;
      }
    };
    expect(codeOf(() => s.assertAllowedUrl("https://evil.example.com/x"))).toBe("URL_NOT_ALLOWED");
    expect(codeOf(() => s.assertAllowedUrl("https://github.com.evil.example.com/x"))).toBe("URL_NOT_ALLOWED");
    expect(codeOf(() => s.assertAllowedUrl("http://github.com/x"))).toBe("URL_NOT_ALLOWED");
    expect(codeOf(() => s.assertAllowedUrl("not-a-url"))).toBe("URL_NOT_ALLOWED");
  });
});

describe("checkForUpdate", () => {
  it("checks updates read-only even when one-click execution is unsupported", async () => {
    const root = makeRoot();
    const rig = await startServer((req, res) => {
      const base = `http://127.0.0.1:${rig.server.address().port}`;
      const payload = releasePayload({ base, tag: "v1.4.0" });
      payload.body = `## en\n\n- New stuff\n${"x".repeat(33_000)}`;
      standardHandler({ base, payload, sumsBody: validSums() })(req, res);
    });
    const service = makeService(root, { apiBaseUrl: rig.base, isPackaged: false, appVersion: "1.3.0" });
    const result = await service.checkForUpdate({ force: true });

    expect(result.ok).toBe(true);
    expect(result.state.supported).toBe(false);
    expect(result.state.check).toMatchObject({
      status: "checked",
      channel: "stable",
      latestTag: "v1.4.0",
      latestVersion: "1.4.0",
      updateAvailable: true,
      error: null,
    });
    expect(result.state.check.checkedAt).toEqual(expect.any(String));
    expect(result.state.check.releaseNotesBody.length).toBe(32_000);
    await expect(service.startDownload()).rejects.toMatchObject({ code: "UPDATE_NOT_SUPPORTED" });
    await rig.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("reuses a fresh automatic result but manual checks always bypass it", async () => {
    const root = makeRoot();
    let metadataHits = 0;
    const rig = await startServer((req, res) => {
      const url = new URL(req.url, "http://x");
      if (url.pathname.endsWith("/releases/latest")) metadataHits += 1;
      const base = `http://127.0.0.1:${rig.server.address().port}`;
      standardHandler({ base, payload: releasePayload({ base }), sumsBody: validSums() })(req, res);
    });
    const service = makeService(root, { apiBaseUrl: rig.base });

    const first = await service.checkForUpdate({ automatic: true });
    expect(first.ok).toBe(true);
    const cached = await service.checkForUpdate({ automatic: true });
    expect(cached).toMatchObject({ ok: true, cached: true });
    expect(metadataHits).toBe(1);

    await service.checkForUpdate({ force: true });
    expect(metadataHits).toBe(2);
    await service.checkForUpdate();
    expect(metadataHits).toBe(3);
    await rig.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("merges concurrent checks for the same channel into one metadata request", async () => {
    const root = makeRoot();
    let metadataHits = 0;
    let finishResponse;
    const gate = new Promise((resolve) => {
      finishResponse = resolve;
    });
    const rig = await startServer((req, res) => {
      const url = new URL(req.url, "http://x");
      if (url.pathname.endsWith("/releases/latest")) {
        metadataHits += 1;
        const base = `http://127.0.0.1:${rig.server.address().port}`;
        gate.then(() => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(releasePayload({ base })));
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const service = makeService(root, { apiBaseUrl: rig.base });

    const first = service.checkForUpdate({ force: true });
    const second = service.checkForUpdate({ force: true });
    expect(second).toBe(first);
    await vi.waitFor(() => expect(metadataHits).toBe(1));
    finishResponse();
    const result = await first;
    expect(result.ok).toBe(true);
    expect(metadataHits).toBe(1);
    await rig.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("records a failed check explicitly instead of masquerading as up to date", async () => {
    const root = makeRoot();
    const rig = await startServer((req, res) => {
      res.writeHead(500);
      res.end();
    });
    const service = makeService(root, { apiBaseUrl: rig.base });

    const result = await service.checkForUpdate({ force: true });
    expect(result.ok).toBe(false);
    expect(result.state.check).toMatchObject({
      status: "error",
      latestTag: null,
      latestVersion: null,
      updateAvailable: false,
      error: { code: "DOWNLOAD_FAILED" },
    });
    await rig.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("invalidates the old channel result when the channel changes", async () => {
    const root = makeRoot();
    const seenUrls = [];
    const rig = await startServer((req, res) => {
      seenUrls.push(req.url);
      const base = `http://127.0.0.1:${rig.server.address().port}`;
      standardHandler({ base, payload: releasePayload({ base }), sumsBody: validSums() })(req, res);
    });
    const service = makeService(root, { apiBaseUrl: rig.base });

    await service.checkForUpdate({ automatic: true });
    service.setChannel("rc");
    expect(service.getState().check).toMatchObject({ status: "idle", channel: "rc" });
    const result = await service.checkForUpdate({ automatic: true });
    expect(result.ok).toBe(true);
    expect(result.state.check.channel).toBe("rc");
    expect(seenUrls.some((url) => url.includes("per_page=20"))).toBe(true);
    await rig.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("uses Electron net.request with manual redirects when injected", async () => {
    const root = makeRoot();
    const payload = releasePayload({ base: "https://github.com", tag: "v1.4.0" });
    const electronNet = makeFakeElectronNet((request) => emitElectronJson(request, payload));
    const service = makeService(root, {
      apiBaseUrl: "https://api.github.com",
      electronNet,
      appVersion: "1.3.0",
    });

    const result = await service.checkForUpdate({ force: true });
    expect(result.ok).toBe(true);
    expect(result.state.check.updateAvailable).toBe(true);
    expect(electronNet.requests).toHaveLength(1);
    expect(electronNet.requests[0].options).toMatchObject({
      method: "GET",
      redirect: "manual",
    });
    expect(electronNet.requests[0].options.url).toContain("https://api.github.com/");
    expect(electronNet.requests[0].headers["User-Agent"]).toBe("vocatrya-update");
    expect(electronNet.requests[0].headers["Cache-Control"]).toBe("no-cache");
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("cancels cleanly and cleans .part when Electron net response emits aborted instead of close", async () => {
    const root = makeRoot();
    const payload = releasePayload({ base: "https://github.com", tag: "v1.4.0" });
    let resolveChunkSent;
    const chunkSent = new Promise((resolve) => {
      resolveChunkSent = resolve;
    });
    const electronNet = makeFakeElectronNet((request) => {
      const url = request.options.url;
      if (url.includes("/releases/latest")) {
        emitElectronJson(request, payload);
        return;
      }
      if (url.endsWith("/assets/SHA256SUMS.txt")) {
        const res = new EventEmitter();
        res.statusCode = 200;
        res.headers = { "content-type": ["text/plain"] };
        setImmediate(() => {
          request.emit("response", res);
          setImmediate(() => {
            res.emit("data", Buffer.from(validSums(), "utf8"));
            res.emit("end");
          });
        });
        return;
      }
      // Installer download: emit one chunk, then hang until cancelled via abort().
      const res = new EventEmitter();
      res.statusCode = 200;
      res.headers = { "content-length": [String(INSTALLER_BODY.length)] };
      request.abort.mockImplementation(() => {
        setImmediate(() => res.emit("aborted"));
      });
      setImmediate(() => {
        request.emit("response", res);
        setImmediate(() => {
          res.emit("data", Buffer.from("partial"));
          resolveChunkSent();
        });
      });
    });
    const service = makeService(root, {
      apiBaseUrl: "https://api.github.com",
      electronNet,
      appVersion: "1.3.0",
    });

    const downloadError = service.startDownload().catch((error) => error);
    await chunkSent;
    const cancelRes = await service.cancelDownload();
    expect(cancelRes).toEqual({ ok: true, cancelled: true });
    await expect(downloadError).resolves.toMatchObject({ code: "CANCELLED" });
    expect(service.getState().operation.phase).toBe("cancelled");
    expect(fs.existsSync(path.join(root, "updates", "1.4.0", `${INSTALLER_NAME}.part`))).toBe(false);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("validates every Electron net redirect hop against the exact-host whitelist", async () => {
    const root = makeRoot();
    const evil = "https://evil.example.com/installer.exe";
    const electronNet = makeFakeElectronNet((request) => {
      setImmediate(() => request.emit("redirect", 302, "GET", evil, { location: [evil] }));
    });
    const service = makeService(root, {
      apiBaseUrl: "https://api.github.com",
      electronNet,
    });

    const result = await service.checkForUpdate({ force: true });
    expect(result.ok).toBe(false);
    expect(result.code).toBe("URL_NOT_ALLOWED");
    expect(electronNet.requests).toHaveLength(1);
    expect(electronNet.requests[0].abort).toHaveBeenCalled();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("accepts only boolean automatic/force fields on the trusted IPC surface", async () => {
    const checkForUpdate = vi.fn().mockResolvedValue({ ok: true, state: {} });
    const service = {
      getState: vi.fn(() => ({})),
      setChannel: vi.fn(),
      checkForUpdate,
      startDownload: vi.fn(),
      cancelDownload: vi.fn(),
      install: vi.fn(),
    };
    const { handlers, event } = makeUpdateIpcHarness(service);
    const handler = handlers.get(UPDATE_CHANNELS.checkForUpdate);

    await handler(event, { automatic: true });
    expect(checkForUpdate).toHaveBeenLastCalledWith({ automatic: true, force: false });
    await handler(event, undefined);
    expect(checkForUpdate).toHaveBeenLastCalledWith({ automatic: false, force: false });
    expect(() => handler(event, { automatic: true, extra: true })).toThrow(/Unknown update check option/);
    expect(() => handler(event, { force: "yes" })).toThrow(/must be boolean/);
  });
});

describe("startDownload pipeline", () => {
  it("downloads, verifies, and stages the installer on the happy path", async () => {
    const root = makeRoot();
    const rig = await startServer((req, res) => {
      const base = `http://127.0.0.1:${rig.server.address().port}`;
      standardHandler({ base, payload: releasePayload({ base }), sumsBody: validSums() })(req, res);
    });
    const snapshots = [];
    const service = makeService(root, { apiBaseUrl: rig.base, snapshots });
    const result = await service.startDownload();
    expect(result.ok).toBe(true);

    const state = service.getState();
    expect(state.operation.phase).toBe("ready");
    expect(state.operation.version).toBe("1.4.0");
    const staged = path.join(root, "updates", "1.4.0", INSTALLER_NAME);
    expect(fs.existsSync(staged)).toBe(true);
    expect(fs.readFileSync(staged)).toEqual(INSTALLER_BODY);
    // Internal-only fields never reach the renderer snapshot.
    expect(state.operation.filePath).toBeUndefined();
    expect(state.operation.expectedHex).toBeUndefined();
    expect(snapshots.some((s) => s.operation?.phase === "downloading")).toBe(true);
    await rig.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("refuses to run when the build is not a packaged Windows install", async () => {
    const root = makeRoot();
    const service = makeService(root, { isPackaged: false });
    await expect(service.startDownload()).rejects.toMatchObject({ code: "UPDATE_NOT_SUPPORTED" });
    const linux = makeService(root, { platform: "linux" });
    await expect(linux.startDownload()).rejects.toMatchObject({ code: "UPDATE_NOT_SUPPORTED" });
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("fails closed when SHA256SUMS.txt is missing from the release", async () => {
    const root = makeRoot();
    const rig = await startServer((req, res) => {
      const base = `http://127.0.0.1:${rig.server.address().port}`;
      standardHandler({ base, payload: releasePayload({ base, withSums: false }), sumsBody: validSums() })(req, res);
    });
    const service = makeService(root, { apiBaseUrl: rig.base });
    await expect(service.startDownload()).rejects.toMatchObject({ code: "CHECKSUM_MISSING" });
    expect(service.getState().operation.phase).toBe("error");
    expect(fs.existsSync(path.join(root, "updates", "1.4.0", INSTALLER_NAME))).toBe(false);
    await rig.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("fails closed when the checksum manifest cannot be fetched or is malformed", async () => {
    for (const sumsBody of [null, "total garbage\n"]) {
      const root = makeRoot();
      const rig = await startServer((req, res) => {
        const base = `http://127.0.0.1:${rig.server.address().port}`;
        standardHandler({ base, payload: releasePayload({ base }), sumsBody })(req, res);
      });
      const service = makeService(root, { apiBaseUrl: rig.base });
      await expect(service.startDownload()).rejects.toMatchObject({ code: "CHECKSUM_MISSING" });
      expect(fs.existsSync(path.join(root, "updates", "1.4.0", INSTALLER_NAME))).toBe(false);
      await rig.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("fails closed and deletes the package when the hash does not match", async () => {
    const root = makeRoot();
    const rig = await startServer((req, res) => {
      const base = `http://127.0.0.1:${rig.server.address().port}`;
      standardHandler({
        base,
        payload: releasePayload({ base }),
        sumsBody: `${"0".repeat(64)}  ${INSTALLER_NAME}\n`,
      })(req, res);
    });
    const service = makeService(root, { apiBaseUrl: rig.base });
    await expect(service.startDownload()).rejects.toMatchObject({ code: "CHECKSUM_MISMATCH" });
    // The mismatched payload is deleted — nothing unverified is retained.
    expect(fs.existsSync(path.join(root, "updates", "1.4.0"))).toBe(false);
    await rig.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("fails closed when the manifest has no entry for the installer", async () => {
    const root = makeRoot();
    const rig = await startServer((req, res) => {
      const base = `http://127.0.0.1:${rig.server.address().port}`;
      standardHandler({
        base,
        payload: releasePayload({ base }),
        sumsBody: `${INSTALLER_SHA}  different-file.exe\n`,
      })(req, res);
    });
    const service = makeService(root, { apiBaseUrl: rig.base });
    await expect(service.startDownload()).rejects.toMatchObject({ code: "CHECKSUM_ENTRY_MISSING" });
    await rig.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("blocks asset downloads to non-whitelisted hosts", async () => {
    const root = makeRoot();
    const rig = await startServer((req, res) => {
      const base = `http://127.0.0.1:${rig.server.address().port}`;
      const payload = releasePayload({ base });
      payload.assets[0].browser_download_url = "https://evil.example.com/installer.exe";
      standardHandler({ base, payload, sumsBody: validSums() })(req, res);
    });
    const service = makeService(root, { apiBaseUrl: rig.base });
    await expect(service.startDownload()).rejects.toMatchObject({ code: "URL_NOT_ALLOWED" });
    await rig.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("rejects a redirect that leaves the whitelist", async () => {
    const root = makeRoot();
    const rig = await startServer((req, res) => {
      const url = new URL(req.url, "http://x");
      if (url.pathname.endsWith("/releases/latest")) {
        const base = `http://127.0.0.1:${rig.server.address().port}`;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(releasePayload({ base })));
        return;
      }
      if (url.pathname === "/assets/SHA256SUMS.txt") {
        res.writeHead(302, { location: "https://evil.example.com/sums.txt" });
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const service = makeService(root, { apiBaseUrl: rig.base });
    // The redirect target is rejected outright — a whitelisted entry point
    // can never bounce the download onto an arbitrary host.
    await expect(service.startDownload()).rejects.toMatchObject({ code: "URL_NOT_ALLOWED" });
    expect(service.getState().operation.phase).toBe("error");
    await rig.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("rejects plain-http asset URLs outside the loopback whitelist", async () => {
    const root = makeRoot();
    const rig = await startServer((req, res) => {
      const base = `http://127.0.0.1:${rig.server.address().port}`;
      const payload = releasePayload({ base });
      payload.assets[0].browser_download_url = "http://github.com/installer.exe";
      standardHandler({ base, payload, sumsBody: validSums() })(req, res);
    });
    const service = makeService(root, { apiBaseUrl: rig.base });
    await expect(service.startDownload()).rejects.toMatchObject({ code: "URL_NOT_ALLOWED" });
    await rig.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("cancels an in-flight download and deletes the partial package", async () => {
    const root = makeRoot();
    const rig = await startServer((req, res) => {
      const url = new URL(req.url, "http://x");
      if (url.pathname.endsWith("/releases/latest")) {
        const base = `http://127.0.0.1:${rig.server.address().port}`;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(releasePayload({ base })));
        return;
      }
      if (url.pathname === "/assets/SHA256SUMS.txt") {
        res.writeHead(200);
        res.end(validSums());
        return;
      }
      if (url.pathname.startsWith("/assets/")) {
        // Drip one chunk then stall — the cancel must tear the socket down.
        res.writeHead(200, { "content-type": "application/octet-stream", "content-length": INSTALLER_BODY.length });
        res.write(INSTALLER_BODY.subarray(0, 64));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const snapshots = [];
    const service = makeService(root, { apiBaseUrl: rig.base, snapshots });
    const pending = service.startDownload();
    // Attach the rejection expectation before cancelling — the pipeline
    // unwinds asynchronously and must never look like an unhandled rejection.
    const rejection = expect(pending).rejects.toMatchObject({ code: "CANCELLED" });
    await vi.waitFor(() => {
      const last = snapshots.at(-1);
      expect(last?.operation?.phase).toBe("downloading");
    });
    const cancelResult = await service.cancelDownload();
    expect(cancelResult.cancelled).toBe(true);
    await rejection;
    expect(service.getState().operation.phase).toBe("cancelled");
    expect(fs.existsSync(path.join(root, "updates", "1.4.0"))).toBe(false);
    await rig.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("reports NOT_NEWER when the release does not outrank the running build", async () => {
    const root = makeRoot();
    const rig = await startServer((req, res) => {
      const base = `http://127.0.0.1:${rig.server.address().port}`;
      standardHandler({ base, payload: releasePayload({ base, tag: "v1.0.0" }), sumsBody: validSums() })(req, res);
    });
    const service = makeService(root, { apiBaseUrl: rig.base, appVersion: "1.0.0" });
    await expect(service.startDownload()).rejects.toMatchObject({ code: "NOT_NEWER" });
    await rig.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("resolves the highest semver across prereleases on the rc channel", async () => {
    const root = makeRoot();
    const rig = await startServer((req, res) => {
      const url = new URL(req.url, "http://x");
      const base = `http://127.0.0.1:${rig.server.address().port}`;
      if (url.pathname.endsWith("/releases")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify([
            releasePayload({ base, tag: "v1.3.0" }),
            releasePayload({ base, tag: "v1.5.0-rc.2" }),
            releasePayload({ base, tag: "v1.5.0-rc.10" }),
          ]),
        );
        return;
      }
      standardHandler({ base, payload: releasePayload({ base }), sumsBody: `${"b".repeat(64)}  ${INSTALLER_NAME}` })(req, res);
    });
    const snapshots = [];
    const service = makeService(root, { apiBaseUrl: rig.base, channel: "rc", snapshots });
    // rc.10 wins the pick; its staged installer then fails the (deliberately
    // wrong) checksum — the downloading snapshot still proves which tag
    // the pipeline resolved.
    await expect(service.startDownload()).rejects.toMatchObject({ code: "CHECKSUM_MISMATCH" });
    expect(
      snapshots.some(
        (s) => s.operation?.phase === "downloading" && s.operation?.version === "1.5.0-rc.10",
      ),
    ).toBe(true);
    await rig.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
});

describe("install handoff", () => {
  it("spawns the staged handoff through an independent launcher and quits through the lifecycle", async () => {
    const root = makeRoot();
    const rig = await startServer((req, res) => {
      const base = `http://127.0.0.1:${rig.server.address().port}`;
      standardHandler({ base, payload: releasePayload({ base }), sumsBody: validSums() })(req, res);
    });
    const spawnImpl = vi.fn(() => new EventEmitter());
    const requestQuit = vi.fn();
    const service = makeService(root, { apiBaseUrl: rig.base, spawnImpl, requestQuit });
    await service.startDownload();
    const pending = service.install();
    await vi.waitFor(() => expect(spawnImpl).toHaveBeenCalledOnce());
    expect(requestQuit).not.toHaveBeenCalled();
    await expect(service.install()).rejects.toMatchObject({ code: "UPDATE_NOT_READY" });

    expect(spawnImpl).toHaveBeenCalledOnce();
    const [exe, args, options] = spawnImpl.mock.calls[0];
    expect(exe).toBe("wscript.exe");
    const [launcherPath, scriptPath, attempt] = args;
    const signal = path.join(root, "updates", attempt);
    fs.writeFileSync(signal + ".ready", "");
    expect(await pending).toEqual({ ok: true });
    expect(fs.existsSync(signal + ".go")).toBe(true);
    expect(options.detached).toBe(true);
    const launcher = fs.readFileSync(launcherPath, "utf8");
    expect(launcher).toContain("Wscript.Shell");
    expect(launcher).toContain("WScript.Arguments.Item(0)");
    expect(launcher).not.toContain(scriptPath);
    const script = fs.readFileSync(scriptPath, "utf8");
    expect(script).toContain("Wait-Process -Id 4242");
    expect(script).toContain(INSTALLER_NAME);
    expect(script).toContain("/S");
    expect(script).toContain("Vocatrya.exe");
    expect(script).toContain("Win32_Process");
    expect(script).toContain("GetPathRoot");
    expect(script).toContain("System.Windows.Forms");
    expect(script).toContain("$form.TopMost = $false");
    expect(script).toContain("$form.ControlBox = $true");
    expect(script).toContain("$form.MinimizeBox = $true");
    expect(script).toMatch(/'UserClosing'\) \{\s*\$eventArgs.Cancel = \$true\s*\$sender.WindowState = 'Minimized'/);
    expect(script.match(/\$form.WindowState = 'Normal'\s*\[void\]\[System.Windows.Forms.MessageBox\]/g)).toHaveLength(2);
    expect(script).toMatch(/\$form\.Hide\(\)[\s\S]*\$form\.Show\(\)/);
    expect(script).toMatch(/\$hostProcess\.MainWindowHandle -ne \$form\.Handle[\s\S]*\$signal \+ '\.ready'/);
    expect(script).toContain("$appProcess.MainWindowHandle");
    expect(script).toContain("finally { Close-UpdateUi }");
    expect(script).toContain("MessageBox");
    expect(requestQuit).toHaveBeenCalledOnce();
    expect(service.getState().operation.phase).toBe("installing");
    await rig.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("keeps the app open and allows retry after window or launcher failure", async () => {
    const root = makeRoot();
    const rig = await startServer((req, res) => {
      const base = `http://127.0.0.1:${rig.server.address().port}`;
      standardHandler({ base, payload: releasePayload({ base }), sumsBody: validSums() })(req, res);
    });
    const requestQuit = vi.fn();
    const spawnImpl = vi.fn((exe, [, , attempt]) => {
      const child = new EventEmitter();
      if (spawnImpl.mock.calls.length === 1) {
        fs.writeFileSync(path.join(root, "updates", attempt + ".failed"), "");
      } else {
        queueMicrotask(() => child.emit("error", new Error("launcher unavailable")));
      }
      return child;
    });
    const service = makeService(root, { apiBaseUrl: rig.base, spawnImpl, requestQuit });
    await service.startDownload();
    await expect(service.install()).rejects.toThrow("initialization failed");
    await expect(service.install()).rejects.toThrow("launcher unavailable");
    expect(requestQuit).not.toHaveBeenCalled();
    expect(service.getState().operation.phase).toBe("ready");
    await rig.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("re-verifies the staged file before launch and refuses tampering", async () => {
    const root = makeRoot();
    const rig = await startServer((req, res) => {
      const base = `http://127.0.0.1:${rig.server.address().port}`;
      standardHandler({ base, payload: releasePayload({ base }), sumsBody: validSums() })(req, res);
    });
    const spawnImpl = vi.fn(() => ({ unref: vi.fn() }));
    const service = makeService(root, { apiBaseUrl: rig.base, spawnImpl, requestQuit: vi.fn() });
    await service.startDownload();
    // Tamper with the staged file after verification — install must fail closed.
    const staged = path.join(root, "updates", "1.4.0", INSTALLER_NAME);
    fs.writeFileSync(staged, "tampered");
    await expect(service.install()).rejects.toMatchObject({ code: "CHECKSUM_MISMATCH" });
    expect(spawnImpl).not.toHaveBeenCalled();
    expect(fs.existsSync(staged)).toBe(false);
    await rig.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("refuses install without a verified staged installer", async () => {
    const root = makeRoot();
    const service = makeService(root, { spawnImpl: vi.fn(), requestQuit: vi.fn() });
    await expect(service.install()).rejects.toMatchObject({ code: "UPDATE_NOT_READY" });
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("retains a previous install's failure exit code for the current session, removes the disk file once, and clears on a new session or retry", async () => {
    const root = makeRoot();
    const logFilePath = path.join(root, "logs", "app-update.log");
    const service = createAppUpdateService({
      isPackaged: true,
      platform: "win32",
      appVersion: "1.0.0",
      allowedHttpHosts: ["127.0.0.1"],
      cacheDir: path.join(root, "updates"),
      channelStore: makeStore(root, "stable"),
      logFilePath,
      logger: { log: () => {}, warn: () => {}, error: () => {} },
    });
    const resultFile = path.join(root, "updates", "install-result.txt");
    fs.mkdirSync(path.join(root, "updates"), { recursive: true });
    fs.writeFileSync(resultFile, "2", "utf8");

    // Repeated getState() calls within the same launch keep surfacing the error
    // instead of wiping it before the user opens the update popover.
    expect(service.getState().lastInstall).toEqual({ exitCode: 2 });
    expect(fs.existsSync(resultFile)).toBe(false);
    expect(service.getState().lastInstall).toEqual({ exitCode: 2 });
    expect(fs.readFileSync(logFilePath, "utf8")).toContain("exitCode=2");

    // A fresh launch (new service instance) no longer sees the consumed file.
    const nextLaunch = makeService(root, {});
    expect(nextLaunch.getState().lastInstall).toBeNull();
    fs.rmSync(root, { recursive: true, force: true });
  });
});

describe("macOS signed update channel", () => {
  it.each(["arm64", "x64"])("filters releases and verifies the %s asset before handoff", async arch => {
    const { signedManifest } = await import("../scripts/mac-signing.mjs");
    const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
    const root = makeRoot();
    const payload = [];
    const asset = (version, cpu) => "Vocatrya-" + version + "-mac-" + cpu + ".zip";
    const name = asset("1.4.0", arch);
    const signed = signedManifest(privateKey, INSTALLER_SHA, name);
    let manifest = signed;
    let downloads = 0;
    const server = await startServer((req, res) => {
      if (req.url.includes("/releases?")) return res.end(JSON.stringify(payload));
      if (req.url === "/" + name + ".sha256") return res.end(manifest);
      if (req.url === "/" + name) { ++downloads; return res.end(INSTALLER_BODY); }
      res.writeHead(404).end();
    });
    const release = (version, cpu) => ({
      tag_name: "v" + version,
      assets: ["", ".sha256"].map(ext => {
        const file = asset(version, cpu) + ext;
        return { name: file, browser_download_url: server.base + "/" + file };
      }),
    });
    try {
      const handoff = vi.fn();
      const requestQuit = vi.fn();
      const service = createAppUpdateService({
        platform: "darwin", arch, appVersion: "1.3.0", isPackaged: true, requestQuit,
        allowedHttpHosts: ["127.0.0.1"], apiBaseUrl: server.base, cacheDir: root,
        macHandoff: handoff, macPublicKey: publicKey.export({ type: "spki", format: "pem" }),
        channelStore: makeStore(root), logger: null,
      });
      payload.push(releasePayload({ tag: "v9.0.0", base: server.base }),
        release("3.0.0", arch === "arm64" ? "x64" : "arm64"), release("2.0.0-rc.1", arch),
        { ...release("4.0.0", arch), draft: true });
      expect((await service.checkForUpdate()).state.check.updateAvailable).toBe(false);
      payload.push(release("1.4.0", arch));
      expect((await service.checkForUpdate()).state.check.latestVersion).toBe("1.4.0");
      service.setChannel("rc");
      expect((await service.checkForUpdate()).state.check.latestVersion).toBe("2.0.0-rc.1");
      service.setChannel("stable");
      manifest = signedManifest(crypto.generateKeyPairSync("ed25519").privateKey, INSTALLER_SHA, name);
      await expect(service.startDownload()).rejects.toMatchObject({ code: "SIGNATURE_INVALID" });
      expect(downloads).toBe(0);
      manifest = signed;
      await service.startDownload();
      fs.appendFileSync(path.join(root, "1.4.0", name), "tamper");
      await expect(service.install()).rejects.toMatchObject({ code: "CHECKSUM_MISMATCH" });
      expect(handoff).not.toHaveBeenCalled();
      await service.startDownload();
      await service.install();
      expect(handoff).toHaveBeenCalledWith(expect.objectContaining({ version: "1.4.0", arch, expectedHex: INSTALLER_SHA }));
      expect(requestQuit).toHaveBeenCalledOnce();
    } finally {
      await server.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([true, false])("replaces a closed bundle and restores it on open failure (%s)", fail => {
    const { replaceBundle } = createRequire(import.meta.url)("./mac-apply.cjs");
    const root = makeRoot();
    const target = path.join(root, "Vocatrya.app");
    const stage = path.join(root, ".vocatrya-update-test");
    const next = path.join(stage, "Vocatrya.app");
    const resultPath = path.join(root, "result");
    const read = () => fs.readFileSync(path.join(target, "version"), "utf8");
    try {
      for (const file of [target, next]) fs.mkdirSync(file, { recursive: true });
      fs.writeFileSync(path.join(target, "version"), "old");
      fs.writeFileSync(path.join(next, "version"), "new");
      const update = () => replaceBundle({ target, stage, resultPath }, () => {
        if (fail && read() === "new") throw Error("open failed");
      });
      if (fail) expect(update).toThrow("open failed");
      else update();
      expect(read()).toBe(fail ? "old" : "new");
      expect(fs.readFileSync(resultPath, "utf8").trim()).toBe(fail ? "1" : "0");
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});
