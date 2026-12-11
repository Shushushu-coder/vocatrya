const { resolvePatrolHost } = require("./patrol-dns.cjs");
const { openPatrolProxy } = require("./patrol-proxy.cjs");
const { randomUUID } = require("node:crypto");
const { lookup: dnsLookup } = require("node:dns/promises");
const { isIP } = require("node:net");

const HARD_TIMEOUT_MS = 15_000;
const STABILITY_TIMEOUT_MS = 2_500;
const STABILITY_QUIET_MS = 350;
const CLEANUP_TIMEOUT_MS = 1_000;
const MAX_CANDIDATES = 150;
const MAX_URL_CHARS = 2_048;
const MAX_BODY_BYTES = 4 * 1024;
const MAX_VISIBLE_TEXT_CHARS = 6_000;
const BLOCKED_RESOURCE_TYPES = new Set(["image", "media", "font", "websocket", "webSocket"]);
const MANUAL_HTTP_STATUSES = new Set([401, 403, 429]);

const CODES = Object.freeze({
  OK: "OK",
  INVALID_PAYLOAD: "INVALID_PAYLOAD",
  INVALID_URL: "INVALID_URL",
  BLOCKED_ADDRESS: "BLOCKED_ADDRESS",
  RESOLUTION_FAILED: "RESOLUTION_FAILED",
  MANUAL_CHECK_REQUIRED: "MANUAL_CHECK_REQUIRED",
  TIMEOUT: "TIMEOUT",
  LOAD_FAILED: "LOAD_FAILED",
  EXTRACTION_FAILED: "EXTRACTION_FAILED",
  RENDER_UNAVAILABLE: "RENDER_UNAVAILABLE",
  RENDER_FAILED: "RENDER_FAILED",
  DESKTOP_RENDER_UNAVAILABLE: "DESKTOP_RENDER_UNAVAILABLE",
});

const WEB_HOST_DEGRADED_RESULT = Object.freeze({
  ok: false,
  host: "web",
  code: CODES.DESKTOP_RENDER_UNAVAILABLE,
  reason: "DESKTOP_HOST_REQUIRED",
});

const CAPTCHA_PATTERN = /(recaptcha|hcaptcha|turnstile|cf-challenge|captcha|滑块验证|滑动验证|安全验证|人机验证|请完成验证|验证码)/i;
const LOGIN_WALL_PATTERN = /(请登录|登录后查看|扫码登录|登录以继续|sign in to continue|log in to continue|login required)/i;

function ipv4Octets(address) {
  const parts = address.split(".");
  if (parts.length !== 4) return null;
  const octets = parts.map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : NaN));
  return octets.every((n) => n >= 0 && n <= 255) ? octets : null;
}

function isBlockedIpv4(address) {
  const octets = ipv4Octets(address);
  if (!octets) return true;
  const [a, b, c] = octets;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && c === 0) ||
    (a === 192 && b === 0 && c === 2) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    a >= 224
  );
}

function expandIpv6(address) {
  let text = address.toLowerCase();
  const zone = text.indexOf("%");
  if (zone !== -1) text = text.slice(0, zone);
  const tail = text.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (tail) {
    const octets = ipv4Octets(tail[2]);
    if (!octets) return null;
    text = `${tail[1]}${((octets[0] << 8) | octets[1]).toString(16)}:${((octets[2] << 8) | octets[3]).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const fill = halves.length === 2 ? 8 - head.length - rest.length : 0;
  if (fill < 0 || (halves.length === 1 && head.length !== 8)) return null;
  const groups = [...head, ...Array(fill).fill("0"), ...rest].map((group) =>
    /^[0-9a-f]{1,4}$/.test(group) ? parseInt(group, 16) : NaN,
  );
  return groups.length === 8 && groups.every((n) => !Number.isNaN(n)) ? groups : null;
}

function embeddedV4(hi, lo) {
  return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
}

function isBlockedIpv6(address) {
  const groups = expandIpv6(address);
  if (!groups) return true;
  if (groups.every((n) => n === 0)) return true;
  if (groups.slice(0, 7).every((n) => n === 0) && groups[7] === 1) return true;
  if (groups.slice(0, 5).every((n) => n === 0) && (groups[5] === 0xffff || groups[5] === 0)) {
    return isBlockedIpv4(embeddedV4(groups[6], groups[7]));
  }
  if (groups[0] === 0x64 && groups[1] === 0xff9b && groups.slice(2, 6).every((n) => n === 0)) {
    return isBlockedIpv4(embeddedV4(groups[6], groups[7]));
  }
  if (groups[0] === 0x2002) return isBlockedIpv4(embeddedV4(groups[1], groups[2]));
  if ((groups[0] & 0xfe00) === 0xfc00) return true;
  if ((groups[0] & 0xffc0) === 0xfe80) return true;
  if ((groups[0] & 0xffc0) === 0xfec0) return true;
  if ((groups[0] & 0xff00) === 0xff00) return true;
  if (groups[0] === 0x2001 && groups[1] === 0x0db8) return true;
  if (groups[0] === 0x2001 && groups[1] === 0) return true;
  return false;
}

function isBlockedAddress(address) {
  const family = isIP(address);
  if (family === 4) return isBlockedIpv4(address);
  if (family === 6) return isBlockedIpv6(address);
  return true;
}

function isBlockedHostname(hostname) {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".localdomain")
  );
}

async function defaultResolver(hostname) {
  const records = await dnsLookup(hostname, { all: true, verbatim: true });
  return records.map((record) => ({
    address: record.address,
    family: record.family === 6 ? 6 : 4,
  }));
}

class PatrolRenderError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

function parseHttpUrl(value) {
  if (typeof value !== "string" || value.trim().length === 0 || value.trim().length > MAX_URL_CHARS) {
    throw new PatrolRenderError(CODES.INVALID_URL);
  }
  let url;
  try {
    url = new URL(value.trim());
  } catch {
    throw new PatrolRenderError(CODES.INVALID_URL);
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password || !url.hostname) {
    throw new PatrolRenderError(CODES.INVALID_URL);
  }
  return url;
}

function hostnameOf(url) {
  return url.hostname.replace(/^\[|\]$/g, "").toLowerCase().replace(/\.$/, "");
}

function hasObviouslyBlockedHost(value) {
  try {
    const host = hostnameOf(new URL(value));
    if (isBlockedHostname(host)) return true;
    return isIP(host) !== 0 && isBlockedAddress(host);
  } catch {
    return true;
  }
}

async function resolvePublicAddress(host, resolveHost) {
  if (!host || isBlockedHostname(host)) throw new PatrolRenderError(CODES.BLOCKED_ADDRESS);
  const literalFamily = isIP(host);
  if (literalFamily !== 0) {
    if (isBlockedAddress(host)) throw new PatrolRenderError(CODES.BLOCKED_ADDRESS);
    return { address: host, family: literalFamily };
  }
  let records;
  try {
    records = await resolveHost(host);
  } catch {
    throw new PatrolRenderError(CODES.RESOLUTION_FAILED);
  }
  const normalized = Array.isArray(records)
    ? records.filter((record) => record && typeof record.address === "string" && (record.family === 4 || record.family === 6))
    : [];
  if (normalized.length === 0) throw new PatrolRenderError(CODES.RESOLUTION_FAILED);
  if (!Array.isArray(records) || normalized.length !== records.length) {
    throw new PatrolRenderError(CODES.RESOLUTION_FAILED);
  }
  if (normalized.some((record) => isBlockedAddress(record.address))) {
    throw new PatrolRenderError(CODES.BLOCKED_ADDRESS);
  }
  return normalized[0];
}

function createUrlValidator(resolveHost, approved) {
  const validations = new Map();
  const resolveCached = (host) => {
    if (!validations.has(host)) {
      validations.set(host, resolvePublicAddress(host, resolveHost));
    }
    return validations.get(host);
  };
  return async (rawUrl) => {
    const url = rawUrl instanceof URL ? rawUrl : parseHttpUrl(String(rawUrl));
    const host = hostnameOf(url);
    const address = await resolveCached(host);
    approved.set(url.origin, address);
    return { url, address };
  };
}

function sanitizeText(value, maxChars) {
  if (typeof value !== "string") return "";
  let text = "";
  for (const char of value) {
    const code = char.codePointAt(0);
    const stripped =
      code <= 0x1f ||
      (code >= 0x7f && code <= 0x9f) ||
      (code >= 0x200b && code <= 0x200f) ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069) ||
      code === 0xfeff;
    text += stripped ? " " : char;
  }
  return text.replace(/\s+/g, " ").trim().slice(0, maxChars);
}

function normalizeHttpUrl(value) {
  try {
    const url = parseHttpUrl(value);
    return hasObviouslyBlockedHost(url.href) ? null : url.href;
  } catch {
    return null;
  }
}

const STABILITY_SCRIPT = `new Promise((resolve) => {
  const started = performance.now();
  let lastMutation = started;
  let settled = false;
  let observer = null;
  const finish = (stable) => {
    if (settled) return;
    settled = true;
    if (observer) observer.disconnect();
    resolve({ stable, elapsedMs: Math.round(performance.now() - started) });
  };
  try {
    observer = new MutationObserver(() => { lastMutation = performance.now(); });
    observer.observe(document.documentElement || document, { subtree: true, childList: true, attributes: true, characterData: true });
  } catch {
    finish(true);
    return;
  }
  const check = () => {
    const now = performance.now();
    if (now - lastMutation >= ${STABILITY_QUIET_MS} || now - started >= ${STABILITY_TIMEOUT_MS}) finish(now - lastMutation >= ${STABILITY_QUIET_MS});
    else setTimeout(check, 100);
  };
  setTimeout(check, ${STABILITY_QUIET_MS});
})`;

// A list can already be usable while unrelated subresources delay did-finish-load.
const LIST_READY_SCRIPT = `new Promise((resolve) => {
  const listUrl = new URL(location.href);
  const listPath = listUrl.pathname.replace(/\\/+$/, "");
  if (!/\\/(jobs?|positions?|openings?|vacancies)$/i.test(listPath)) return resolve(null);
  const started = performance.now();
  let previous = "";
  let changedAt = started;
  function check() {
    const now = performance.now();
    if (location.href !== listUrl.href || now - started >= ${HARD_TIMEOUT_MS}) return resolve(null);
    const urls = new Set();
    for (const anchor of document.querySelectorAll("a[href]")) {
      let url;
      try { url = new URL(anchor.href); } catch { continue; }
      if (url.origin === listUrl.origin && url.pathname.startsWith(listPath + "/")
        && anchor.getClientRects().length && anchor.checkVisibility({ visibilityProperty: true }) && anchor.innerText.trim()) {
        urls.add(url.pathname.replace(/\\/+$/, ""));
      }
    }
    urls.delete(listPath);
    const current = [...urls].sort().join("\\n");
    if (current !== previous) {
      previous = current;
      changedAt = now;
    }
    if (urls.size >= 2 && now - changedAt >= ${STABILITY_QUIET_MS}) return resolve(listUrl.href);
    setTimeout(check, 100);
  }
  check();
})`;

const EXTRACTION_SCRIPT = `(() => {
  const maxLinks = ${MAX_CANDIDATES};
  const clean = (value, max) => String(value || "")
    .replace(/[\\u0000-\\u001f\\u007f-\\u009f\\u200b-\\u200f\\u202a-\\u202e\\u2066-\\u2069\\ufeff]/g, " ")
    .replace(/\\s+/g, " ")
    .trim()
    .slice(0, max);
  const visible = (element) => {
    if (!element) return false;
    const style = window.getComputedStyle(element);
    if (!style || style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") return false;
    return element.getClientRects().length > 0;
  };
  const bodyText = clean(document.body && document.body.innerText || "", ${MAX_VISIBLE_TEXT_CHARS});
  const rawTextLength = String(document.body && document.body.innerText || "").length;
  const captchaPattern = /(recaptcha|hcaptcha|turnstile|cf-challenge|captcha|滑块验证|滑动验证|安全验证|人机验证|请完成验证|验证码)/i;
  const loginPattern = /(请登录|登录后查看|扫码登录|登录以继续|sign in to continue|log in to continue|login required)/i;
  const captchaMarkup = Array.from(document.querySelectorAll("[class],[id],iframe[src],script[src]")).slice(0, 1000).some((element) =>
    captchaPattern.test(String(element.className || "") + " " + String(element.id || "") + " " + String(element.getAttribute("src") || ""))
  );
  const captchaDetected = captchaPattern.test(bodyText) || captchaMarkup;
  const loginDetected = loginPattern.test(bodyText);
  const jobPath = /(^|\\/)(jobs?|positions?|careers?|recruit(?:ment)?|campus|openings?|vacancies|detail)(\\/|$)/i;
  const jobQuery = /[?&](job|position|post|recruit|opening|vacancy)(id)?=/i;
  const records = [];
  const counts = new Map();
  for (const anchor of Array.from(document.querySelectorAll("a[href]"))) {
    if (!visible(anchor)) continue;
    let parsed;
    try {
      parsed = new URL(anchor.getAttribute("href"), document.baseURI);
    } catch {
      continue;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
    const title = clean(anchor.innerText || anchor.textContent || "", 180);
    if (!title) continue;
    const container = anchor.closest("li,article,tr,[role='listitem']") || anchor.parentElement;
    let signature = "";
    if (container) {
      const className = clean(String(container.className || ""), 100);
      if (container.matches("li,article,tr,[role='listitem']") || className) {
        signature = container.tagName + ":" + className;
      }
    }
    const record = { anchor, parsed, title, container, signature };
    records.push(record);
    if (signature) counts.set(signature, (counts.get(signature) || 0) + 1);
  }
  const seen = new Set();
  const candidates = [];
  for (const record of records) {
    if (candidates.length >= maxLinks) break;
    const repeated = record.signature && (counts.get(record.signature) || 0) >= 3;
    const jobLike = jobPath.test(record.parsed.pathname) || jobQuery.test(record.parsed.search);
    if (!repeated && !jobLike) continue;
    const normalized = new URL(record.parsed.href);
    normalized.hash = "";
    const url = normalized.href;
    if (!url || seen.has(url)) continue;
    const contextText = clean(record.container && record.container.innerText || "", 260);
    const locationMatch = contextText.match(/(北京|上海|广州|深圳|杭州|成都|南京|武汉|西安|苏州|天津|重庆|长沙|郑州|合肥|青岛|厦门|远程|Remote)/i);
    const item = { title: record.title, url };
    if (contextText) item.contextText = contextText;
    if (locationMatch) item.locationText = locationMatch[1];
    candidates.push(item);
    seen.add(url);
  }
  return {
    finalUrl: String(window.location.href || ""),
    title: clean(document.title || "", 200),
    visibleTextExcerpt: bodyText,
    visibleTextLength: rawTextLength,
    captchaDetected,
    loginDetected,
    candidates,
  };
})()`;

function manualUrlReason(value) {
  const normalized = normalizeHttpUrl(value);
  if (!normalized) return null;
  const pathname = new URL(normalized).pathname.toLowerCase();
  if (/(^|\/)(captcha|verify|verification)(\/|$)/.test(pathname)) return "CAPTCHA_DETECTED";
  if (/(^|\/)(login|signin|sign-in|passport)(\/|$)/.test(pathname)) return "LOGIN_REQUIRED";
  return null;
}

function normalizeExtraction(raw, fallbackUrl) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new PatrolRenderError(CODES.EXTRACTION_FAILED);
  }
  const finalUrl = normalizeHttpUrl(typeof raw.finalUrl === "string" ? raw.finalUrl : fallbackUrl);
  if (!finalUrl) throw new PatrolRenderError(CODES.EXTRACTION_FAILED);
  const visibleTextExcerpt = sanitizeText(raw.visibleTextExcerpt, MAX_VISIBLE_TEXT_CHARS);
  const candidates = [];
  const seen = new Set();
  if (Array.isArray(raw.candidates)) {
    for (const candidate of raw.candidates) {
      if (candidates.length >= MAX_CANDIDATES) break;
      if (!candidate || typeof candidate !== "object") continue;
      const url = normalizeHttpUrl(candidate.url);
      if (!url || seen.has(url)) continue;
      const title = sanitizeText(candidate.title, 180);
      if (!title) continue;
      const normalized = { title, url };
      const contextText = sanitizeText(candidate.contextText, 260);
      const locationText = sanitizeText(candidate.locationText, 80);
      if (contextText) normalized.contextText = contextText;
      if (locationText) normalized.locationText = locationText;
      candidates.push(normalized);
      seen.add(url);
    }
  }
  const visibleTextLength = Number.isFinite(raw.visibleTextLength) ? Math.max(0, Math.min(raw.visibleTextLength, 1_000_000)) : visibleTextExcerpt.length;
  return {
    finalUrl,
    title: sanitizeText(raw.title, 200),
    visibleTextExcerpt,
    visibleTextLength,
    truncatedText: visibleTextLength > MAX_VISIBLE_TEXT_CHARS,
    captchaDetected: raw.captchaDetected === true || CAPTCHA_PATTERN.test(visibleTextExcerpt),
    loginDetected: raw.loginDetected === true || LOGIN_WALL_PATTERN.test(visibleTextExcerpt),
    candidates,
  };
}

function manualCheckReason(state, extraction) {
  if (MANUAL_HTTP_STATUSES.has(state.mainFrameStatus)) return `HTTP_${state.mainFrameStatus}`;
  for (const url of [...state.redirectUrls, extraction.finalUrl]) {
    const reason = manualUrlReason(url);
    if (reason) return reason;
  }
  if (extraction.captchaDetected) return "CAPTCHA_DETECTED";
  if (extraction.loginDetected && extraction.candidates.length === 0) return "LOGIN_REQUIRED";
  return null;
}

function failure(code, state, extra) {
  const result = { ok: false, host: "electron", code, ...(extra || {}) };
  const finalUrl = state && typeof state.finalUrl === "string" ? normalizeHttpUrl(state.finalUrl) : null;
  if (finalUrl && !result.finalUrl) result.finalUrl = finalUrl;
  return result;
}

function assertNotCancelled(state) {
  if (state.cancelled) throw new PatrolRenderError(CODES.TIMEOUT);
}

function assertSafeConnection(state) {
  if (state.unsafeConnection) throw new PatrolRenderError(CODES.BLOCKED_ADDRESS);
}

function stopLoading(contents) {
  try {
    if (typeof contents.stop === "function") contents.stop();
  } catch {
    return;
  }
}

function observeConnectionIp(contents, details, state) {
  if (state.proxy && details.ip === "127.0.0.1") return;
  if (typeof details.ip === "string" && isIP(details.ip) !== 0 && isBlockedAddress(details.ip)) {
    state.unsafeConnection = true;
    stopLoading(contents);
  }
}

function installNavigationGuards(contents, state) {
  if (typeof contents.on !== "function") return;
  const guard = (details, legacyUrl) => {
    const url = typeof legacyUrl === "string" ? legacyUrl : details && details.url;
    let blocked = true;
    try {
      const parsed = parseHttpUrl(String(url));
      blocked = hasObviouslyBlockedHost(parsed.href);
    } catch {
      blocked = true;
    }
    if (!blocked) return;
    if (details && typeof details.preventDefault === "function") details.preventDefault();
    if (!details || details.isMainFrame !== false) {
      state.navigationBlocked = true;
      state.navigationBlockedCode = CODES.BLOCKED_ADDRESS;
    }
  };
  contents.on("will-navigate", guard);
  contents.on("will-frame-navigate", guard);
  contents.on("will-redirect", guard);
}

function installNetworkGuards(contents, session, validateUrl, state) {
  if (!session.webRequest || typeof session.webRequest.onBeforeRequest !== "function") {
    throw new PatrolRenderError(CODES.RENDER_UNAVAILABLE);
  }
  session.webRequest.onBeforeRequest((details, callback) => {
    const finish = (cancel) => {
      try {
        callback(cancel ? { cancel: true } : {});
      } catch {
        return;
      }
    };
    if (BLOCKED_RESOURCE_TYPES.has(details.resourceType)) {
      finish(true);
      return;
    }
    void validateUrl(details.url)
      .then(() => finish(false))
      .catch((error) => {
        if (details.resourceType === "mainFrame") {
          state.navigationBlocked = true;
          state.navigationBlockedCode = error instanceof PatrolRenderError ? error.code : CODES.BLOCKED_ADDRESS;
        }
        finish(true);
      });
  });
  if (typeof session.webRequest.onBeforeRedirect === "function") {
    session.webRequest.onBeforeRedirect((details) => {
      observeConnectionIp(contents, details, state);
      if (details.resourceType === "mainFrame" && typeof details.redirectURL === "string") {
        state.redirectUrls.push(details.redirectURL);
        const manualReason = manualUrlReason(details.redirectURL);
        if (manualReason) {
          state.manualRedirectReason = manualReason;
          state.manualRedirectUrl = details.redirectURL;
          stopLoading(contents);
        }
      }
    });
  }
  if (typeof session.webRequest.onResponseStarted === "function") {
    session.webRequest.onResponseStarted((details) => {
      observeConnectionIp(contents, details, state);
      if (details.resourceType === "mainFrame" && Number.isFinite(details.statusCode)) {
        state.mainFrameStatus = details.statusCode;
      }
    });
  }
  if (typeof session.webRequest.onCompleted === "function") {
    session.webRequest.onCompleted((details) => {
      observeConnectionIp(contents, details, state);
      if (details.resourceType === "mainFrame" && Number.isFinite(details.statusCode)) {
        state.mainFrameStatus = details.statusCode;
      }
    });
  }
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
}

async function prepareSession(session, contents, proxy) {
  if (!session || typeof session.setProxy !== "function") {
    throw new PatrolRenderError(CODES.RENDER_UNAVAILABLE);
  }
  try {
    await session.setProxy({ mode: "fixed_servers", proxyRules: "http://127.0.0.1:" + proxy.port, proxyBypassRules: "<-loopback>" });
    if (contents && typeof contents.setWebRTCIPHandlingPolicy === "function") {
      contents.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
    } else if (typeof session.setWebRTCIPHandlingPolicy === "function") {
      session.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
    }
  } catch {
    throw new PatrolRenderError(CODES.RENDER_UNAVAILABLE);
  }
  if (typeof session.setPermissionRequestHandler === "function") {
    session.setPermissionRequestHandler((_contents, _permission, callback) => {
      if (typeof callback === "function") callback(false);
    });
  }
  if (typeof session.setPermissionCheckHandler === "function") {
    session.setPermissionCheckHandler(() => false);
  }
}

async function clearEphemeralSession(session) {
  if (!session) return;
  const operations = [];
  for (const method of ["clearCache", "clearStorageData"]) {
    if (typeof session[method] !== "function") continue;
    try {
      const result = session[method]();
      if (result && typeof result.then === "function") operations.push(result.catch(() => {}));
    } catch {
      continue;
    }
  }
  if (operations.length === 0) return;
  let timer;
  await Promise.race([
    Promise.allSettled(operations),
    new Promise((resolve) => {
      timer = setTimeout(resolve, CLEANUP_TIMEOUT_MS);
      if (typeof timer.unref === "function") timer.unref();
    }),
  ]);
  clearTimeout(timer);
}

async function performRender(rawUrl, state, deps) {
  const inputUrl = parseHttpUrl(rawUrl);
  const approved = new Map();
  const validateUrl = createUrlValidator(host => resolvePatrolHost(host, deps.resolveHost, isBlockedAddress, state.abort.signal), approved);
  await validateUrl(inputUrl);
  assertNotCancelled(state);
  const partition = `patrol-ephemeral-${deps.randomId()}`;
  const hidden = new deps.BrowserWindow({
    show: false,
    webPreferences: {
      partition,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
  state.hidden = hidden;
  deps.activeWindows.add(hidden);
  const contents = hidden.webContents;
  if (!contents || !contents.session) throw new PatrolRenderError(CODES.RENDER_UNAVAILABLE);
  const session = contents.session;
  state.session = session;
  const proxy = await openPatrolProxy(approved);
  if (state.cancelled) proxy.close();
  assertNotCancelled(state);
  state.proxy = proxy;
  await prepareSession(session, contents, proxy);
  assertNotCancelled(state);
  installNavigationGuards(contents, state);
  installNetworkGuards(contents, session, validateUrl, state);
  const updateFinalUrl = (_event, url) => {
    if (typeof url === "string") state.finalUrl = url;
  };
  if (typeof contents.on === "function") {
    contents.on("did-navigate", updateFinalUrl);
    contents.on("did-navigate-in-page", updateFinalUrl);
  }
  assertNotCancelled(state);
  let onDomReady;
  const readyList = new Promise((resolve) => {
    onDomReady = async () => {
      try {
        const url = await contents.mainFrame?.executeJavaScript(LIST_READY_SCRIPT);
        resolve(url && url === contents.getURL() ? url : null);
      } catch {
        resolve(null);
      }
    };
    contents.once("dom-ready", onDomReady);
  });
  let earlyUrl;
  try {
    const loaded = hidden.loadURL(inputUrl.href);
    earlyUrl = await Promise.race([
      loaded.then(() => null),
      readyList.then(url => url || loaded.then(() => null)),
    ]);
  } finally {
    contents.removeListener("dom-ready", onDomReady);
  }
  assertNotCancelled(state);
  assertSafeConnection(state);
  state.finalUrl = typeof contents.getURL === "function" && contents.getURL() ? contents.getURL() : inputUrl.href;
  const early = earlyUrl === state.finalUrl;
  const stability = early ? { stable: true } : await contents.executeJavaScript(STABILITY_SCRIPT);
  assertNotCancelled(state);
  assertSafeConnection(state);
  let raw;
  try {
    raw = early
      ? await contents.mainFrame.executeJavaScript(EXTRACTION_SCRIPT)
      : await contents.executeJavaScript(EXTRACTION_SCRIPT);
  } catch {
    throw new PatrolRenderError(CODES.EXTRACTION_FAILED);
  }
  assertNotCancelled(state);
  assertSafeConnection(state);
  if (typeof contents.getURL === "function" && contents.getURL()) state.finalUrl = contents.getURL();
  const extraction = normalizeExtraction(raw, state.finalUrl || inputUrl.href);
  state.finalUrl = extraction.finalUrl;
  const manualReason = manualCheckReason(state, extraction);
  const durationMs = Date.now() - state.startedAt;
  if (manualReason) {
    return failure(CODES.MANUAL_CHECK_REQUIRED, state, {
      reason: manualReason,
      finalUrl: extraction.finalUrl,
      visibleTextExcerpt: extraction.visibleTextExcerpt,
      candidateCount: extraction.candidates.length,
    });
  }
  return {
    ok: true,
    host: "electron",
    code: CODES.OK,
    finalUrl: extraction.finalUrl,
    title: extraction.title,
    visibleTextExcerpt: extraction.visibleTextExcerpt,
    visibleTextLength: extraction.visibleTextLength,
    truncatedText: extraction.truncatedText,
    candidates: extraction.candidates,
    candidateCount: extraction.candidates.length,
    meta: {
      durationMs,
      stable: !stability || typeof stability !== "object" || stability.stable !== false,
    },
  };
}

function destroyHiddenWindow(hidden) {
  try {
    if (hidden && !hidden.isDestroyed()) hidden.destroy();
  } catch {
    return;
  }
}

async function renderExtractOnce(rawUrl, deps) {
  const state = {
    abort: new AbortController(),
    startedAt: Date.now(),
    cancelled: false,
    hidden: null,
    session: null,
    finalUrl: null,
    redirectUrls: [],
    mainFrameStatus: null,
    navigationBlocked: false,
    navigationBlockedCode: null,
    unsafeConnection: false,
    manualRedirectReason: null,
    manualRedirectUrl: null,
  };
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      state.cancelled = true;
      destroyHiddenWindow(state.hidden);
      reject(new PatrolRenderError(CODES.TIMEOUT));
    }, deps.timeoutMs);
    if (typeof timer.unref === "function") timer.unref();
  });
  const work = performRender(rawUrl, state, deps);
  try {
    return await Promise.race([work, timeout]);
  } catch (error) {
    let code = error instanceof PatrolRenderError ? error.code : CODES.LOAD_FAILED;
    if (state.cancelled) code = CODES.TIMEOUT;
    else if (state.unsafeConnection) code = CODES.BLOCKED_ADDRESS;
    else if (state.manualRedirectReason) {
      const extra = { reason: state.manualRedirectReason };
      const manualUrl = normalizeHttpUrl(state.manualRedirectUrl);
      if (manualUrl) extra.finalUrl = manualUrl;
      return failure(CODES.MANUAL_CHECK_REQUIRED, state, extra);
    } else if ((code === CODES.LOAD_FAILED || code === CODES.INVALID_URL) && state.navigationBlocked) {
      code = state.navigationBlockedCode || CODES.BLOCKED_ADDRESS;
    }
    return failure(code, state);
  } finally {
    clearTimeout(timer);
    state.cancelled = true;
    if (state.hidden) {
      deps.activeWindows.delete(state.hidden);
      destroyHiddenWindow(state.hidden);
    }
    state.abort.abort();
    state.proxy?.close();
    await clearEphemeralSession(state.session);
  }
}

function readBoundedBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let overflow = false;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        overflow = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (overflow) {
        reject(new Error("body-too-large"));
        return;
      }
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  });
  res.end(body);
}

function createPatrolRenderTransport({ extract }) {
  if (typeof extract !== "function") throw new Error("patrol render extract function is required");
  return async (req, res) => {
    let raw;
    try {
      raw = await readBoundedBody(req, MAX_BODY_BYTES);
    } catch {
      sendJson(res, 413, { ok: false, host: "electron", code: CODES.INVALID_PAYLOAD });
      return;
    }
    let payload;
    try {
      payload = JSON.parse(raw);
    } catch {
      payload = null;
    }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      sendJson(res, 400, { ok: false, host: "electron", code: CODES.INVALID_PAYLOAD });
      return;
    }
    try {
      parseHttpUrl(payload.url);
    } catch {
      sendJson(res, 400, { ok: false, host: "electron", code: CODES.INVALID_URL });
      return;
    }
    try {
      const result = await extract(payload.url.trim());
      sendJson(res, 200, result);
    } catch {
      sendJson(res, 500, { ok: false, host: "electron", code: CODES.RENDER_FAILED });
    }
  };
}

function createPatrolRenderService({
  BrowserWindow,
  resolveHost = defaultResolver,
  randomId = randomUUID,
  timeoutMs = HARD_TIMEOUT_MS,
} = {}) {
  if (typeof BrowserWindow !== "function") throw new Error("BrowserWindow is required");
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > HARD_TIMEOUT_MS) {
    throw new Error(`timeoutMs must be within 1..${HARD_TIMEOUT_MS}`);
  }
  const activeWindows = new Set();
  let queue = Promise.resolve();
  let disposed = false;
  const deps = {
    BrowserWindow,
    resolveHost,
    randomId,
    timeoutMs,
    activeWindows,
  };
  const extract = (url) => {
    if (disposed) return Promise.resolve(failure(CODES.RENDER_UNAVAILABLE));
    const operation = queue.then(() => (
      disposed ? failure(CODES.RENDER_UNAVAILABLE) : renderExtractOnce(url, deps)
    ));
    queue = operation.then(() => undefined, () => undefined);
    return operation;
  };
  const dispose = () => {
    disposed = true;
    for (const hidden of activeWindows) {
      destroyHiddenWindow(hidden);
    }
  };
  return {
    extract,
    transport: createPatrolRenderTransport({ extract }),
    dispose,
  };
}

module.exports = {
  CODES,
  WEB_HOST_DEGRADED_RESULT,
  HARD_TIMEOUT_MS,
  STABILITY_TIMEOUT_MS,
  MAX_CANDIDATES,
  createPatrolRenderService,
  createPatrolRenderTransport,
  isBlockedAddress,
  isBlockedHostname,
};
