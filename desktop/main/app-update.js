// Route A self-update engine for packaged Windows and macOS installs.
//
// The renderer never supplies URLs, paths, or commands across the bridge:
// it can only ask for state, pick the release channel, start/cancel the
// pipeline, or confirm an install. Everything security-relevant resolves
// here — the GitHub release record, the installer + SHA256SUMS asset URLs,
// the HTTPS host whitelist, the byte-exact sha256 comparison, and the NSIS
// launch. Any checksum gap fails closed: the partial or mismatched package
// is deleted and nothing is ever executed unverified.
"use strict";

const fs = require("node:fs");
const http = require("node:http");
const https = require("node:https");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");

const UPDATE_CHANNELS = Object.freeze({
  getState: "appUpdate:getState",
  setChannel: "appUpdate:setChannel",
  checkForUpdate: "appUpdate:checkForUpdate",
  startDownload: "appUpdate:startDownload",
  cancelDownload: "appUpdate:cancelDownload",
  install: "appUpdate:install",
  progress: "appUpdate:progress",
});

const CHANNEL_FILE_NAME = "update-channel.json";
const CHANNELS = Object.freeze(["stable", "rc"]);

// Default HTTPS whitelist: the GitHub API host the release record comes
// from and the two CDN hosts release downloads redirect to. An optional
// mirror (VOCATRYA_UPDATE_MIRROR_URL) adds exactly one configured host —
// never a free-form value from the renderer.
const DEFAULT_ALLOWED_HOSTS = Object.freeze([
  "github.com",
  "api.github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
]);

const UPDATE_MIRROR_ENV = "VOCATRYA_UPDATE_MIRROR_URL";
const GITHUB_REPO = "Shushushu-coder/vocatrya";
const INSTALLER_NAME_PATTERN = /^Vocatrya-Setup-.+-x64\.exe$/;
const SUMS_FILE_NAME = "SHA256SUMS.txt";
const INSTALL_RESULT_FILE_NAME = "install-result.txt";
const MAX_REDIRECTS = 5;
const REQUEST_TIMEOUT_MS = 30_000;
const JSON_BODY_MAX_BYTES = 4 * 1024 * 1024;
const SUMS_MAX_BYTES = 64 * 1024;
const INSTALLER_MAX_BYTES = 512 * 1024 * 1024;
const RELEASE_NOTES_MAX_CHARS = 32_000;
const CHECK_CACHE_TTL_MS = 10 * 60 * 1000;

class UpdateError extends Error {
  constructor(code, message) {
    super(message || code);
    this.code = code;
  }
}

function updateError(code, message) {
  return new UpdateError(code, message);
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function readCheckForUpdateOptions(payload) {
  if (payload === undefined) return { automatic: false, force: false };
  if (!isPlainObject(payload)) {
    throw updateError("INVALID_CHECK_OPTIONS", "Update check options must be an object");
  }
  for (const key of Object.keys(payload)) {
    if (key !== "automatic" && key !== "force") {
      throw updateError("INVALID_CHECK_OPTIONS", `Unknown update check option: ${key}`);
    }
  }
  for (const key of ["automatic", "force"]) {
    if (payload[key] !== undefined && typeof payload[key] !== "boolean") {
      throw updateError("INVALID_CHECK_OPTIONS", `Update check option ${key} must be boolean`);
    }
  }
  return { automatic: payload.automatic === true, force: payload.force === true };
}

// Semver compare kept in lockstep with src/lib/version.ts: the numeric core
// decides first; a stable core outranks every prerelease; prerelease
// identifiers follow semver ordering (numeric < alphanumeric, longer list
// wins on ties). Build metadata is ignored.
function parseVersion(value) {
  const trimmed = String(value || "").trim().replace(/^v/i, "").split("+")[0];
  const dash = trimmed.indexOf("-");
  const main = dash === -1 ? trimmed : trimmed.slice(0, dash);
  const pre = dash === -1 ? null : trimmed.slice(dash + 1) || null;
  if (!/^\d+(\.\d+)*$/.test(main)) return null;
  return { core: main.split(".").map(Number), pre: pre ? pre.split(".") : null };
}

function comparePrerelease(a, b) {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (a[i] === undefined) return -1;
    if (b[i] === undefined) return 1;
    const aNumeric = /^\d+$/.test(a[i]);
    const bNumeric = /^\d+$/.test(b[i]);
    if (aNumeric !== bNumeric) return aNumeric ? -1 : 1;
    if (aNumeric && Number(a[i]) !== Number(b[i])) return Number(a[i]) < Number(b[i]) ? -1 : 1;
    if (!aNumeric && a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return 0;
}

function compareVersions(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < Math.max(pa.core.length, pb.core.length); i++) {
    const diff = (pa.core[i] ?? 0) - (pb.core[i] ?? 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  if (pa.pre === null && pb.pre === null) return 0;
  if (pa.pre === null) return 1;
  if (pb.pre === null) return -1;
  return comparePrerelease(pa.pre, pb.pre);
}

function isNewerVersion(latest, current) {
  return compareVersions(latest, current) > 0;
}

function tagVersion(tag) {
  return String(tag || "").trim().replace(/^v/i, "");
}

function expectedInstallerName(version) {
  return `Vocatrya-Setup-${version}-x64.exe`;
}

// sha256sum output: "<64-hex><spaces><filename>" per line. A file that
// parses to zero entries is malformed — callers treat it as tampered, not
// as "no entry found".
function parseSha256Sums(text) {
  if (typeof text !== "string") return null;
  const entries = new Map();
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^([0-9a-fA-F]{64})\s+\*?(\S+)\s*$/);
    if (match) entries.set(match[2], match[1].toLowerCase());
  }
  return entries.size > 0 ? entries : null;
}

// The update channel preference is device state: a tiny validated JSON
// document beside desktop-settings.json. Anything unreadable or unknown
// falls back to the stable channel — RC is strictly opt-in.
function createUpdateChannelStore({ filePath, fsImpl = fs } = {}) {
  if (typeof filePath !== "string" || !filePath.trim()) {
    throw new Error("Update channel file path is required");
  }
  function read() {
    let raw;
    try {
      raw = fsImpl.readFileSync(filePath, "utf8");
    } catch {
      return "stable";
    }
    try {
      const parsed = JSON.parse(raw);
      return parsed && parsed.channel === "rc" ? "rc" : "stable";
    } catch {
      return "stable";
    }
  }
  function write(channel) {
    if (!CHANNELS.includes(channel)) {
      throw updateError("INVALID_CHANNEL", "Update channel must be stable or rc");
    }
    fsImpl.mkdirSync(path.dirname(filePath), { recursive: true });
    const temporary = `${filePath}.${process.pid}.tmp`;
    try {
      fsImpl.writeFileSync(temporary, `${JSON.stringify({ channel }, null, 2)}\n`, "utf8");
      fsImpl.renameSync(temporary, filePath);
    } catch (error) {
      try {
        fsImpl.rmSync(temporary, { force: true });
      } catch {
        // The temporary file may never have been created.
      }
      throw error;
    }
    return channel;
  }
  return { filePath, read, write };
}

function psQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function createAppUpdateService({
  app,
  fsImpl = fs,
  httpImpl = http,
  httpsImpl = https,
  electronNet = null,
  spawnImpl = spawn,
  cacheDir,
  channelStore,
  emitState,
  requestQuit,
  githubRepo = GITHUB_REPO,
  apiBaseUrl = "https://api.github.com",
  mirrorBaseUrl = process.env[UPDATE_MIRROR_ENV] || "",
  // Loopback HTTP is never acceptable for real downloads; this whitelist
  // exists so isolated tests can exercise the full pipeline on 127.0.0.1.
  allowedHttpHosts = [],
  platform = process.platform,
  arch = process.arch,
  macPublicKey,
  macHandoff = require("./mac-update").prepareMacUpdate,
  execPath = process.execPath,
  pid = process.pid,
  isPackaged = undefined,
  appVersion = undefined,
  logFilePath = null,
  logger = console,
} = {}) {
  if (!cacheDir) throw new Error("update cacheDir is required");
  const mac = platform === "darwin" && ["x64", "arm64"].includes(arch);
  const packaged = typeof isPackaged === "boolean" ? isPackaged : Boolean(app && app.isPackaged);
  const currentVersion =
    typeof appVersion === "string" && appVersion.trim()
      ? appVersion.trim()
      : app && typeof app.getVersion === "function"
        ? app.getVersion()
        : "0.0.0";

  const allowedHosts = new Set(DEFAULT_ALLOWED_HOSTS);
  let mirror = null;
  if (typeof mirrorBaseUrl === "string" && mirrorBaseUrl.trim()) {
    try {
      const candidate = new URL(mirrorBaseUrl.trim());
      if (candidate.protocol === "https:") {
        allowedHosts.add(candidate.hostname);
        mirror = candidate;
      }
    } catch {
      // An unparsable or non-HTTPS mirror is ignored, not honored.
    }
  }
  const httpHostWhitelist = new Set(allowedHttpHosts);

  let operation = null;
  let aborted = false;
  let activeRequest = null;
  let activeStream = null;
  let activeDownloadController = null;
  let check = initialCheckState(channelStore ? channelStore.read() : "stable");
  let activeCheck = null;
  let checkGeneration = 0;
  // Loaded once from install-result.txt and retained for the current session so
  // duplicate getState()/emit() calls never erase a previous install's error
  // before the user opens the update popover.
  let lastInstallState = undefined;

  function logUpdate(level, message) {
    const line = `[app-update] ${message}`;
    try {
      if (level === "error") logger?.error?.(line);
      else if (level === "warn") logger?.warn?.(line);
      else logger?.log?.(line);
    } catch {
      // Logging must never affect update execution.
    }
    if (typeof logFilePath === "string" && logFilePath.trim()) {
      try {
        fsImpl.mkdirSync(path.dirname(logFilePath), { recursive: true });
        fsImpl.appendFileSync(logFilePath, `${new Date().toISOString()} [${level}] ${message}\n`, "utf8");
      } catch {
        // Best-effort file log only.
      }
    }
  }

  function emit() {
    if (typeof emitState === "function") {
      try {
        emitState(getState());
      } catch {
        // Event delivery must never break the pipeline itself.
      }
    }
  }

  function setOperation(next) {
    operation = next;
    emit();
  }

  function isSupported() {
    return packaged && (platform === "win32" || mac);
  }

  function supportReason() {
    if (!packaged) return "unpackaged";
    if (platform !== "win32" && !mac) return "platform";
    return "ok";
  }

  // HTTPS only, exact-host whitelist. A renderer can never reach this —
  // every URL is resolved here from the release record or the configured
  // mirror. `allowedHttpHosts` is empty outside isolated loopback tests.
  function assertAllowedUrl(rawUrl) {
    let parsed;
    try {
      parsed = new URL(String(rawUrl));
    } catch {
      throw updateError("URL_NOT_ALLOWED", `Unparsable update URL: ${String(rawUrl).slice(0, 64)}`);
    }
    if (parsed.protocol === "https:" && allowedHosts.has(parsed.hostname)) return parsed;
    if (parsed.protocol === "http:" && httpHostWhitelist.has(parsed.hostname)) return parsed;
    throw updateError("URL_NOT_ALLOWED", `Blocked update URL host: ${parsed.hostname || "unknown"}`);
  }

  function transportFor(parsedUrl) {
    if (parsedUrl.protocol === "https:") return httpsImpl;
    if (parsedUrl.protocol === "http:") return httpImpl;
    throw updateError("URL_NOT_ALLOWED", `Blocked update URL scheme: ${parsedUrl.protocol}`);
  }

  function normalizeElectronHeaders(headers) {
    const normalized = {};
    if (!headers || typeof headers !== "object") return normalized;
    for (const [key, value] of Object.entries(headers)) {
      normalized[key.toLowerCase()] = Array.isArray(value) ? value.join(", ") : value;
    }
    return normalized;
  }

  function patchElectronResponse(response, request) {
    try {
      response.headers = normalizeElectronHeaders(response.headers);
    } catch {
      // Header normalization is best-effort; Electron exposes the same keys lowercase.
    }
    if (typeof response.resume !== "function") response.resume = () => {};
    if (typeof response.pause !== "function") response.pause = () => {};
    if (typeof response.destroy !== "function") {
      response.destroy = () => {
        if (typeof request.abort === "function") request.abort();
        else if (typeof request.destroy === "function") request.destroy();
      };
    }
    return response;
  }

  function electronRequestOnce(url, { headers = {}, signal } = {}) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let request;
      let timeout = null;
      let cleanup = () => {};
      const destroyRequest = () => {
        if (!request) return;
        try {
          if (typeof request.abort === "function") request.abort();
          else if (typeof request.destroy === "function") request.destroy();
        } catch {
          // The request may already be gone.
        }
      };
      const fail = (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };
      const succeed = (response) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(response);
      };
      const onAbort = () => {
        destroyRequest();
        fail(updateError("CANCELLED", "Update download was cancelled"));
      };
      const cancellationHandle = { destroy: destroyRequest };
      try {
        const parsed = assertAllowedUrl(url);
        request = electronNet.request({
          url: parsed.toString(),
          method: "GET",
          redirect: "manual",
        });
        for (const [name, value] of Object.entries(headers)) {
          if (typeof request.setHeader === "function") request.setHeader(name, value);
        }
      } catch (error) {
        fail(error);
        return;
      }
      cleanup = () => {
        if (timeout) clearTimeout(timeout);
        if (signal) signal.removeEventListener("abort", onAbort);
        try {
          request.removeAllListeners();
        } catch {
          // Listener cleanup is best-effort once the request has settled.
        }
        if (activeRequest === cancellationHandle) activeRequest = null;
      };
      if (signal) activeRequest = cancellationHandle;
      timeout = setTimeout(() => {
        destroyRequest();
        fail(updateError("DOWNLOAD_TIMEOUT", "Update request timed out"));
      }, REQUEST_TIMEOUT_MS);
      if (typeof timeout.unref === "function") timeout.unref();
      request.once("error", (error) => {
        fail(updateError("DOWNLOAD_FAILED", `Update request failed: ${error.code || error.message}`));
      });
      request.once("redirect", (statusCode, _method, redirectUrl, responseHeaders) => {
        const normalized = normalizeElectronHeaders(responseHeaders);
        if (redirectUrl) normalized.location = redirectUrl;
        succeed({
          statusCode: typeof statusCode === "number" ? statusCode : 0,
          headers: normalized,
          resume: () => {},
          pause: () => {},
          destroy: () => {},
        });
        destroyRequest();
      });
      request.once("response", (response) => {
        succeed(patchElectronResponse(response, request));
      });
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }
      try {
        request.end();
      } catch (error) {
        fail(error);
      }
    });
  }

  // One GET with manual redirect handling: each hop is re-validated through
  // the same whitelist so a whitelisted entry point can never bounce the
  // download onto an arbitrary host or downgrade to plain http.
  function nodeRequestOnce(url, { headers = {}, signal } = {}) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let request;
      // A no-op until the request exists — a blocked URL fails before any
      // socket is created and must still reach fail() cleanly.
      let cleanup = () => {};
      const fail = (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };
      const succeed = (response) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(response);
      };
      const onAbort = () => {
        try {
          request.destroy();
        } catch {
          // The request may already be gone.
        }
        fail(updateError("CANCELLED", "Update download was cancelled"));
      };
      try {
        request = transportFor(assertAllowedUrl(url)).get(url, { headers }, succeed);
      } catch (error) {
        fail(error);
        return;
      }
      cleanup = () => {
        if (signal) signal.removeEventListener("abort", onAbort);
        request.setTimeout(0);
        request.removeListener("error", fail);
        if (activeRequest === request) activeRequest = null;
      };
      if (signal) activeRequest = request;
      request.setTimeout(REQUEST_TIMEOUT_MS, () => {
        request.destroy();
        fail(updateError("DOWNLOAD_TIMEOUT", "Update request timed out"));
      });
      request.once("error", (error) => {
        fail(updateError("DOWNLOAD_FAILED", `Update request failed: ${error.code || error.message}`));
      });
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }
    });
  }

  function requestOnce(url, options = {}) {
    const parsed = assertAllowedUrl(url);
    if (electronNet && typeof electronNet.request === "function") {
      return electronRequestOnce(parsed.toString(), options);
    }
    return nodeRequestOnce(parsed.toString(), options);
  }

  async function requestWithRedirects(url, options = {}, redirectsLeft = MAX_REDIRECTS) {
    const response = await requestOnce(url, options);
    const status = response.statusCode || 0;
    if ([301, 302, 303, 307, 308].includes(status)) {
      const location = response.headers.location;
      response.resume();
      if (!location) {
        throw updateError("DOWNLOAD_FAILED", `Redirect without location (HTTP ${status})`);
      }
      if (redirectsLeft <= 0) {
        throw updateError("DOWNLOAD_FAILED", "Update download exceeded the redirect limit");
      }
      // Resolve relative redirects, then re-validate the next hop — never
      // follow blindly.
      let next;
      try {
        next = assertAllowedUrl(new URL(location, url).toString());
      } catch (error) {
        if (error instanceof UpdateError) throw error;
        throw updateError("DOWNLOAD_FAILED", "Update redirect target was unparsable");
      }
      return requestWithRedirects(next.toString(), options, redirectsLeft - 1);
    }
    return response;
  }

  async function downloadToString(url, { signal, maxBytes = JSON_BODY_MAX_BYTES, accept = "application/vnd.github+json" } = {}) {
    const response = await requestWithRedirects(url, {
      headers: {
        Accept: accept,
        "Cache-Control": "no-cache",
        "User-Agent": "vocatrya-update",
      },
      signal,
    });
    const status = response.statusCode || 0;
    if (status !== 200) {
      response.resume();
      const error = updateError("DOWNLOAD_FAILED", `Update metadata returned HTTP ${status}`);
      error.status = status;
      throw error;
    }
    // While the body streams, the cancellable unit is the response — the
    // request object was already retired when headers arrived.
    if (signal) activeRequest = response;
    return new Promise((resolve, reject) => {
      let settled = false;
      const onSignalAbort = () => {
        try {
          response.destroy();
        } catch {
          // Already closed.
        }
        done(updateError("CANCELLED", "Update download was cancelled"));
      };
      const done = (error, text) => {
        if (settled) return;
        settled = true;
        if (signal) signal.removeEventListener("abort", onSignalAbort);
        if (activeRequest === response) activeRequest = null;
        response.removeAllListeners();
        error ? reject(error) : resolve(text);
      };
      const onEarlyClose = () => {
        if (!settled) {
          done(
            signal?.aborted
              ? updateError("CANCELLED", "Update download was cancelled")
              : updateError("DOWNLOAD_FAILED", "Update metadata stream closed early"),
          );
        }
      };
      const chunks = [];
      let size = 0;
      response.on("data", (chunk) => {
        size += chunk.length;
        if (size > maxBytes) {
          response.destroy();
          done(updateError("DOWNLOAD_FAILED", "Update metadata exceeded the size bound"));
          return;
        }
        chunks.push(chunk);
      });
      response.once("end", () => done(null, Buffer.concat(chunks).toString("utf8")));
      response.once("error", (error) =>
        done(updateError("DOWNLOAD_FAILED", `Update metadata failed: ${error.message}`)),
      );
      response.once("aborted", onEarlyClose);
      response.once("close", onEarlyClose);
      if (signal) {
        if (signal.aborted) {
          onSignalAbort();
          return;
        }
        signal.addEventListener("abort", onSignalAbort, { once: true });
      }
    });
  }

  async function fetchJson(url, options = {}) {
    const text = await downloadToString(url, options);
    try {
      return JSON.parse(text);
    } catch {
      throw updateError("RELEASE_NOT_FOUND", "Update metadata was not valid JSON");
    }
  }

  function releaseApiUrl(channel) {
    const base = String(apiBaseUrl).replace(/\/+$/, "");
    if (mac || channel === "rc") {
      return `${base}/repos/${githubRepo}/releases?per_page=20`;
    }
    return `${base}/repos/${githubRepo}/releases/latest`;
  }

  // The mirror is a preconfigured flat HTTPS host that serves the same
  // asset names (installer + SHA256SUMS.txt). It replaces only the asset
  // download base — release resolution still reads GitHub so tags and
  // checksums keep one authority.
  function assetDownloadUrl(asset) {
    if (!mirror) return asset.url;
    const base = mirror.toString().replace(/\/+$/, "");
    return `${base}/${encodeURIComponent(asset.name)}`;
  }

  function pickReleaseForChannel(channel, payload) {
    if (!mac && channel !== "rc") return payload && typeof payload === "object" ? payload : null;
    if (!Array.isArray(payload)) return null;
    let best = null;
    for (const candidate of payload) {
      if (!candidate || candidate.draft === true || typeof candidate.tag_name !== "string") continue;
      if (!parseVersion(candidate.tag_name)) continue;
      if (mac) {
        if (!/^v?\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?$/i.test(candidate.tag_name)) continue;
        if (channel !== "rc" && (candidate.prerelease || parseVersion(candidate.tag_name).pre)) continue;
        const { installer, sums } = selectAssets(candidate);
        if (!installer || !sums) continue;
      }
      if (!best || compareVersions(candidate.tag_name, best.tag_name) > 0) best = candidate;
    }
    return best;
  }

  function selectAssets(release) {
    const assets = Array.isArray(release?.assets) ? release.assets : [];
    const version = tagVersion(release.tag_name);
    const expectedName = mac ? `Vocatrya-${version}-mac-${arch}.zip` : expectedInstallerName(version);
    let installer = assets.find((a) => a && a.name === expectedName);
    if (!mac && !installer) {
      const candidates = assets.filter((a) => a && typeof a.name === "string" && INSTALLER_NAME_PATTERN.test(a.name));
      if (candidates.length === 1) installer = candidates[0];
    }
    const sumsName = mac ? expectedName + ".sha256" : SUMS_FILE_NAME;
    const sums = assets.find((a) => a && a.name === sumsName);
    const toAsset = (a) =>
      a && typeof a.browser_download_url === "string"
        ? { name: a.name, url: a.browser_download_url, size: typeof a.size === "number" ? a.size : null }
        : null;
    return { installer: toAsset(installer), sums: toAsset(sums) };
  }

  // Anonymous GitHub API quota is shared by the network. If exhausted,
  // check the public release pages. Only accept strict tags and construct
  // asset URLs ourselves. Signature and hash verification stay mandatory.
  async function macPublicReleases(channel, signal) {
    const base = "https://github.com/" + githubRepo + "/releases";
    const tags = [];
    if (channel === "rc") {
      const feed = await downloadToString(base + ".atom", { signal, accept: "application/atom+xml" });
      for (const [, tag] of feed.matchAll(/<id>tag:github\.com,2008:Repository\/\d+\/(v?\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?)<\/id>/gi)) {
        tags.push(tag);
      }
    } else {
      const response = await requestOnce(base + "/latest", { signal, headers: { "User-Agent": "vocatrya-update" } });
      response.resume();
      const prefix = base + "/tag/";
      const url = String(response.headers.location || "");
      if (url.startsWith(prefix) && /^v?\d+\.\d+\.\d+$/i.test(url.slice(prefix.length))) tags.push(url.slice(prefix.length));
    }
    if (!tags.length) throw updateError("RELEASE_NOT_FOUND", "Missing GitHub release tag");
    for (const tag of tags.filter(t => isNewerVersion(t, currentVersion)).sort((a, b) => compareVersions(b, a)).slice(0, 3)) {
      const page = await downloadToString(base + "/expanded_assets/" + tag, { signal, accept: "text/html" });
      const name = "Vocatrya-" + tagVersion(tag) + "-mac-" + arch + ".zip";
      const assets = [name, name + ".sha256"].map(file => ({
        name: file, browser_download_url: base + "/download/" + tag + "/" + file,
      }));
      if (assets.every(a => page.includes('href="' + new URL(a.browser_download_url).pathname + '"'))) {
        return [{ tag_name: tag, html_url: base + "/tag/" + tag, assets }];
      }
    }
    return [];
  }

  async function resolveLatestRelease(channel, signal) {
    let payload;
    try {
      payload = await fetchJson(releaseApiUrl(channel), { signal });
    } catch (error) {
      if (!mac || apiBaseUrl !== "https://api.github.com" || ![403, 429].includes(error.status)) throw error;
      payload = await macPublicReleases(channel, signal);
    }
    const release = pickReleaseForChannel(channel, payload);
    // A repository may have only Windows releases. Do not advertise them.
    if (mac && Array.isArray(payload) && !release) {
      return { tag: currentVersion, version: currentVersion, releaseUrl: null, releaseNotesBody: null };
    }
    if (!release || typeof release.tag_name !== "string" || !parseVersion(release.tag_name)) {
      throw updateError("RELEASE_NOT_FOUND", "No usable release was found");
    }
    const { installer, sums } = selectAssets(release);
    const body = typeof release.body === "string" ? release.body : null;
    return {
      tag: release.tag_name,
      version: tagVersion(release.tag_name),
      releaseUrl: typeof release.html_url === "string" ? release.html_url : null,
      releaseNotesBody: body ? body.slice(0, RELEASE_NOTES_MAX_CHARS) : null,
      installer,
      sums,
    };
  }

  async function resolveTargetRelease(channel, signal) {
    const release = await resolveLatestRelease(channel, signal);
    if (!isNewerVersion(release.tag, currentVersion)) {
      throw updateError("NOT_NEWER", `Release ${release.tag} is not newer than ${currentVersion}`);
    }
    if (!release.installer) {
      throw updateError("ASSET_NOT_FOUND", `Release ${release.tag} carries no x64 installer asset`);
    }
    if (!release.sums) {
      throw updateError("CHECKSUM_MISSING", `Release ${release.tag} carries no ${SUMS_FILE_NAME}`);
    }
    return {
      tag: release.tag,
      version: release.version,
      releaseUrl: release.releaseUrl,
      installer: release.installer,
      sums: release.sums,
    };
  }

  async function downloadFile(url, destPath, { signal, onProgress, maxBytes = INSTALLER_MAX_BYTES } = {}) {
    const response = await requestWithRedirects(url, {
      headers: { Accept: "application/octet-stream", "User-Agent": "vocatrya-update" },
      signal,
    });
    const status = response.statusCode || 0;
    if (status !== 200) {
      response.resume();
      throw updateError("DOWNLOAD_FAILED", `Installer download returned HTTP ${status}`);
    }
    const total = Number(response.headers["content-length"] || 0) || null;
    if (total !== null && total > maxBytes) {
      response.resume();
      throw updateError("DOWNLOAD_FAILED", "Installer exceeds the size bound");
    }
    const partPath = `${destPath}.part`;
    await fsImpl.promises.mkdir(path.dirname(destPath), { recursive: true });
    const stream = fsImpl.createWriteStream(partPath);
    activeStream = stream;
    // While the body streams, the cancellable unit is the response — the
    // request object was already retired when headers arrived.
    if (signal) activeRequest = response;
    let received = 0;
    try {
      await new Promise((resolve, reject) => {
        let settled = false;
        // "end" resolves through the write stream's flush callback; the
        // response's own "close" can fire first on a normal completion —
        // only an early close (before "end") is an abort/failure.
        let ended = false;
        const onSignalAbort = () => {
          try {
            response.destroy();
          } catch {
            // Already closed.
          }
          stream.destroy();
          done(updateError("CANCELLED", "Update download was cancelled"));
        };
        const done = (error) => {
          if (settled) return;
          settled = true;
          if (signal) signal.removeEventListener("abort", onSignalAbort);
          response.removeAllListeners();
          stream.removeAllListeners();
          activeStream = null;
          if (activeRequest === response) activeRequest = null;
          error ? reject(error) : resolve();
        };
        const onEarlyClose = () => {
          if (!settled && !ended) {
            stream.destroy();
            done(
              signal?.aborted
                ? updateError("CANCELLED", "Update download was cancelled")
                : updateError("DOWNLOAD_FAILED", "Installer stream closed early"),
            );
          }
        };
        response.on("data", (chunk) => {
          received += chunk.length;
          if (received > maxBytes) {
            response.destroy();
            stream.destroy();
            done(updateError("DOWNLOAD_FAILED", "Installer exceeds the size bound"));
            return;
          }
          if (typeof onProgress === "function") {
            try {
              onProgress(received, total);
            } catch {
              // Progress reporting never affects the transfer.
            }
          }
          if (!stream.write(chunk)) {
            response.pause();
            stream.once("drain", () => response.resume());
          }
        });
        response.once("end", () => {
          ended = true;
          stream.end(() => done(null));
        });
        response.once("error", (error) => {
          stream.destroy();
          done(updateError("DOWNLOAD_FAILED", `Installer stream failed: ${error.message}`));
        });
        response.once("aborted", onEarlyClose);
        response.once("close", onEarlyClose);
        stream.once("error", (error) => {
          response.destroy();
          done(updateError("DOWNLOAD_FAILED", `Installer write failed: ${error.message}`));
        });
        if (signal) {
          if (signal.aborted) {
            onSignalAbort();
            return;
          }
          signal.addEventListener("abort", onSignalAbort, { once: true });
        }
      });
      await fsImpl.promises.rename(partPath, destPath);
      return { filePath: destPath, receivedBytes: received, totalBytes: total };
    } catch (error) {
      try {
        stream.destroy();
      } catch {
        // Already gone.
      }
      try {
        await fsImpl.promises.rm(partPath, { force: true });
      } catch {
        // Cleanup failure must not mask the real error.
      }
      throw error;
    }
  }

  async function sha256File(filePath) {
    return new Promise((resolve, reject) => {
      const hash = crypto.createHash("sha256");
      const stream = fsImpl.createReadStream(filePath);
      stream.on("data", (chunk) => hash.update(chunk));
      stream.once("end", () => resolve(hash.digest("hex")));
      stream.once("error", (error) => reject(updateError("DOWNLOAD_FAILED", `Checksum read failed: ${error.message}`)));
    });
  }

  async function removeDirQuietly(dir) {
    try {
      await fsImpl.promises.rm(dir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup; failures stay visible in the error path.
    }
  }

  function cancelActiveTransfer() {
    if (activeRequest) {
      try {
        activeRequest.destroy();
      } catch {
        // Already closed.
      }
    }
    if (activeStream) {
      try {
        activeStream.destroy();
      } catch {
        // Already closed.
      }
    }
  }

  async function runPipeline(channel, signal) {
    const snapshot = { phase: "resolving", channel };
    setOperation(snapshot);
    const release = await resolveTargetRelease(channel, signal);
    const tagDir = path.join(cacheDir, release.version);
    await fsImpl.promises.mkdir(tagDir, { recursive: true });
    const installerPath = path.join(tagDir, release.installer.name);

    // Checksum manifest first: a release that cannot prove its hashes is a
    // release we never download the body of.
    if (aborted || signal?.aborted) throw updateError("CANCELLED", "Update download was cancelled");
    let sumsText;
    try {
      sumsText = await downloadToString(assetDownloadUrl(release.sums), {
        signal,
        maxBytes: SUMS_MAX_BYTES,
      });
    } catch (error) {
      if (aborted || signal?.aborted) throw updateError("CANCELLED", "Update download was cancelled");
      if (error instanceof UpdateError && error.code !== "DOWNLOAD_FAILED") throw error;
      throw updateError("CHECKSUM_MISSING", `${SUMS_FILE_NAME} could not be fetched`);
    }
    const entries = parseSha256Sums(sumsText);
    if (!entries) {
      throw updateError("CHECKSUM_MISSING", `${SUMS_FILE_NAME} was empty or malformed`);
    }
    const expectedHex = entries.get(release.installer.name);
    if (!expectedHex) {
      throw updateError("CHECKSUM_ENTRY_MISSING", `${SUMS_FILE_NAME} has no entry for ${release.installer.name}`);
    }

    if (mac) {
      const key = macPublicKey || fsImpl.readFileSync(path.join(process.resourcesPath, "update-public.pem"));
      if (!require("./mac-update").verifyManifest(sumsText, release.installer.name, expectedHex, key)) {
        throw updateError("SIGNATURE_INVALID", "Mac update signature is missing or invalid");
      }
    }

    setOperation({ ...snapshot, phase: "downloading", tag: release.tag, version: release.version, receivedBytes: 0, totalBytes: null });
    const result = await downloadFile(assetDownloadUrl(release.installer), installerPath, {
      signal,
      onProgress: (receivedBytes, totalBytes) => {
        if (operation && operation.phase === "downloading") {
          setOperation({ ...operation, receivedBytes, totalBytes });
        }
      },
    });

    setOperation({ ...operation, phase: "verifying", tag: release.tag, version: release.version });
    const actualHex = await sha256File(result.filePath);
    if (actualHex !== expectedHex) {
      await removeDirQuietly(tagDir);
      throw updateError("CHECKSUM_MISMATCH", "Installer hash does not match the release manifest");
    }
    // Housekeeping: drop installers staged for other versions so the cache
    // cannot accumulate one NSIS payload per attempted update.
    try {
      for (const entry of await fsImpl.promises.readdir(cacheDir, { withFileTypes: true })) {
        if (entry.isDirectory() && entry.name !== release.version) {
          await removeDirQuietly(path.join(cacheDir, entry.name));
        }
      }
    } catch {
      // Pruning failure never fails a verified update.
    }

    setOperation({
      phase: "ready",
      tag: release.tag,
      version: release.version,
      releaseUrl: release.releaseUrl,
      filePath: result.filePath,
      expectedHex,
      receivedBytes: result.receivedBytes,
      totalBytes: result.totalBytes,
    });
    return { ok: true, version: release.version };
  }

  async function startDownload() {
    if (!isSupported()) {
      throw updateError("UPDATE_NOT_SUPPORTED", "In-app update requires a packaged desktop install");
    }
    if (operation && ["resolving", "downloading", "verifying", "installing"].includes(operation.phase)) {
      throw updateError("UPDATE_BUSY", "An update operation is already running");
    }
    aborted = false;
    // Starting a fresh download clears any prior install failure notice for this session.
    lastInstallState = null;
    const channel = channelStore ? channelStore.read() : "stable";
    const controller = new AbortController();
    activeDownloadController = controller;
    try {
      logUpdate("info", `starting update download (channel=${channel})`);
      return await runPipeline(channel, controller.signal);
    } catch (error) {
      const code = aborted || controller.signal.aborted
        ? "CANCELLED"
        : error instanceof UpdateError
          ? error.code
          : "DOWNLOAD_FAILED";
      logUpdate("warn", `update download ended with ${code}`);
      if (code === "CANCELLED") {
        setOperation({ phase: "cancelled", channel });
      } else {
        setOperation({ phase: "error", channel, error: { code } });
      }
      throw error;
    } finally {
      if (activeDownloadController === controller) activeDownloadController = null;
    }
  }

  async function cancelDownload() {
    aborted = true;
    activeDownloadController?.abort();
    cancelActiveTransfer();
    const cancelled = Boolean(operation && ["resolving", "downloading", "verifying"].includes(operation.phase));
    if (cancelled && operation) {
      if (typeof operation.version === "string" && operation.version) {
        await removeDirQuietly(path.join(cacheDir, operation.version));
      }
      setOperation({ phase: "cancelled", channel: operation.channel });
    }
    return { ok: true, cancelled };
  }

  function buildInstallLauncherScript() {
    // Windows Script Host is the independent boundary: the update PowerShell
    // must not remain a direct child of the quitting Electron process. Keep the
    // launcher ASCII-only and pass the potentially non-ASCII script path as an
    // argument rather than embedding it in the script text.
    return [
      "Set shell = CreateObject(\"Wscript.Shell\")",
      "If WScript.Arguments.Count = 2 Then",
      "  scriptPath = WScript.Arguments.Item(0)",
      "  shell.Run \"powershell.exe -NoProfile -STA -ExecutionPolicy Bypass -File \" & Chr(34) & scriptPath & Chr(34) & \" \" & WScript.Arguments.Item(1), 0, False",
      "End If",
      "",
    ].join("\r\n");
  }

  function buildInstallScript({ installerPath, resultPath, targetVersion = "", logPath = null }) {
    const effectiveLogPath = logPath || path.join(cacheDir, "install-update.log");
    const versionLabel = targetVersion ? `Vocatrya ${targetVersion}` : "Vocatrya";
    const lines = [
      "# Vocatrya in-app update: wait for the app to exit, run the NSIS",
      "# silent install over the recorded install directory with visible",
      "# progress feedback, and relaunch cleanly.",
      "param([Parameter(Mandatory)][guid]$attempt)",
      "$signal = Join-Path $PSScriptRoot $attempt.ToString()",
      "$ErrorActionPreference = 'Continue'",
      `$installerPath = ${psQuote(installerPath)}`,
      `$resultPath = ${psQuote(resultPath)}`,
      `$execPath = ${psQuote(execPath)}`,
      `$logPath = ${psQuote(effectiveLogPath)}`,
      `$versionLabel = ${psQuote(versionLabel)}`,
      "$installDir = Split-Path -Path $execPath -Parent",
      "",
      "function Write-UpdateLog([string]$msg) {",
      "  try {",
      "    $dir = Split-Path -Path $logPath -Parent",
      "    if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }",
      "    Add-Content -LiteralPath $logPath -Value ('{0} {1}' -f (Get-Date -Format 'o'), $msg) -Encoding utf8",
      "  } catch {}",
      "}",
      "",
      `Write-UpdateLog ("handoff started pid=${pid} target=" + $versionLabel + " installDir=" + $installDir)`,
      "",
      "try {",
      "  Add-Type -AssemblyName System.Windows.Forms -ErrorAction Stop",
      "  Add-Type -AssemblyName System.Drawing -ErrorAction Stop",
      "  [System.Windows.Forms.Application]::EnableVisualStyles()",
      "  $form = New-Object System.Windows.Forms.Form",
      "  $form.Text = 'Vocatrya 更新'",
      "  $form.ClientSize = New-Object System.Drawing.Size(420, 122)",
      "  $form.StartPosition = 'CenterScreen'",
      "  $form.FormBorderStyle = 'FixedDialog'",
      "  $form.ControlBox = $true",
      "  $form.Add_FormClosing({ param($sender, $eventArgs)",
      "    if ($eventArgs.CloseReason -eq 'UserClosing') {",
      "      $eventArgs.Cancel = $true",
      "      $sender.WindowState = 'Minimized'",
      "    }",
      "  })",
      "  $form.MaximizeBox = $false",
      "  $form.MinimizeBox = $true",
      "  $form.TopMost = $false",
      "  try { $form.Icon = [System.Drawing.Icon]::ExtractAssociatedIcon($execPath) } catch {}",
      "  $logo = New-Object System.Windows.Forms.PictureBox",
      "  $logo.Bounds = New-Object System.Drawing.Rectangle(20, 21, 36, 36)",
      "  $logo.SizeMode = 'Zoom'",
      "  $logo.Image = $form.Icon.ToBitmap()",
      "  $form.Controls.Add($logo)",
      "  $statusLabel = New-Object System.Windows.Forms.Label",
      "  $statusLabel.Bounds = New-Object System.Drawing.Rectangle(70, 18, 330, 24)",
      "  $statusLabel.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', 10)",
      "  $statusLabel.AutoEllipsis = $true",
      "  $hint = New-Object System.Windows.Forms.Label",
      "  $hint.Bounds = New-Object System.Drawing.Rectangle(70, 45, 330, 24)",
      "  $hint.Text = '更新完成后会自动重启应用，请稍候。'",
      "  $form.Controls.Add($hint)",
      "  $statusLabel.Text = '正在等待旧版本 Vocatrya 退出…'",
      "  $progress = New-Object System.Windows.Forms.ProgressBar",
      "  $progress.Bounds = New-Object System.Drawing.Rectangle(20, 83, 380, 18)",
      "  $progress.Style = 'Marquee'",
      "  $progress.MarqueeAnimationSpeed = 30",
      "  $form.Controls.Add($statusLabel)",
      "  $form.Controls.Add($progress)",
      "  $form.Show()",
      "  # WScript hides the console via SW_HIDE, which can also consume the first ShowWindow.",
      "  # WinForms Visible alone can still be true when Windows hid the native window.",
      "  $hostProcess = [Diagnostics.Process]::GetCurrentProcess()",
      "  if ($hostProcess.MainWindowHandle -eq [IntPtr]::Zero) {",
      "    $form.Hide()",
      "    $form.Show()",
      "  }",
      "  $form.Activate()",
      "  $form.Refresh()",
      "  [System.Windows.Forms.Application]::DoEvents()",
      "  $hostProcess.Refresh()",
      "  if ($hostProcess.MainWindowHandle -ne $form.Handle) { throw 'Update window is hidden' }",
      "} catch {",
      "  Write-UpdateLog ('update window failed: ' + $_.Exception.Message)",
      "  [IO.File]::WriteAllText($signal + '.failed', '')",
      "  exit 1",
      "}",
      "",
      "function Set-UpdateUiStatus([string]$text) {",
      "  $statusLabel.Text = $text",
      "  $form.Refresh()",
      "}",
      "",
      "function Pump-UpdateUi([int]$ms) {",
      "  $until = (Get-Date).AddMilliseconds($ms)",
      "  while ((Get-Date) -lt $until) {",
      "    [System.Windows.Forms.Application]::DoEvents()",
      "    Start-Sleep -Milliseconds 100",
      "  }",
      "}",
      "",
      "function Close-UpdateUi {",
      "  $form.Dispose()",
      "}",
      "",
      "# Only the originating Electron instance can acknowledge this attempt.",
      "[IO.File]::WriteAllText($signal + '.ready', '')",
      "$ackDeadline = (Get-Date).AddSeconds(30)",
      "while (-not [IO.File]::Exists($signal + '.go')) {",
      "  if ((Get-Date) -ge $ackDeadline) {",
      "    Write-UpdateLog 'update window acknowledgement timed out'",
      "    [IO.File]::Delete($signal + '.ready')",
      "    Close-UpdateUi",
      "    exit 1",
      "  }",
      "  Pump-UpdateUi 100",
      "}",
      "[IO.File]::Delete($signal + '.go')",
      "# Wait for the main Electron process to exit while keeping the progress window responsive.",
      "$mainDeadline = (Get-Date).AddSeconds(90)",
      "while ((Get-Date) -lt $mainDeadline) {",
      `  try { Wait-Process -Id ${pid} -Timeout 1 -ErrorAction SilentlyContinue } catch {}`,
      `  $alive = Get-Process -Id ${pid} -ErrorAction SilentlyContinue`,
      "  if (-not $alive) { break }",
      "  Pump-UpdateUi 100",
      "}",
      "",
      "# Wait for any remaining Vocatrya child processes (GPU/renderer/backend) under the install dir.",
      "if ($installDir) {",
      "  $prefix = ($installDir.TrimEnd('\\') + '\\').ToLowerInvariant()",
      "  $childDeadline = (Get-Date).AddSeconds(20)",
      "  while ((Get-Date) -lt $childDeadline) {",
      "    $stillRunning = @()",
      "    try {",
      "      $stillRunning = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {",
      "        $_.ExecutablePath -and $_.ExecutablePath.ToLowerInvariant().StartsWith($prefix)",
      "      })",
      "    } catch {}",
      "    if ($stillRunning.Count -eq 0) { break }",
      "    Pump-UpdateUi 250",
      "  }",
      "}",
      "",
      "# Cross-volume mitigation: older NSIS uninstallers use MoveFile into %TEMP%\\...\\old-install,",
      "# which fails across drives (e.g. G:\\Vocatrya vs C:\\Users\\...\\Temp) with exit code 2.",
      "# Point TEMP/TMP at a temporary directory on the install volume during the upgrade.",
      "$origTemp = $env:TEMP",
      "$origTmp = $env:TMP",
      "$sameDriveTemp = $null",
      "try {",
      "  $installRoot = [System.IO.Path]::GetPathRoot($installDir)",
      "  $tempRoot = if ($env:TEMP) { [System.IO.Path]::GetPathRoot($env:TEMP) } else { $null }",
      "  if ($installRoot -and $tempRoot -and ($installRoot -ine $tempRoot)) {",
      "    $parentDir = Split-Path -Path $installDir -Parent",
      "    $candidates = @()",
      "    if ($parentDir) { $candidates += (Join-Path $parentDir ('.vocatrya-update-tmp-' + $PID)) }",
      "    $candidates += (Join-Path $installRoot ('.vocatrya-update-tmp-' + $PID))",
      "    foreach ($candidate in $candidates) {",
      "      try {",
      "        New-Item -ItemType Directory -Path $candidate -Force -ErrorAction Stop | Out-Null",
      "        $sameDriveTemp = $candidate",
      "        $env:TEMP = $sameDriveTemp",
      "        $env:TMP = $sameDriveTemp",
      "        Write-UpdateLog ('using same-volume temp dir: ' + $sameDriveTemp)",
      "        break",
      "      } catch {}",
      "    }",
      "  }",
      "} catch {}",
      "",
      "Set-UpdateUiStatus ('正在安装 ' + $versionLabel + '，请稍候…')",
      "$code = 1",
      "try {",
      "  $proc = Start-Process -FilePath $installerPath -ArgumentList '/S' -PassThru -ErrorAction Stop",
      "  $null = $proc.Handle",
      "  while (-not $proc.HasExited) {",
      "    Pump-UpdateUi 150",
      "  }",
      "  $proc.WaitForExit()",
      "  if ($null -ne $proc.ExitCode) { $code = [int]$proc.ExitCode } else { $code = 1 }",
      "} catch {",
      "  Write-UpdateLog ('installer launch failed: ' + $_.Exception.Message)",
      "  $code = 1",
      "} finally {",
      "  $env:TEMP = $origTemp",
      "  $env:TMP = $origTmp",
      "  if ($sameDriveTemp -and (Test-Path -LiteralPath $sameDriveTemp)) {",
      "    try { Remove-Item -LiteralPath $sameDriveTemp -Recurse -Force -ErrorAction SilentlyContinue } catch {}",
      "  }",
      "}",
      "",
      "Write-UpdateLog ('installer finished with exitCode=' + $code)",
      "Set-Content -LiteralPath $resultPath -Value $code -Encoding ascii",
      "if ($code -eq 0) {",
      "  Set-UpdateUiStatus ('安装完成，正在启动 ' + $versionLabel + '…')",
      "  $hint.Text = '应用窗口出现后，此窗口将自动关闭。'",
      "  try {",
      "    $appProcess = Start-Process -FilePath $execPath -PassThru -ErrorAction Stop",
      "    $deadline = (Get-Date).AddSeconds(90)",
      "    while ($true) {",
      "      $appProcess.Refresh()",
      "      if ($appProcess.HasExited) { throw 'App exited before showing a window' }",
      "      if ($appProcess.MainWindowHandle -ne [IntPtr]::Zero) { break }",
      "      if ((Get-Date) -ge $deadline) { throw 'App window timed out' }",
      "      Pump-UpdateUi 150",
      "    }",
      "    Write-UpdateLog 'relaunched application window visible'",
      "  } catch {",
      "    Write-UpdateLog ('relaunch not confirmed: ' + $_.Exception.Message)",
      "    $form.WindowState = 'Normal'",
      "    [void][System.Windows.Forms.MessageBox]::Show($form, '安装已完成，但未检测到应用窗口。请检查任务栏或系统托盘，必要时手动打开 Vocatrya。', 'Vocatrya 更新', 'OK', 'Warning')",
      "  } finally { Close-UpdateUi }",
      "} else {",
      "  $msg = $versionLabel + ' 安装未完成（退出码 ' + $code + '）。' + [Environment]::NewLine + '将尝试重新打开当前版本，你也可以前往下载页手动安装。'",
      "  $form.WindowState = 'Normal'",
      "  [void][System.Windows.Forms.MessageBox]::Show($form, $msg, 'Vocatrya 更新失败', 'OK', 'Warning')",
      "  Close-UpdateUi",
      "  if (Test-Path -LiteralPath $execPath) { Start-Process -FilePath $execPath }",
      "}",
      "",
    ];
    // BOM matters: Windows PowerShell reads UTF-8 only when the file says
    // so, and install paths can carry non-ASCII user names.
    return "\uFEFF" + lines.join("\r\n");
  }

  async function waitForUpdateWindow(child, signal) {
    let launchError;
    child.once("error", (error) => { launchError = error; });
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      if (launchError) throw launchError;
      if (fsImpl.existsSync(signal + ".failed")) {
        await fsImpl.promises.rm(signal + ".failed", { force: true });
        throw new Error("Update window initialization failed");
      }
      if (fsImpl.existsSync(signal + ".ready")) {
        await fsImpl.promises.rename(signal + ".ready", signal + ".go");
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error("Update window did not respond");
  }

  async function install() {
    if (!isSupported()) {
      throw updateError("UPDATE_NOT_SUPPORTED", "In-app update requires a packaged desktop install");
    }
    if (!operation || operation.phase !== "ready" || typeof operation.filePath !== "string") {
      throw updateError("UPDATE_NOT_READY", "No verified installer is staged");
    }
    const staged = operation;
    setOperation({ ...staged, phase: "installing" });
    try {
      await launchUpdate(staged);
    } catch (error) {
      if (operation.phase === "installing") setOperation(staged);
      logUpdate("error", `install handoff failed: ${error.message}`);
      throw error;
    }
    lastInstallState = null;
    if (typeof requestQuit === "function") requestQuit();
    return { ok: true };
  }

  async function launchUpdate({ filePath, expectedHex, version, tag }) {
    // Re-hash right before launch: the staged file is the only thing the
    // installer may ever run, and tampering after the first verify must
    // still fail closed.
    const recheck = await sha256File(filePath).catch(() => null);
    if (!recheck || recheck !== expectedHex) {
      await removeDirQuietly(path.dirname(filePath));
      setOperation({ phase: "error", error: { code: "CHECKSUM_MISMATCH" } });
      logUpdate("error", "pre-launch installer checksum verification failed");
      throw updateError("CHECKSUM_MISMATCH", "Staged installer failed its pre-launch check");
    }
    const resultPath = path.join(cacheDir, INSTALL_RESULT_FILE_NAME);
    if (mac) {
      return macHandoff({ filePath, expectedHex, version, arch, execPath, pid, resultPath });
    }
    const scriptPath = path.join(cacheDir, "apply-update.ps1");
    const launcherPath = path.join(cacheDir, "apply-update-launcher.vbs");
    await fsImpl.promises.mkdir(cacheDir, { recursive: true });
    await fsImpl.promises.writeFile(
      scriptPath,
      buildInstallScript({
        installerPath: filePath,
        resultPath,
        targetVersion: version || tag || "",
        logPath: logFilePath || path.join(cacheDir, "install-update.log"),
      }),
      "utf8",
    );
    await fsImpl.promises.writeFile(launcherPath, buildInstallLauncherScript(), "utf8");
    const attempt = crypto.randomUUID();
    const child = spawnImpl(
      "wscript.exe",
      [launcherPath, scriptPath, attempt],
      { detached: true, stdio: "ignore", windowsHide: true },
    );
    if (child && typeof child.unref === "function") child.unref();
    await waitForUpdateWindow(child, path.join(cacheDir, attempt));
    logUpdate("info", `install window ready for version=${version || tag || "unknown"}`);
  }

  function readInstallResult() {
    if (lastInstallState !== undefined) return lastInstallState ? { ...lastInstallState } : null;
    const resultPath = path.join(cacheDir, INSTALL_RESULT_FILE_NAME);
    let raw;
    try {
      raw = fsImpl.readFileSync(resultPath, "utf8");
      fsImpl.rmSync(resultPath, { force: true });
    } catch {
      lastInstallState = null;
      return null;
    }
    const code = Number.parseInt(String(raw).trim(), 10);
    lastInstallState = Number.isFinite(code) ? { exitCode: code } : null;
    if (lastInstallState) {
      logUpdate(lastInstallState.exitCode === 0 ? "info" : "warn", `loaded previous install result exitCode=${lastInstallState.exitCode}`);
    }
    return lastInstallState ? { ...lastInstallState } : null;
  }

  function initialCheckState(channel) {
    return {
      status: "idle",
      channel,
      checkedAt: null,
      latestTag: null,
      latestVersion: null,
      updateAvailable: false,
      releaseUrl: null,
      releaseNotesBody: null,
      error: null,
    };
  }

  function copyCheckState() {
    return { ...check, error: check.error ? { ...check.error } : null };
  }

  function setCheck(next) {
    check = { ...next, error: next.error ? { ...next.error } : null };
    emit();
  }

  function currentChannel() {
    return channelStore ? channelStore.read() : "stable";
  }

  function canReuseAutomaticCheck(channel) {
    if (check.status !== "checked" || check.channel !== channel || !check.checkedAt) return false;
    const checkedAtMs = Date.parse(check.checkedAt);
    return Number.isFinite(checkedAtMs) && Date.now() - checkedAtMs < CHECK_CACHE_TTL_MS;
  }

  function checkIsStale(channel, generation) {
    return generation !== checkGeneration || currentChannel() !== channel;
  }

  async function performCheck(channel, generation) {
    const previous = check.channel === channel ? copyCheckState() : initialCheckState(channel);
    setCheck({ ...previous, status: "checking", channel, error: null });
    try {
      const release = await resolveLatestRelease(channel, null);
      if (checkIsStale(channel, generation)) {
        return { ok: false, code: "CHECK_CHANNEL_CHANGED", state: getState() };
      }
      const updateAvailable = isNewerVersion(release.tag, currentVersion);
      logUpdate("info", `check succeeded (channel=${channel}, current=${currentVersion}, latest=${release.tag}, updateAvailable=${updateAvailable})`);
      setCheck({
        status: "checked",
        channel,
        checkedAt: new Date().toISOString(),
        latestTag: release.tag,
        latestVersion: release.version,
        updateAvailable,
        releaseUrl: release.releaseUrl,
        releaseNotesBody: release.releaseNotesBody,
        error: null,
      });
      return { ok: true, state: getState() };
    } catch (error) {
      if (checkIsStale(channel, generation)) {
        return { ok: false, code: "CHECK_CHANNEL_CHANGED", state: getState() };
      }
      const code = error instanceof UpdateError ? error.code : "CHECK_FAILED";
      logUpdate("warn", `check failed (channel=${channel}, code=${code}, detail=${error?.message || "unknown"})`);
      setCheck({
        status: "error",
        channel,
        checkedAt: null,
        latestTag: null,
        latestVersion: null,
        updateAvailable: false,
        releaseUrl: null,
        releaseNotesBody: null,
        error: { code },
      });
      return { ok: false, code, state: getState() };
    }
  }

  function checkForUpdate(rawOptions) {
    const options = readCheckForUpdateOptions(rawOptions);
    const channel = currentChannel();
    if (activeCheck && activeCheck.channel === channel) return activeCheck.promise;
    if (options.automatic && !options.force && canReuseAutomaticCheck(channel)) {
      return Promise.resolve({ ok: true, cached: true, state: getState() });
    }
    const generation = ++checkGeneration;
    const promise = (async () => {
      try {
        return await performCheck(channel, generation);
      } finally {
        if (activeCheck && activeCheck.generation === generation) activeCheck = null;
      }
    })();
    activeCheck = { channel, generation, promise };
    return promise;
  }

  function getState() {
    const snapshot = operation ? { ...operation } : null;
    if (snapshot) delete snapshot.filePath;
    if (snapshot) delete snapshot.expectedHex;
    return {
      supported: isSupported(),
      reason: supportReason(),
      channel: currentChannel(),
      currentVersion,
      operation: snapshot,
      lastInstall: readInstallResult(),
      check: copyCheckState(),
    };
  }

  function setChannel(channel) {
    if (!channelStore) throw updateError("INVALID_CHANNEL", "No update channel store is configured");
    const written = channelStore.write(channel);
    checkGeneration += 1;
    activeCheck = null;
    check = initialCheckState(written);
    emit();
    return written;
  }

  return {
    getState,
    setChannel,
    checkForUpdate,
    startDownload,
    cancelDownload,
    install,
    // Exported for direct unit coverage of the resolution/parse seam.
    resolveTargetRelease,
    parseSha256Sums,
    assertAllowedUrl,
    compareVersions,
    isNewerVersion,
  };
}

function readChannelArgument(payload) {
  const channel =
    payload && typeof payload === "object" && !Array.isArray(payload) ? payload.channel : payload;
  if (!CHANNELS.includes(channel)) {
    throw updateError("INVALID_CHANNEL", "Update channel must be stable or rc");
  }
  return channel;
}

// Renderer-facing IPC: same trust contract as the lifecycle surface — only
// the main window's own main frame on the backend origin may reach it.
function registerAppUpdateIpc(ipcMain, { service, getWindow, getOrigin }) {
  function assertTrustedSender(event) {
    const win = typeof getWindow === "function" ? getWindow() : null;
    const origin = typeof getOrigin === "function" ? getOrigin() : getOrigin;
    if (!win || typeof origin !== "string" || !origin) {
      throw new Error("Untrusted app-update sender");
    }
    if (
      event.sender !== win.webContents ||
      event.senderFrame !== win.webContents.mainFrame ||
      new URL(event.senderFrame.url).origin !== origin
    ) {
      throw new Error("Untrusted app-update sender");
    }
  }
  const handlers = {
    [UPDATE_CHANNELS.getState]: () => service.getState(),
    [UPDATE_CHANNELS.setChannel]: (_event, payload) => {
      service.setChannel(readChannelArgument(payload));
      return service.getState();
    },
    [UPDATE_CHANNELS.checkForUpdate]: (_event, payload) =>
      service.checkForUpdate(readCheckForUpdateOptions(payload)),
    [UPDATE_CHANNELS.startDownload]: () => service.startDownload().then(
      (result) => result,
      (error) => ({ ok: false, code: error instanceof UpdateError ? error.code : "DOWNLOAD_FAILED" }),
    ),
    [UPDATE_CHANNELS.cancelDownload]: () => service.cancelDownload(),
    [UPDATE_CHANNELS.install]: () =>
      service.install().then(
        (result) => result,
        (error) => ({ ok: false, code: error instanceof UpdateError ? error.code : "INSTALL_FAILED" }),
      ),
  };
  for (const [channel, handler] of Object.entries(handlers)) {
    ipcMain.handle(channel, (event, payload) => {
      assertTrustedSender(event);
      return handler(event, payload);
    });
  }
  return () => {
    for (const channel of Object.keys(handlers)) {
      ipcMain.removeHandler(channel);
    }
  };
}

module.exports = {
  CHANNEL_FILE_NAME,
  CHANNELS,
  DEFAULT_ALLOWED_HOSTS,
  GITHUB_REPO,
  INSTALLER_NAME_PATTERN,
  SUMS_FILE_NAME,
  UPDATE_CHANNELS,
  UPDATE_MIRROR_ENV,
  UpdateError,
  compareVersions,
  createAppUpdateService,
  createUpdateChannelStore,
  expectedInstallerName,
  isNewerVersion,
  parseSha256Sums,
  registerAppUpdateIpc,
};
