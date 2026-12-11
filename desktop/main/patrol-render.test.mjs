import { createRequire } from "node:module";
import { EventEmitter } from "node:events";
import { describe, it, expect, vi, afterEach } from "vitest";

const require = createRequire(import.meta.url);
const {
  CODES,
  WEB_HOST_DEGRADED_RESULT,
  MAX_CANDIDATES,
  createPatrolRenderService,
  createPatrolRenderTransport,
  isBlockedAddress,
} = require("./patrol-render.js");

const ENTRY_URL = "https://jobs.example.com/careers";
const PUBLIC_RECORD = { address: "93.184.216.34", family: 4 };

function publicResolver() {
  return vi.fn(async () => [PUBLIC_RECORD]);
}

function extraction(overrides = {}) {
  return {
    title: "Example jobs",
    visibleTextExcerpt: "Open positions",
    visibleTextLength: 14,
    captchaDetected: false,
    loginDetected: false,
    candidates: [
      {
        title: "AI 产品经理",
        url: "https://jobs.example.com/jobs/123",
        locationText: "上海",
        contextText: "AI 产品经理 上海",
      },
    ],
    ...overrides,
  };
}

function createWebRequest() {
  const handlers = {};
  return {
    handlers,
    onBeforeRequest: vi.fn((handler) => { handlers.beforeRequest = handler; }),
    onBeforeRedirect: vi.fn((handler) => { handlers.beforeRedirect = handler; }),
    onResponseStarted: vi.fn((handler) => { handlers.responseStarted = handler; }),
    onCompleted: vi.fn((handler) => { handlers.completed = handler; }),
  };
}

function setup({ load, extractionResult, resolveHost, timeoutMs = 1_000, randomId = () => "00000000-0000-4000-8000-000000000001" } = {}) {
  const windows = [];
  class BrowserWindow extends EventEmitter {
    constructor(options) {
      super();
      this.options = options;
      this.destroyed = false;
      this.url = "";
      const webRequest = createWebRequest();
      this.session = {
        webRequest,
        setProxy: vi.fn(() => Promise.resolve()),
        setWebRTCIPHandlingPolicy: vi.fn(),
        setPermissionRequestHandler: vi.fn(),
        setPermissionCheckHandler: vi.fn(),
        clearCache: vi.fn(() => Promise.resolve()),
        clearStorageData: vi.fn(() => Promise.resolve()),
      };
      this.webContents = Object.assign(new EventEmitter(), {
        session: this.session,
        setWindowOpenHandler: vi.fn(),
        stop: vi.fn(),
        getURL: vi.fn(() => this.url),
        executeJavaScript: vi.fn(async (script) => {
          if (script.includes("MutationObserver")) return { stable: true, elapsedMs: 0 };
          const overrides = typeof extractionResult === "function"
            ? await extractionResult(this, script)
            : extractionResult || {};
          return extraction({ finalUrl: this.url, ...overrides });
        }),
      });
      this.loadURL = vi.fn(async (url) => {
        const handler = this.session.webRequest.handlers.beforeRequest;
        if (handler) {
          const decision = await new Promise((resolve) => handler({ url, resourceType: "mainFrame" }, resolve));
          if (decision.cancel) throw new Error("navigation blocked");
        }
        this.url = url;
        if (load) await load(this, url);
      });
      this.destroy = vi.fn(() => {
        if (!this.destroyed) {
          this.destroyed = true;
          this.emit("closed");
        }
      });
      windows.push(this);
    }
    isDestroyed() { return this.destroyed; }
  }
  const service = createPatrolRenderService({
    BrowserWindow,
    resolveHost: resolveHost || publicResolver(),
    timeoutMs,
    randomId,
  });
  return { service, windows };
}

function requestDecision(window, details) {
  const handler = window.session.webRequest.handlers.beforeRequest;
  return new Promise((resolve) => handler(details, resolve));
}

async function waitFor(condition, attempts = 80) {
  for (let index = 0; index < attempts; index += 1) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("condition not reached");
}

afterEach(() => {
  vi.useRealTimers();
});

describe("patrol render service", () => {
  it("extracts a ready job list even when a subresource keeps navigation pending", async () => {
    const listUrl = "https://jobs.example.com/positions";
    const executeJavaScript = vi.fn(async (script) => script.includes("urls.size")
      ? listUrl
      : extraction({ finalUrl: listUrl }));
    const { service, windows } = setup({
      load: async (window) => {
        window.webContents.mainFrame = { executeJavaScript };
        window.webContents.emit("dom-ready");
        await new Promise((resolve) => window.once("closed", resolve));
      },
    });

    const result = await service.extract(listUrl);

    expect(result).toMatchObject({ ok: true, finalUrl: listUrl, candidateCount: 1 });
    expect(executeJavaScript).toHaveBeenCalledTimes(2);
    expect(windows[0].webContents.executeJavaScript).not.toHaveBeenCalled();
    expect(windows[0].destroy).toHaveBeenCalledOnce();
  });

  it("renders in a hidden in-memory sandbox partition and returns sanitized candidates", async () => {
    const dirtyTitle = " AI\u0007 产品经理\u200e ";
    const candidates = [
      { title: dirtyTitle, url: "https://jobs.example.com/jobs/1", contextText: "上海\n远程", locationText: "上海" },
      { title: "bad protocol", url: "javascript:alert(1)" },
      { title: "private", url: "http://127.0.0.1/internal-job" },
    ];
    const { service, windows } = setup({ extractionResult: { candidates } });
    const result = await service.extract(ENTRY_URL);

    expect(result.ok).toBe(true);
    expect(result.host).toBe("electron");
    expect(result.code).toBe(CODES.OK);
    expect(result.candidates).toEqual([
      { title: "AI 产品经理", url: "https://jobs.example.com/jobs/1", contextText: "上海 远程", locationText: "上海" },
    ]);
    expect(windows).toHaveLength(1);
    const hidden = windows[0];
    expect(hidden.options).toMatchObject({
      show: false,
      webPreferences: {
        partition: "patrol-ephemeral-00000000-0000-4000-8000-000000000001",
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
      },
    });
    expect(hidden.options.webPreferences.partition.startsWith("persist:")).toBe(false);
    expect(hidden.session.setProxy).toHaveBeenCalledWith({ mode: "fixed_servers", proxyRules: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+$/), proxyBypassRules: "<-loopback>" });
    expect(hidden.session.setWebRTCIPHandlingPolicy).toHaveBeenCalledWith("disable_non_proxied_udp");
    const openHandler = hidden.webContents.setWindowOpenHandler.mock.calls[0][0];
    expect(openHandler({ url: "https://example.com" })).toEqual({ action: "deny" });
    const permissionRequest = hidden.session.setPermissionRequestHandler.mock.calls[0][0];
    const permissionCallback = vi.fn();
    permissionRequest(null, "clipboard-read", permissionCallback);
    expect(permissionCallback).toHaveBeenCalledWith(false);
    const permissionCheck = hidden.session.setPermissionCheckHandler.mock.calls[0][0];
    expect(permissionCheck(null, "notifications", null, null)).toBe(false);
    const scripts = hidden.webContents.executeJavaScript.mock.calls.map((call) => call[0]);
    expect(scripts[0]).toContain("MutationObserver");
    expect(scripts[0]).toContain("2500");
    expect(() => new Function(scripts[0])).not.toThrow();
    expect(scripts[1]).toContain("querySelectorAll");
    expect(() => new Function(scripts[1])).not.toThrow();
    expect(scripts[1]).not.toMatch(/\.click\(|scrollTo|scrollBy|dispatchEvent|\.value\s*=/);
    expect(hidden.destroy).toHaveBeenCalledOnce();
    expect(hidden.session.clearCache).toHaveBeenCalledOnce();
    expect(hidden.session.clearStorageData).toHaveBeenCalledOnce();
  });

  it("caps candidate links at the contract limit", async () => {
    const candidates = Array.from({ length: MAX_CANDIDATES + 20 }, (_, index) => ({
      title: `岗位 ${index}`,
      url: `https://jobs.example.com/jobs/${index}`,
    }));
    const { service } = setup({ extractionResult: { candidates } });
    const result = await service.extract(ENTRY_URL);
    expect(result.ok).toBe(true);
    expect(result.candidates).toHaveLength(MAX_CANDIDATES);
    expect(result.candidateCount).toBe(MAX_CANDIDATES);
  });

  it.each([
    ["ftp://example.com/jobs", CODES.INVALID_URL],
    ["https://user:pass@example.com/jobs", CODES.INVALID_URL],
    ["http://127.0.0.1/jobs", CODES.BLOCKED_ADDRESS],
    ["https://localhost/jobs", CODES.BLOCKED_ADDRESS],
    ["https://metadata.google.internal/jobs", CODES.BLOCKED_ADDRESS],
    ["http://169.254.169.254/latest/meta-data", CODES.BLOCKED_ADDRESS],
    ["http://10.0.0.8/jobs", CODES.BLOCKED_ADDRESS],
    ["http://172.16.0.2/jobs", CODES.BLOCKED_ADDRESS],
    ["http://192.168.1.10/jobs", CODES.BLOCKED_ADDRESS],
    ["http://[::1]/jobs", CODES.BLOCKED_ADDRESS],
    ["http://[fc00::1]/jobs", CODES.BLOCKED_ADDRESS],
    ["http://[fe80::1]/jobs", CODES.BLOCKED_ADDRESS],
    ["http://[2001:db8::1]/jobs", CODES.BLOCKED_ADDRESS],
  ])("rejects %s before creating a window", async (url, code) => {
    const { service, windows } = setup();
    const result = await service.extract(url);
    expect(result).toMatchObject({ ok: false, code });
    expect(windows).toHaveLength(0);
  });

  it("rejects a hostname whose DNS answer mixes public and private addresses", async () => {
    const resolveHost = vi.fn(async () => [PUBLIC_RECORD, { address: "10.0.0.8", family: 4 }]);
    const { service, windows } = setup({ resolveHost });
    expect(await service.extract(ENTRY_URL)).toMatchObject({ ok: false, code: CODES.BLOCKED_ADDRESS });
    expect(windows).toHaveLength(0);
  });

  it("reports DNS failure without creating a window", async () => {
    const resolveHost = vi.fn(async () => { throw new Error("ENOTFOUND"); });
    const { service, windows } = setup({ resolveHost });
    expect(await service.extract(ENTRY_URL)).toMatchObject({ ok: false, code: CODES.RESOLUTION_FAILED });
    expect(windows).toHaveLength(0);
  });

  it("blocks media resource types and non-public or non-http subrequests", async () => {
    const { service, windows } = setup();
    expect((await service.extract(ENTRY_URL)).ok).toBe(true);
    const hidden = windows[0];
    for (const resourceType of ["image", "media", "font", "websocket", "webSocket"]) {
      await expect(requestDecision(hidden, { url: "https://cdn.example.com/a", resourceType })).resolves.toEqual({ cancel: true });
    }
    await expect(requestDecision(hidden, { url: "http://169.254.169.254/latest", resourceType: "xhr" })).resolves.toEqual({ cancel: true });
    await expect(requestDecision(hidden, { url: "file:///etc/passwd", resourceType: "script" })).resolves.toEqual({ cancel: true });
    await expect(requestDecision(hidden, { url: "https://cdn.example.com/app.js", resourceType: "script" })).resolves.toEqual({});
  });

  it("returns BLOCKED_ADDRESS when a main-frame redirect resolves to a private address", async () => {
    const resolveHost = vi.fn(async (host) => host === "internal.example.com" ? [{ address: "192.168.1.10", family: 4 }] : [PUBLIC_RECORD]);
    const load = async (window) => {
      const decision = await requestDecision(window, { url: "https://internal.example.com/jobs", resourceType: "mainFrame" });
      expect(decision).toEqual({ cancel: true });
      throw new Error("redirect blocked");
    };
    const { service, windows } = setup({ load, resolveHost });
    expect(await service.extract(ENTRY_URL)).toMatchObject({ ok: false, code: CODES.BLOCKED_ADDRESS });
    expect(windows[0].destroy).toHaveBeenCalledOnce();
  });

  it("fails closed when an observed connection IP is in a blocked range", async () => {
    const { service, windows } = setup({
      load: async (window) => {
        window.session.webRequest.handlers.responseStarted({
          resourceType: "xhr",
          url: "https://cdn.example.com/data",
          ip: "169.254.169.254",
        });
      },
    });
    expect(await service.extract(ENTRY_URL)).toMatchObject({ ok: false, code: CODES.BLOCKED_ADDRESS });
    expect(windows[0].webContents.stop).toHaveBeenCalledOnce();
    expect(windows[0].destroy).toHaveBeenCalledOnce();
  });

  it("prevents non-http and obviously private navigation attempts", async () => {
    const prevented = [];
    const { service } = setup({
      load: async (window) => {
        for (const [eventName, url] of [
          ["will-navigate", "file:///etc/passwd"],
          ["will-frame-navigate", "http://127.0.0.1/admin"],
          ["will-redirect", "data:text/html,blocked"],
        ]) {
          const details = {
            url,
            isMainFrame: eventName !== "will-frame-navigate",
            preventDefault: vi.fn(),
          };
          prevented.push(details);
          window.webContents.emit(eventName, details);
        }
      },
    });
    expect((await service.extract(ENTRY_URL)).ok).toBe(true);
    for (const details of prevented) expect(details.preventDefault).toHaveBeenCalledOnce();
  });

  it("returns MANUAL_CHECK_REQUIRED for CAPTCHA features", async () => {
    const { service } = setup({
      extractionResult: {
        captchaDetected: true,
        visibleTextExcerpt: "请完成安全验证",
        candidates: [],
      },
    });
    const result = await service.extract(ENTRY_URL);
    expect(result).toMatchObject({
      ok: false,
      code: CODES.MANUAL_CHECK_REQUIRED,
      reason: "CAPTCHA_DETECTED",
    });
  });

  it("returns MANUAL_CHECK_REQUIRED for a login wall without job candidates", async () => {
    const { service } = setup({
      extractionResult: {
        loginDetected: true,
        visibleTextExcerpt: "请登录后查看岗位",
        candidates: [],
      },
    });
    const result = await service.extract(ENTRY_URL);
    expect(result).toMatchObject({
      ok: false,
      code: CODES.MANUAL_CHECK_REQUIRED,
      reason: "LOGIN_REQUIRED",
    });
  });

  it("returns MANUAL_CHECK_REQUIRED when the final URL is a login route", async () => {
    const loginUrl = "https://jobs.example.com/login?next=%2Fcareers";
    const { service } = setup({
      load: async (window) => { window.url = loginUrl; },
      extractionResult: { candidates: [] },
    });
    const result = await service.extract(ENTRY_URL);
    expect(result).toMatchObject({
      ok: false,
      code: CODES.MANUAL_CHECK_REQUIRED,
      reason: "LOGIN_REQUIRED",
      finalUrl: loginUrl,
    });
  });

  it("returns MANUAL_CHECK_REQUIRED for a login redirect hop", async () => {
    const { service, windows } = setup({
      load: async (window) => {
        window.session.webRequest.handlers.beforeRedirect({
          resourceType: "mainFrame",
          redirectURL: "https://jobs.example.com/passport/login",
        });
      },
    });
    const result = await service.extract(ENTRY_URL);
    expect(result).toMatchObject({
      ok: false,
      code: CODES.MANUAL_CHECK_REQUIRED,
      reason: "LOGIN_REQUIRED",
    });
    expect(windows[0].webContents.stop).toHaveBeenCalledOnce();
  });

  it("preserves MANUAL_CHECK_REQUIRED when stopping the login redirect aborts loading", async () => {
    const { service } = setup({
      load: async (window) => {
        window.session.webRequest.handlers.beforeRedirect({
          resourceType: "mainFrame",
          redirectURL: "https://jobs.example.com/passport/login",
        });
        throw new Error("net::ERR_ABORTED");
      },
    });
    const result = await service.extract(ENTRY_URL);
    expect(result).toMatchObject({
      ok: false,
      code: CODES.MANUAL_CHECK_REQUIRED,
      reason: "LOGIN_REQUIRED",
      finalUrl: "https://jobs.example.com/passport/login",
    });
  });

  it("returns MANUAL_CHECK_REQUIRED for main-frame 401, 403 and 429 statuses", async () => {
    for (const statusCode of [401, 403, 429]) {
      const { service } = setup({
        load: async (window) => {
          window.session.webRequest.handlers.completed({ resourceType: "mainFrame", statusCode, url: ENTRY_URL });
        },
      });
      const result = await service.extract(ENTRY_URL);
      expect(result).toMatchObject({
        ok: false,
        code: CODES.MANUAL_CHECK_REQUIRED,
        reason: `HTTP_${statusCode}`,
      });
    }
  });

  it("forces window destruction and cache cleanup on hard timeout", async () => {
    const { service, windows } = setup({
      timeoutMs: 20,
      load: () => new Promise(() => {}),
    });
    const result = await service.extract(ENTRY_URL);
    expect(result).toMatchObject({ ok: false, code: CODES.TIMEOUT });
    expect(windows[0].destroy).toHaveBeenCalledOnce();
    expect(windows[0].session.clearCache).toHaveBeenCalledOnce();
    expect(windows[0].session.clearStorageData).toHaveBeenCalledOnce();
  });

  it("serializes all renders at global concurrency one", async () => {
    const gates = [];
    let active = 0;
    let maxActive = 0;
    const load = () => new Promise((resolve) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      gates.push(() => {
        active -= 1;
        resolve();
      });
    });
    const { service, windows } = setup({ load });
    const first = service.extract("https://jobs.example.com/one");
    await waitFor(() => windows.length === 1);
    const second = service.extract("https://jobs.example.com/two");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(windows).toHaveLength(1);
    gates[0]();
    expect((await first).ok).toBe(true);
    await waitFor(() => windows.length === 2);
    expect(maxActive).toBe(1);
    gates[1]();
    expect((await second).ok).toBe(true);
    expect(maxActive).toBe(1);
  });

  it("fails closed after disposal", async () => {
    const { service, windows } = setup();
    service.dispose();
    expect(await service.extract(ENTRY_URL)).toMatchObject({ ok: false, code: CODES.RENDER_UNAVAILABLE });
    expect(windows).toHaveLength(0);
  });

  it("exposes the honest Web-host degradation contract for downstream consumers", () => {
    expect(WEB_HOST_DEGRADED_RESULT).toEqual({
      ok: false,
      host: "web",
      code: CODES.DESKTOP_RENDER_UNAVAILABLE,
      reason: "DESKTOP_HOST_REQUIRED",
    });
  });

  it("matches the netGuard blocked-address boundary for representative ranges", () => {
    for (const address of [
      "0.0.0.1", "10.1.2.3", "100.64.0.1", "127.0.0.1", "169.254.169.254",
      "172.16.0.1", "192.0.0.1", "192.0.2.1", "192.168.0.1", "198.18.0.1",
      "198.51.100.1", "203.0.113.1", "224.0.0.1", "::", "::1", "::ffff:127.0.0.1",
      "64:ff9b::7f00:1", "2002:7f00:1::", "fc00::1", "fe80::1", "fec0::1", "ff00::1",
      "2001:db8::1", "2001:0::1",
    ]) {
      expect(isBlockedAddress(address), address).toBe(true);
    }
    for (const address of ["8.8.8.8", "93.184.216.34", "2001:4860:4860::8888"]) {
      expect(isBlockedAddress(address), address).toBe(false);
    }
  });

  it("uses webContents.setWebRTCIPHandlingPolicy and succeeds when session lacks it (Electron 44)", async () => {
    const webContentsWebRtc = vi.fn();
    class Electron44Window extends EventEmitter {
      constructor(options) {
        super();
        this.options = options;
        this.destroyed = false;
        this.url = "";
        const webRequest = createWebRequest();
        this.session = {
          webRequest,
          setProxy: vi.fn(() => Promise.resolve()),
          setPermissionRequestHandler: vi.fn(),
          setPermissionCheckHandler: vi.fn(),
          clearCache: vi.fn(() => Promise.resolve()),
          clearStorageData: vi.fn(() => Promise.resolve()),
        };
        this.webContents = Object.assign(new EventEmitter(), {
          session: this.session,
          setWebRTCIPHandlingPolicy: webContentsWebRtc,
          setWindowOpenHandler: vi.fn(),
          stop: vi.fn(),
          getURL: vi.fn(() => this.url),
          executeJavaScript: vi.fn(async (script) => {
            if (script.includes("MutationObserver")) return { stable: true, elapsedMs: 0 };
            return extraction({ finalUrl: this.url });
          }),
        });
        this.loadURL = vi.fn(async (url) => {
          this.url = url;
        });
        this.destroy = vi.fn(() => {
          this.destroyed = true;
        });
      }
      isDestroyed() { return this.destroyed; }
    }

    const service = createPatrolRenderService({
      BrowserWindow: Electron44Window,
      resolveHost: publicResolver(),
      timeoutMs: 1_000,
    });
    const result = await service.extract(ENTRY_URL);
    expect(result.ok).toBe(true);
    expect(result.code).toBe(CODES.OK);
    expect(webContentsWebRtc).toHaveBeenCalledWith("disable_non_proxied_udp");
  });
});

describe("patrol render transport", () => {
  function mockResponse() {
    return {
      status: null,
      body: null,
      writeHead(status, headers) {
        this.status = status;
        this.headers = headers;
      },
      end(body) {
        this.body = body ? JSON.parse(body) : null;
      },
    };
  }

  function requestWithBody(body) {
    const req = new EventEmitter();
    process.nextTick(() => {
      req.emit("data", Buffer.from(body));
      req.emit("end");
    });
    return req;
  }

  it("accepts a valid URL payload and returns the extraction contract", async () => {
    const extract = vi.fn(async () => ({ ok: true, host: "electron", code: CODES.OK, candidates: [] }));
    const transport = createPatrolRenderTransport({ extract });
    const req = requestWithBody(JSON.stringify({ url: ENTRY_URL }));
    const res = mockResponse();
    await transport(req, res);
    expect(extract).toHaveBeenCalledWith(ENTRY_URL);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, code: CODES.OK });
  });

  it("rejects malformed JSON and non-http URLs before extraction", async () => {
    const extract = vi.fn();
    const transport = createPatrolRenderTransport({ extract });
    const malformed = mockResponse();
    await transport(requestWithBody("not json"), malformed);
    expect(malformed.status).toBe(400);
    expect(malformed.body.code).toBe(CODES.INVALID_PAYLOAD);
    const invalid = mockResponse();
    await transport(requestWithBody(JSON.stringify({ url: "file:///etc/passwd" })), invalid);
    expect(invalid.status).toBe(400);
    expect(invalid.body.code).toBe(CODES.INVALID_URL);
    expect(extract).not.toHaveBeenCalled();
  });
});
