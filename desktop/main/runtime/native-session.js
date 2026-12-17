// A separate foreground protocol: the existing TEXT_ONLY parsers and pool
// deliberately keep their ephemeral-per-turn semantics.
const path = require("node:path");
const fs = require("node:fs");
const { createHash } = require("node:crypto");
const { StringDecoder } = require("node:string_decoder");
const { runRuntimeCommand } = require("./runner");

// Runtime boundary gate: the native session relies on NATIVE_CONFIG + the
// frozen NATIVE_CATALOG + startup `config/read` self-check + runtime item/RPC
// fail-closed checks to keep shell, apply_patch, mcp, plugins, skills,
// browser/computer use, and every other unapproved tool off while enabling
// only native live web search.
//
// Version gating uses a minimum baseline (`NATIVE_MIN_VERSION`) rather than a
// rigid exact-version allowlist so Codex CLI auto-updates do not break user
// sessions. `NATIVE_VERIFIED_VERSIONS` remains the loopback-verified reference
// list, and its LAST entry (`NATIVE_VERSION`) is what the managed updater pins.
const NATIVE_MIN_VERSION = "0.165.0";
const NATIVE_VERIFIED_VERSIONS = Object.freeze([
  // 0.169.0: checked against the real binary via a loopback synthetic
  // Responses provider (no account credentials) when native sessions shipped.
  "0.169.0",
  // 0.170.0: 2026-11-19 verify-codex-native.mjs against the npm-installed
  // vendor codex.exe, all 7 NATIVE_MODELS: 38/38 checks, handshake 0.170.0,
  // web_search disabled, all features false, toolsSent [] for every model.
  "0.170.0",
]);
const NATIVE_VERSION = NATIVE_VERIFIED_VERSIONS[NATIVE_VERIFIED_VERSIONS.length - 1];
const STRICT_SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
function parseSemver(version) {
  if (typeof version !== "string") return null;
  const match = STRICT_SEMVER_RE.exec(version);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}
function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}
function isNativeVersionVerified(version) {
  return typeof version === "string" && NATIVE_VERIFIED_VERSIONS.includes(version);
}
function isNativeVersionSupported(version) {
  const cmp = compareSemver(version, NATIVE_MIN_VERSION);
  return cmp !== null && cmp >= 0;
}
// app-server's initialize reply carries userAgent "<clientInfo.name>/<codex version> (...)".
function reportedCodexVersion(userAgent) {
  const match = typeof userAgent === "string" ? /^vocatrya-native\/(\S+)/.exec(userAgent) : null;
  return match ? match[1] : null;
}
const NATIVE_MODELS = ["gpt-5.4", "gpt-5.3-codex", "gpt-6.1-sol", "gpt-6.1-terra", "gpt-6-astra", "gpt-6-sol", "gpt-6-luna", "gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.3-astra"];
const NATIVE_CONFIG = Object.freeze({
  web_search: "live",
  project_doc_max_bytes: 0,
  include_environment_context: false,
  "features.shell_tool": false,
  "features.view_image": false,
  "features.multi_agent": false,
  "features.multi_agent_v2": false,
  "features.apps": false,
  "features.code_mode": false,
  "features.code_mode_host": false,
  "features.browser_use": false,
  "features.computer_use": false,
  "features.image_generation": false,
  "features.skill_search": false,
  "features.goals": false,
  "features.hooks": false,
  "features.memories": false,
  "features.skill_mcp_dependency_install": false,
  "features.in_app_browser": false,
  "features.browser_use_external": false,
  "features.remote_plugin": false,
  "features.tool_suggest": false,
  "features.mentions_v2": false,
  "features.skip_host_skill_discovery": true,
  "tools.update_plan.enabled": false,
  "tools.experimental_request_user_input.enabled": false,
  mcp_servers: {},
  plugins: {},
});
// Freeze tool-affecting model metadata too: an account catalog refresh
// must not re-enable apply_patch or model-specific tools on the same CLI.
const NATIVE_CATALOG = { models: NATIVE_MODELS.map(slug => ({
  slug, display_name: slug, description: "Vocatrya native text", default_reasoning_level: null,
  supported_reasoning_levels: [], shell_type: "disabled", visibility: "hide", supported_in_api: true,
  priority: 0, availability_nux: null, upgrade: null,
  base_instructions: "You are a career conversation assistant. Native web search is available when needed; no other tools are available.",
  support_verbosity: false, default_verbosity: null, apply_patch_tool_type: null,
  truncation_policy: { mode: "tokens", limit: 10000 }, supports_parallel_tool_calls: false,
  experimental_supported_tools: [], supports_search_tool: true, input_modalities: ["text", "image"],
})) };
const NATIVE_CONFIG_HASH = createHash("sha256").update(JSON.stringify([NATIVE_CONFIG, NATIVE_CATALOG])).digest("hex");

// Native image input (frozen 2026-11-27 contract): only strict
// `data:image/(png|jpeg|webp);base64,` URLs ever reach turn/start. The
// decoded bytes must fit the per-image budget and their magic bytes must
// match the declared MIME — fileId, file://, remote http(s), a `detail`
// field ("low" is pipeline-rejected upstream anyway), audio/localAudio/
// skill/mention variants, and disguised non-image bytes all fail closed.
// Bytes ride inside the data URL itself: nothing is ever staged to disk,
// and no local path or username can leak through this channel.
const NATIVE_IMAGE_MAX_BYTES = 5 * 1024 * 1024;
const NATIVE_IMAGE_MAX_PER_TURN = 4;
// base64 of the per-image byte ceiling plus the fixed prefix, with slack.
const NATIVE_IMAGE_MAX_URL_CHARS = 8 * 1024 * 1024;
// A full-budget turn echoes its input back in one userMessage item line:
// 4 images x ~7MB base64 plus framing needs a bounded buffer well past the
// old 512KB text-only cap.
const NATIVE_MAX_LINE_BUFFER_BYTES = 32 * 1024 * 1024;
const NATIVE_IMAGE_DATA_URL_RE = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/;

function sniffNativeImageMediaType(bytes) {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
      bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
      bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return "image/webp";
  return null;
}

// Returns sanitized `{type:"image", url}` items for turn/start, or null —
// fail-closed NATIVE_IMAGE_INPUT_INVALID. `detail` is never carried, which
// keeps the pipeline's default (high) and blocks the rejected `low` tier.
function sanitizeNativeImageInputs(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > NATIVE_IMAGE_MAX_PER_TURN) return null;
  const items = [];
  for (const raw of value) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    if (raw.type !== "image") return null;
    const keys = Object.keys(raw);
    if (!keys.every((key) => key === "type" || key === "url")) return null;
    const url = raw.url;
    if (typeof url !== "string" || url.length > NATIVE_IMAGE_MAX_URL_CHARS) return null;
    const match = NATIVE_IMAGE_DATA_URL_RE.exec(url);
    if (!match) return null;
    const bytes = Buffer.from(match[2], "base64");
    if (!bytes.length || bytes.length > NATIVE_IMAGE_MAX_BYTES) return null;
    if (sniffNativeImageMediaType(bytes) !== `image/${match[1]}`) return null;
    items.push({ type: "image", url });
  }
  return items;
}

const MAX_SEARCH_EVENTS_PER_TURN = 64;
const MAX_TOOL_EVENTS_PER_TURN = 32;
const MAX_TOOL_ARG_CHARS = 2000;
const MAX_TOOL_RESULT_CHARS = 2000;
const MAX_SEARCH_SOURCES = 20;
const MAX_SEARCH_QUERIES = 12;
const MAX_SEARCH_URL_CHARS = 2048;
const MAX_SEARCH_TEXT_CHARS = 300;
const MAX_SEARCH_TITLE_CHARS = 200;

// Controlled business bridge: the ONLY MCP server a native session may ever
// see. The backend mints a per-turn bearer ticket, hands us the loopback URL
// + env-var name + role/capability-filtered allowlist, and Codex connects over
// streamable_http. Any other server key — inherited from the profile's
// ~/.codex or injected — still fails the config/read self-check.
const NATIVE_MCP_SERVER_KEY = "vocatrya_business";
const NATIVE_MCP_TOKEN_ENV = "VOCATRYA_NATIVE_BUSINESS_MCP_TOKEN";
const NATIVE_MCP_MAX_TOOLS = 50;

// Validates the backend's per-turn bridge descriptor before it can reach the
// spawn or the config. Returns {url, envVar, token, allowedTools} or null —
// fail closed on anything but a loopback http URL carrying the fixed env var.
function sanitizeNativeMcpConfig(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const url = typeof value.url === "string" && value.url.length <= 2048 ? value.url : null;
  const envVar = value.bearerTokenEnvVar;
  const token = typeof value.token === "string" && value.token.length <= 512 ? value.token : null;
  const rawTools = value.allowedTools;
  const rawCeiling = value.unlockableTools ?? value.allowedTools;
  if (!url || envVar !== NATIVE_MCP_TOKEN_ENV || !token || !Array.isArray(rawTools) || rawTools.length > NATIVE_MCP_MAX_TOOLS || !Array.isArray(rawCeiling) || rawCeiling.length > NATIVE_MCP_MAX_TOOLS) return null;
  const readNames = (input) => {
    const names = [];
    for (const name of input) {
      if (typeof name !== "string" || !/^[a-z][a-z0-9_]{0,63}$/.test(name) || names.includes(name)) return null;
      names.push(name);
    }
    return names;
  };
  const allowedTools = readNames(rawTools);
  const ceilingTools = readNames(rawCeiling);
  if (!allowedTools || !ceilingTools || !allowedTools.every((name) => ceilingTools.includes(name))) return null;
  let parsed;
  try { parsed = new URL(url); } catch { return null; }
  if (parsed.protocol !== "http:" || !["127.0.0.1", "localhost", "::1", "[::1]"].includes(parsed.hostname)) return null;
  if (parsed.username || parsed.password) return null;
  return { url, envVar, token, allowedTools, ceilingTools };
}

// TOML inline table for the -c flag: binds vocatrya_business to this turn's
// loopback endpoint, fixed bearer env var, per-turn enabled_tools, and
// server-scoped auto-approval so Codex CLI >= 0.165.0 forwards allowlisted
// vocatrya_business calls straight to Vocatrya's server-side approval/proposal
// gate (keeping global approvalPolicy="never" so shell, file edits, and any
// foreign MCP remain blocked).
function nativeMcpToolCeiling(mcp) {
  return Array.isArray(mcp?.ceilingTools) ? mcp.ceilingTools : (mcp?.allowedTools ?? []);
}

function mcpServersToml(mcp) {
  return `mcp_servers={${NATIVE_MCP_SERVER_KEY}={url=${JSON.stringify(mcp.url)},bearer_token_env_var=${JSON.stringify(mcp.envVar)},default_tools_approval_mode="approve",enabled_tools=${JSON.stringify(nativeMcpToolCeiling(mcp))}}}`;
}

// Bounded JSON summary of mcpToolCall.arguments — never persisted raw, never
// the ticket (arguments only ever contain business args, but bound anyway).
function boundedArgumentsSummary(args) {
  if (args === null || args === undefined) return undefined;
  let text;
  try { text = typeof args === "string" ? args : JSON.stringify(args); } catch { return undefined; }
  if (typeof text !== "string" || !text) return undefined;
  return text.length > MAX_TOOL_ARG_CHARS ? `${text.slice(0, MAX_TOOL_ARG_CHARS)}…` : text;
}

// Extracts bounded text from a CallToolResult ({content:[{type:"text",text}]})
// or an error string. Failed calls carry the reason inside content too.
function toolResultSummary(item) {
  const parts = [];
  const content = item?.result?.content;
  if (Array.isArray(content)) {
    for (const entry of content) {
      if (entry?.type === "text" && typeof entry.text === "string" && entry.text.trim()) parts.push(entry.text.trim());
      if (parts.join("\n").length > MAX_TOOL_RESULT_CHARS) break;
    }
  }
  if (typeof item?.error === "string" && item.error.trim()) parts.push(item.error.trim());
  if (!parts.length) return undefined;
  const text = parts.join("\n");
  return text.length > MAX_TOOL_RESULT_CHARS ? `${text.slice(0, MAX_TOOL_RESULT_CHARS)}…` : text;
}

function clipBoundedString(value, maxChars) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.length > maxChars ? trimmed.slice(0, maxChars) : trimmed;
}

function sanitizeWebSearchUrl(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_SEARCH_URL_CHARS) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (parsed.username !== "" || parsed.password !== "") return null;
    return { url: parsed.href, host: parsed.hostname || undefined };
  } catch {
    return null;
  }
}

function collectSourcesFromList(list, addSource, depth = 0) {
  if (!Array.isArray(list)) return;
  for (const entry of list) {
    if (!entry || typeof entry !== "object") continue;
    const rawUrl = entry.url ?? entry.href ?? entry.link ?? entry.uri;
    const title = clipBoundedString(entry.title ?? entry.name, MAX_SEARCH_TITLE_CHARS);
    if (typeof rawUrl === "string") addSource(rawUrl, title || undefined);
    if (depth === 0) {
      collectSourcesFromList(entry.sources, addSource, 1);
      collectSourcesFromList(entry.results, addSource, 1);
    }
  }
}

function normalizeWebSearchItem(item, status) {
  if (!item || typeof item !== "object" || item.type !== "webSearch") return null;
  if (status !== "started" && status !== "completed") return null;
  const itemId = clipBoundedString(item.id, 256);
  if (!itemId) return null;

  const action = item.action && typeof item.action === "object" ? item.action : null;
  const rawActionType = typeof action?.type === "string" ? action.type : "";
  let actionType = "other";
  if (rawActionType === "search") actionType = "search";
  else if (rawActionType === "openPage" || rawActionType === "open_page") actionType = "open_page";
  else if (rawActionType === "findInPage" || rawActionType === "find_in_page") actionType = "find_in_page";

  const seenQueries = new Set();
  const queries = [];
  const addQuery = (candidate) => {
    const clipped = clipBoundedString(candidate, MAX_SEARCH_TEXT_CHARS);
    if (!clipped || seenQueries.has(clipped) || queries.length >= MAX_SEARCH_QUERIES) return;
    seenQueries.add(clipped);
    queries.push(clipped);
  };

  const seenSources = new Map();
  const addSource = (rawUrl, title) => {
    const safe = sanitizeWebSearchUrl(rawUrl);
    if (!safe) return;
    const existing = seenSources.get(safe.url);
    if (existing) {
      if (!existing.title && title) existing.title = title;
      return;
    }
    if (seenSources.size >= MAX_SEARCH_SOURCES) return;
    seenSources.set(safe.url, {
      url: safe.url,
      ...(safe.host ? { host: safe.host } : {}),
      ...(title ? { title } : {}),
    });
  };

  let query = clipBoundedString(item.query, MAX_SEARCH_TEXT_CHARS) || "";
  let pattern;

  if (actionType === "search") {
    const actionQuery = clipBoundedString(action?.query, MAX_SEARCH_TEXT_CHARS);
    if (actionQuery) {
      if (!query) query = actionQuery;
      addQuery(actionQuery);
    }
    if (Array.isArray(action?.queries)) {
      for (const q of action.queries) addQuery(q);
    }
    if (query) addQuery(query);
    if (!query && queries.length > 0) query = queries[0];
    collectSourcesFromList(action?.sources, addSource);
  } else if (actionType === "open_page") {
    const targetUrl = clipBoundedString(action?.url, MAX_SEARCH_URL_CHARS) || query;
    if (targetUrl) addSource(targetUrl);
    if (!query && targetUrl) query = clipBoundedString(targetUrl, MAX_SEARCH_TEXT_CHARS) || "";
  } else if (actionType === "find_in_page") {
    const targetUrl = clipBoundedString(action?.url, MAX_SEARCH_URL_CHARS);
    if (targetUrl) addSource(targetUrl);
    const clippedPattern = clipBoundedString(action?.pattern, MAX_SEARCH_TITLE_CHARS);
    if (clippedPattern) pattern = clippedPattern;
    if (!query && clippedPattern) query = clippedPattern;
  }

  collectSourcesFromList(item.results, addSource);

  return {
    itemId,
    payload: {
      status,
      actionType,
      query,
      queries,
      ...(pattern ? { pattern } : {}),
      sources: [...seenSources.values()],
    },
  };
}

function nativeSessionReady(version, model) {
  return isNativeVersionSupported(version) && NATIVE_MODELS.includes(model);
}

function createNativeSessionParser({ model, prompt, instructions, threadId, cwd, profileDir, catalogFile, expectedVersion, allowedVersions, nativeMcp, imageItems, correlation, diag }) {
  // Re-validate at the protocol boundary so a direct parser caller is just
  // as fail-closed as runNativeSession: invalid input never spawns a turn.
  const safeImageItems = sanitizeNativeImageInputs(imageItems);
  let stdin;
  let buffer = "";
  let sessionId = threadId || null;
  let turnId = null;
  let terminal = null;
  let cancelled = false;
  let chars = 0;
  let searchEventCount = 0;
  let toolEventCount = 0;
  let phase = "initialize";
  const pending = new Set();
  const decoder = new StringDecoder("utf8");
  const deltas = new Map();
  const final = new Map();
  const events = [];
  const send = (value) => { try { stdin?.write(JSON.stringify(value) + "\n"); } catch { fail("NATIVE_PROTOCOL_ERROR"); } };
  const end = () => { try { stdin?.end(); } catch { /* already closed */ } };
  const fail = (code) => {
    if (!terminal) {
      terminal = { ok: false, code };
      events.push({ type: "error", code });
      const fields = correlation && typeof correlation === "object" ? {
        conversationId: typeof correlation.conversationId === "string" ? correlation.conversationId : undefined,
        turnKey: typeof correlation.turnKey === "string" ? correlation.turnKey : undefined,
        requestId: typeof correlation.requestId === "string" ? correlation.requestId : undefined,
        executionPath: typeof correlation.executionPath === "string" ? correlation.executionPath : "NATIVE_CODEX_V1",
        errorCategory: code === "NATIVE_CANCELLED" ? "USER_ABORTED" : code === "AI_EXECUTION_TIMEOUT" ? "TRANSIENT_UPSTREAM" : "AUTH_QUOTA_CONFIG",
      } : undefined;
      if (fields && typeof diag === "function") {
        try {
          diag({ event: "native_session_turn_failed", code, ...fields });
        } catch {
          // Diagnostics must never interrupt failure settlement.
        }
      }
      end();
    }
  };
  const request = (id, method, params) => { pending.add(id); send({ id, method, params }); };
  const interrupt = () => {
    cancelled = true;
    if (sessionId && turnId) request(4, "turn/interrupt", { threadId: sessionId, turnId });
  };
  const inside = (root, file) => {
    const relative = path.relative(root, file);
    return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
  };
  const message = (m) => {
    if (terminal) return;
    if (m.id !== undefined && m.method) {
      send({ id: m.id, error: { code: -32601, message: "Tools and approvals are not loaded" } });
      fail("NATIVE_UNEXPECTED_TOOL");
      return;
    }
    if (m.id !== undefined) {
      if (!pending.delete(m.id)) { fail("NATIVE_PROTOCOL_ERROR"); return; }
    } else if (m.method && (m.method === "turn/started" || m.method.startsWith("item/") || m.method === "turn/completed")) {
      const params = m.params || {};
      const incomingTurn = params.turnId || params.turn?.id;
      if (!sessionId || params.threadId !== sessionId || !["turn-starting", "active"].includes(phase) || typeof incomingTurn !== "string" || !incomingTurn || (turnId && incomingTurn !== turnId)) {
        fail("NATIVE_PROTOCOL_ERROR"); return;
      }
      turnId = incomingTurn;
    }
    if (m.error && m.id !== 4) { fail(m.id === 2 && threadId ? "NATIVE_RESUME_FAILED" : "NATIVE_PROTOCOL_ERROR"); return; }
    if (m.id === 1) {
      // Startup self-check: trust the version the binary itself reports in the
      // handshake, not the path-probed one. Unreported, unlisted, or different
      // from what the caller resolved: refuse before any config or thread work.
      // allowedVersions is only for desktop/scripts/verify-codex-native.mjs, which
      // must run an as-yet-unlisted candidate binary to decide whether to list it.
      const reported = reportedCodexVersion(m.result?.userAgent);
      const versionOk = allowedVersions ? Boolean(reported && allowedVersions.includes(reported)) : isNativeVersionSupported(reported);
      if (!reported || !versionOk || (expectedVersion && reported !== expectedVersion)) { fail("NATIVE_BOUNDARY_NOT_READY"); return; }
      phase = "checking-config";
      send({ method: "initialized" });
      if (cancelled) { fail("NATIVE_CANCELLED"); return; }
      request(5, "config/read", { includeLayers: false });
    } else if (m.id === 5) {
      const config = m.result?.config;
      const featureNames = ["shell_tool", "view_image", "multi_agent", "multi_agent_v2", "apps", "code_mode", "code_mode_host", "browser_use", "computer_use", "image_generation", "skill_search", "goals", "memories", "remote_plugin", "tool_suggest", "mentions_v2"];
      // Empty table overrides can merge with inherited system configuration.
      // Inspect the effective configuration before opening any native thread.
      // Exact single-key mcp_servers check: precisely vocatrya_business bound
      // to this turn's loopback URL + fixed bearer env var. Inherited keys,
      // extra keys, or a tampered endpoint all fail the startup boundary.
      const servers = config?.mcp_servers;
      const serverKeys = servers && typeof servers === "object" && !Array.isArray(servers) ? Object.keys(servers) : [];
      const bridge = nativeMcp && serverKeys.length === 1 && serverKeys[0] === NATIVE_MCP_SERVER_KEY ? servers[NATIVE_MCP_SERVER_KEY] : null;
      const expectedTools = nativeMcpToolCeiling(nativeMcp);
      const enabledToolsOk = Boolean(
        nativeMcp &&
        Array.isArray(bridge?.enabled_tools) &&
        bridge.enabled_tools.length === expectedTools.length &&
        bridge.enabled_tools.every((name, idx) => name === expectedTools[idx]),
      );
      const mcpOk = Boolean(nativeMcp && bridge && typeof bridge === "object" &&
        bridge.url === nativeMcp.url && bridge.bearer_token_env_var === nativeMcp.envVar &&
        bridge.default_tools_approval_mode === "approve" && enabledToolsOk);
      if (!config || featureNames.some(name => config.features?.[name] !== false) ||
          config.web_search !== "live" || config.project_doc_max_bytes !== 0 || config.include_environment_context !== false ||
          config.model_catalog_json !== catalogFile || !mcpOk ||
          [config.plugins, config.hooks, config.skills, config.notify].some(value => value && Object.keys(value).length > 0) ||
          config.model_instructions_file || config.instructions || config.developer_instructions) {
        fail("NATIVE_BOUNDARY_NOT_READY"); return;
      }
      phase = "opening";
      if (cancelled) { fail("NATIVE_CANCELLED"); return; }
      request(2, threadId ? "thread/resume" : "thread/start", {
        ...(threadId ? { threadId } : { ephemeral: false }),
        cwd, model, approvalPolicy: "never", sandbox: "read-only",
        developerInstructions: instructions, config: {
          ...NATIVE_CONFIG,
          mcp_servers: {
            [NATIVE_MCP_SERVER_KEY]: {
              url: nativeMcp.url,
              bearer_token_env_var: nativeMcp.envVar,
              default_tools_approval_mode: "approve",
              enabled_tools: [...nativeMcpToolCeiling(nativeMcp)],
            },
          },
          ...(catalogFile ? { model_catalog_json: catalogFile } : {}),
        },
      });
    } else if (m.id === 2) {
      const id = m.result?.thread?.id;
      if (typeof id !== "string" || !id || (threadId && id !== threadId)) { fail("NATIVE_PROTOCOL_ERROR"); return; }
      for (const source of m.result?.instructionSources || []) {
        const file = source?.path;
        if (typeof file === "string" && (!path.isAbsolute(file) || (!inside(profileDir, file) && !inside(cwd, file)))) {
          fail("NATIVE_BOUNDARY_NOT_READY"); return;
        }
      }
      if (m.result?.model !== undefined && m.result.model !== model) { fail("NATIVE_PROTOCOL_ERROR"); return; }
      phase = "turn-starting";
      sessionId = id;
      events.push({ type: "native-session", threadId: id, resumed: Boolean(threadId) });
      if (cancelled) { fail("NATIVE_CANCELLED"); return; }
      request(3, "turn/start", { threadId: id, model, input: [...(prompt ? [{ type: "text", text: prompt }] : []), ...(safeImageItems ?? [])] });
    } else if (m.id === 3) {
      const responseTurn = m.result?.turn?.id;
      if (typeof responseTurn !== "string" || !responseTurn || (turnId && turnId !== responseTurn)) { fail("NATIVE_PROTOCOL_ERROR"); return; }
      turnId = responseTurn;
      phase = "active";
      if (cancelled) interrupt();
    } else if (m.method === "item/agentMessage/delta") {
      if (cancelled) return;
      const { itemId, delta } = m.params || {};
      if (typeof itemId !== "string" || typeof delta !== "string") { fail("NATIVE_PROTOCOL_ERROR"); return; }
      chars += delta.length;
      if (chars > 256 * 1024) { fail("NATIVE_PROTOCOL_ERROR"); return; }
      deltas.set(itemId, (deltas.get(itemId) || "") + delta);
      events.push({ type: "text-delta", delta });
    } else if (m.method === "item/started" || m.method === "item/completed") {
      const item = m.params?.item;
      if (item && !["userMessage", "agentMessage", "reasoning", "webSearch", "mcpToolCall"].includes(item.type)) { fail("NATIVE_UNEXPECTED_TOOL"); return; }
      if (item?.type === "mcpToolCall") {
        if (cancelled) return;
        // Only the configured bridge server may produce tool items, and only
        // tool names the backend allowlisted for THIS turn. Codex's builtin
        // MCP tools arrive as server "codex" — rejected by the same check.
        const toolName = typeof item.tool === "string" ? item.tool : "";
        if (item.server !== NATIVE_MCP_SERVER_KEY || !nativeMcp || !nativeMcpToolCeiling(nativeMcp).includes(toolName)) { fail("NATIVE_UNEXPECTED_TOOL"); return; }
        const itemId = clipBoundedString(item.id, 256);
        if (!itemId) { fail("NATIVE_PROTOCOL_ERROR"); return; }
        toolEventCount += 1;
        if (toolEventCount > MAX_TOOL_EVENTS_PER_TURN) { fail("NATIVE_PROTOCOL_ERROR"); return; }
        const payload = m.method === "item/started"
          ? { tool: toolName, status: "running", ...(boundedArgumentsSummary(item.arguments) ? { argumentsSummary: boundedArgumentsSummary(item.arguments) } : {}) }
          : {
              tool: toolName,
              status: item.status === "completed" ? "completed" : "failed",
              ...(boundedArgumentsSummary(item.arguments) ? { argumentsSummary: boundedArgumentsSummary(item.arguments) } : {}),
              ...(toolResultSummary(item) ? { resultSummary: toolResultSummary(item) } : {}),
            };
        events.push({
          type: "native-event",
          version: 1,
          kind: m.method === "item/started" ? "tool_call" : "tool_result",
          nativeSessionId: sessionId,
          nativeTurnId: turnId,
          itemId,
          occurredAt: new Date().toISOString(),
          payload,
        });
      }
      if (item?.type === "webSearch") {
        if (cancelled) return;
        const normalized = normalizeWebSearchItem(item, m.method === "item/completed" ? "completed" : "started");
        if (!normalized) { fail("NATIVE_PROTOCOL_ERROR"); return; }
        searchEventCount += 1;
        if (searchEventCount > MAX_SEARCH_EVENTS_PER_TURN) { fail("NATIVE_PROTOCOL_ERROR"); return; }
        events.push({
          type: "native-event",
          version: 1,
          kind: "search",
          nativeSessionId: sessionId,
          nativeTurnId: turnId,
          itemId: normalized.itemId,
          occurredAt: new Date().toISOString(),
          payload: normalized.payload,
        });
      }
      if (m.method === "item/completed" && item?.type === "agentMessage") final.set(item.id, item.text || "");
    } else if (m.method === "turn/completed") {
      if (cancelled || m.params?.turn?.status === "interrupted") { fail("NATIVE_CANCELLED"); return; }
      if (m.params?.turn?.status !== "completed") { fail("NATIVE_PROTOCOL_ERROR"); return; }
      if (!final.size || [...final].some(([id, text]) => (deltas.get(id) || "") !== text) || [...deltas].some(([id, text]) => final.get(id) !== text)) { fail("NATIVE_PROTOCOL_ERROR"); return; }
      const text = [...final.values()].join("");
      if (!text.trim()) { fail("NATIVE_PROTOCOL_ERROR"); return; }
      terminal = { ok: true, text, threadId: sessionId };
      end();
    }
  };
  return {
    attach(stream) { stdin = stream; stdin.on?.("error", () => fail("NATIVE_PROTOCOL_ERROR")); if (safeImageItems === null) { fail("NATIVE_IMAGE_INPUT_INVALID"); return; } request(1, "initialize", { clientInfo: { name: "vocatrya-native", version: "1" }, capabilities: { experimentalApi: false } }); },
    push(chunk) {
      buffer += decoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      if (buffer.length > NATIVE_MAX_LINE_BUFFER_BYTES) fail("NATIVE_PROTOCOL_ERROR");
      let index;
      while (!terminal && (index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index); buffer = buffer.slice(index + 1);
        if (line.trim()) { try { message(JSON.parse(line)); } catch { fail("NATIVE_PROTOCOL_ERROR"); } }
      }
      return events.splice(0);
    },
    interrupt,
    result() { return cancelled ? { ok: false, code: "NATIVE_CANCELLED" } : terminal || { ok: false, code: "NATIVE_PROTOCOL_ERROR" }; },
  };
}

async function runNativeSession({ allowedVersions, expectedVersion, invocation, model, prompt, instructions, threadId, profileDir, signal, timeoutMs, onEvent, nativeMcp: rawNativeMcp, images, correlation, diag, runner = runRuntimeCommand }) {
  const nativeMcp = sanitizeNativeMcpConfig(rawNativeMcp);
  // The bridge is mandatory for native sessions — a missing or malformed
  // descriptor must fail the boundary, never silently degrade to no tools.
  if (!nativeMcp) return { ok: false, code: "NATIVE_BOUNDARY_NOT_READY" };
  const imageItems = sanitizeNativeImageInputs(images);
  if (!imageItems) return { ok: false, code: "NATIVE_IMAGE_INPUT_INVALID" };
  const catalogFile = path.join(invocation.cwd, "native-model-catalog.json");
  fs.writeFileSync(catalogFile, JSON.stringify(NATIVE_CATALOG));
  const parser = createNativeSessionParser({ model, prompt, instructions, threadId, cwd: invocation.cwd, profileDir, catalogFile, expectedVersion, allowedVersions, nativeMcp, imageItems, correlation, diag });
  const controller = new AbortController();
  let grace;
  const abort = () => { parser.interrupt(); grace = setTimeout(() => controller.abort(), 1500); };
  if (signal?.aborted) return { ok: false, code: "NATIVE_CANCELLED" };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    const args = [...invocation.args, "-c", `model_catalog_json=${JSON.stringify(catalogFile)}`];
    for (const [key, value] of Object.entries(NATIVE_CONFIG)) {
      if (key === "mcp_servers") continue;
      args.push("-c", `${key}=${typeof value === "object" ? "{}" : JSON.stringify(value)}`);
    }
    args.push("-c", mcpServersToml(nativeMcp));
    const env = { ...invocation.env, [nativeMcp.envVar]: nativeMcp.token };
    const result = await runner({ ...invocation, args, env, timeoutMs, signal: controller.signal, stdinPipe: true, binaryStdout: true,
      onStdinReady: (stream) => parser.attach(stream),
      onStdout: (chunk) => { for (const event of parser.push(chunk)) { if (!signal?.aborted) onEvent?.(event); } },
    });
    if (signal?.aborted) return { ok: false, code: "NATIVE_CANCELLED" };
    if (result.timedOut) return { ok: false, code: "AI_EXECUTION_TIMEOUT" };
    if (result.error || result.exitCode !== 0 || result.signal) return { ok: false, code: "NATIVE_PROTOCOL_ERROR" };
    return parser.result();
  } finally { clearTimeout(grace); signal?.removeEventListener("abort", abort); }
}

module.exports = { NATIVE_MIN_VERSION, NATIVE_VERIFIED_VERSIONS, parseSemver, compareSemver, isNativeVersionVerified, isNativeVersionSupported, reportedCodexVersion, NATIVE_VERSION, NATIVE_MODELS, NATIVE_CONFIG, NATIVE_CONFIG_HASH, NATIVE_CATALOG, NATIVE_MCP_SERVER_KEY, NATIVE_MCP_TOKEN_ENV, NATIVE_IMAGE_MAX_BYTES, NATIVE_IMAGE_MAX_PER_TURN, NATIVE_IMAGE_MAX_URL_CHARS, NATIVE_MAX_LINE_BUFFER_BYTES, nativeSessionReady, sanitizeWebSearchUrl, sanitizeNativeMcpConfig, sanitizeNativeImageInputs, normalizeWebSearchItem, createNativeSessionParser, runNativeSession };
