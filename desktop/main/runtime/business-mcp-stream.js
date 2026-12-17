// Single-turn vocatrya_business MCP bridge channel — shared normalization
// for the controlled CLI business execution path (ACT-S2).
//
// Non-Codex account-login CLIs (claude, opencode, and later ACP runtimes)
// have no persistent-thread protocol. They instead run ONE locked-down
// one-shot process per user turn whose only reachable tool surface is the
// loopback vocatrya_business MCP server. This module owns the vendor-neutral
// half of that contract:
//
//   - sanitizeBusinessMcpDescriptor: fail-closed validation of the backend's
//     per-turn bridge descriptor (loopback URL, fixed bearer env var,
//     role-filtered tool ceiling) before it can reach a spawn or a config.
//   - tool-event normalization: vendor tool frames become the same
//     native-event tool_call/tool_result wire shape the Codex native
//     channel emits, so the backend normalizer and the UI never care
//     which runtime produced them.
//
// Nothing here spawns processes or knows about connections — adapters wire
// these helpers into their stream parsers; connection-service drives them.
//
// Stream-level failure codes emitted by business parsers:
//   CLI_BUSINESS_UNEXPECTED_TOOL — a tool frame outside the vocatrya_business
//     ceiling appeared, proving the lockdown did not hold; the turn must die.
//   plus the shared STREAM_FAILURE_CODES vocabulary for vendor/parse failures.
const BUSINESS_MCP_SERVER_NAME = "vocatrya_business";
const BUSINESS_MCP_TOKEN_ENV = "VOCATRYA_NATIVE_BUSINESS_MCP_TOKEN";
const BUSINESS_MCP_MAX_TOOLS = 50;
// Per-turn tool-event budget — mirrors the native channel so a looped or
// hostile stream cannot grow memory or the UI event log without bound.
const BUSINESS_MAX_TOOL_EVENTS_PER_TURN = 32;
const MAX_TOOL_ARG_CHARS = 2000;
const MAX_TOOL_RESULT_CHARS = 2000;

const TOOL_NAME_RE = /^[a-z][a-z0-9_]{0,63}$/;

function sanitizeToolNameList(value, max) {
  if (!Array.isArray(value) || value.length > max) return null;
  const names = [];
  for (const name of value) {
    if (typeof name !== "string" || !TOOL_NAME_RE.test(name)) return null;
    if (names.includes(name)) return null;
    names.push(name);
  }
  return names;
}

// Validates the backend's per-turn bridge descriptor for the single-turn
// CLI channel. Shape (exactly five keys — no more, no less):
//   url               loopback http(s-less) MCP endpoint, no userinfo
//   bearerTokenEnvVar fixed Vocatrya-owned env var name; the token itself
//                     is injected into the child env, never into the config
//   token             the per-turn bearer ticket (bounded)
//   allowedTools      initially visible business tools for this turn
//   unlockableTools   the broad ceiling tools may unlock into mid-turn;
//                     the CLI permission layer cannot be re-scoped inside
//                     one process, so the wire surface is the ceiling and
//                     the server enforces the dynamic visible surface
// Returns the trusted descriptor or null — fail closed on any deviation.
function sanitizeBusinessMcpDescriptor(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const keys = Object.keys(value);
  const wireKeys = ["url", "bearerTokenEnvVar", "token", "allowedTools", "unlockableTools"];
  const normalizedKeys = ["url", "envVar", "token", "allowedTools", "ceilingTools"];
  const isWire = keys.length === wireKeys.length && wireKeys.every((key) => keys.includes(key));
  const isNormalized = keys.length === normalizedKeys.length && normalizedKeys.every((key) => keys.includes(key));
  if (!isWire && !isNormalized) return null;
  const url = typeof value.url === "string" && value.url.length <= 2048 ? value.url : null;
  const token = typeof value.token === "string" && value.token.length <= 512 ? value.token : null;
  const allowedTools = sanitizeToolNameList(value.allowedTools, BUSINESS_MCP_MAX_TOOLS);
  const unlockableTools = sanitizeToolNameList(
    isWire ? value.unlockableTools : value.ceilingTools,
    BUSINESS_MCP_MAX_TOOLS,
  );
  const envVar = isWire ? value.bearerTokenEnvVar : value.envVar;
  if (!url || envVar !== BUSINESS_MCP_TOKEN_ENV || !token || !allowedTools || !unlockableTools) return null;
  if (!allowedTools.every((name) => unlockableTools.includes(name))) return null;
  let parsed;
  try { parsed = new URL(url); } catch { return null; }
  if (parsed.protocol !== "http:" || !["127.0.0.1", "localhost", "::1", "[::1]"].includes(parsed.hostname)) return null;
  if (parsed.username || parsed.password) return null;
  return { url, envVar: BUSINESS_MCP_TOKEN_ENV, token, allowedTools, ceilingTools: unlockableTools };
}

// Turn-correlation context carried beside the bridge descriptor. These are
// Vocatrya-owned ids, not vendor session state: parsers stamp them onto
// native-event frames so the backend can reject cross-turn or replayed tool
// evidence before it reaches the UI.
function sanitizeBusinessTurnContext(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const keys = Object.keys(value);
  const required = ["conversationId", "turnKey", "sessionId"];
  if (keys.length !== required.length || !required.every((key) => keys.includes(key))) return null;
  const clean = {};
  for (const key of required) {
    const item = value[key];
    if (typeof item !== "string" || item.length === 0 || item.length > 256) return null;
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(item)) return null;
    clean[key] = item;
  }
  return clean;
}

// Bounded JSON summary of tool-call arguments — never persisted raw,
// never the bearer ticket (arguments only ever carry business input).
function boundedArgumentsSummary(args) {
  if (args === null || args === undefined) return undefined;
  let text;
  try { text = typeof args === "string" ? args : JSON.stringify(args); } catch { return undefined; }
  if (typeof text !== "string" || !text) return undefined;
  return text.length > MAX_TOOL_ARG_CHARS ? `${text.slice(0, MAX_TOOL_ARG_CHARS)}…` : text;
}

// Extracts bounded text from a tool result carried as a plain string, an
// MCP CallToolResult ({content:[{type:"text",text}]}), or an error string.
function boundedToolResultSummary(value, maxChars = MAX_TOOL_RESULT_CHARS) {
  if (value === null || value === undefined) return undefined;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    return trimmed.length > maxChars ? `${trimmed.slice(0, maxChars)}…` : trimmed;
  }
  if (Array.isArray(value)) {
    const parts = [];
    for (const entry of value) {
      if (entry && typeof entry === "object" && entry.type === "text" && typeof entry.text === "string" && entry.text.trim()) {
        parts.push(entry.text.trim());
      }
      if (parts.join("\n").length > maxChars) break;
    }
    if (!parts.length) return undefined;
    const text = parts.join("\n");
    return text.length > maxChars ? `${text.slice(0, maxChars)}…` : text;
  }
  return undefined;
}

function clipItemId(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 256) return null;
  return trimmed;
}

// Turns one vendor tool frame into the native-event wire shape shared with
// the Codex persistent channel. `tool` is the bare business tool name
// (already stripped of the vendor's mcp prefix); the caller validates it
// against the ceiling before emitting — anything else is a violation.
function nativeToolEvent({ kind, turnSessionId, turnKey, conversationId, itemId, tool, status, argumentsSummary, resultSummary }) {
  const payload = { tool, status };
  if (argumentsSummary) payload.argumentsSummary = argumentsSummary;
  if (resultSummary) payload.resultSummary = resultSummary;
  return {
    type: "native-event",
    version: 1,
    kind,
    conversationId,
    nativeSessionId: turnSessionId,
    nativeTurnId: typeof turnKey === "string" ? turnKey : null,
    itemId,
    occurredAt: new Date().toISOString(),
    payload,
  };
}

// Per-run tracker enforcing the two invariants every vendor parser shares:
//   1. tool frames belong to vocatrya_business and their bare names sit
//      inside this turn's ceiling — anything else is a lockdown breach;
//   2. the per-turn event budget holds.
// `stripWireName` converts a vendor tool label (mcp__vocatrya_business__x
// or vocatrya_business_x) into the bare business tool name, or returns
// null when the label is not even shaped like one of ours. Foreign tools
// and out-of-ceiling names are both violations — but a malformed frame
// that carries no usable name at all is ignored noise, not proof of a
// breach.
function createBusinessToolTracker({ ceilingTools, turnSessionId, turnKey, conversationId }) {
  const ceiling = new Set(Array.isArray(ceilingTools) ? ceilingTools : []);
  let eventCount = 0;

  function budgeted() {
    eventCount += 1;
    return eventCount <= BUSINESS_MAX_TOOL_EVENTS_PER_TURN;
  }

  return {
    // Returns {tool} for an in-ceiling wire name, {violation:true} for a
    // foreign/out-of-ceiling one, or null when the label is unusable.
    resolveTool(strippedName) {
      if (typeof strippedName !== "string" || !TOOL_NAME_RE.test(strippedName)) return null;
      if (!ceiling.has(strippedName)) return { violation: true };
      return { tool: strippedName };
    },
    toolCall({ itemId, tool, input }) {
      if (!budgeted()) return { violation: true };
      const id = clipItemId(itemId);
      if (!id) return null;
      return nativeToolEvent({
        kind: "tool_call",
        turnSessionId,
        turnKey,
        conversationId,
        itemId: id,
        tool,
        status: "running",
        argumentsSummary: boundedArgumentsSummary(input),
      });
    },
    toolResult({ itemId, tool, output, isError }) {
      if (!budgeted()) return { violation: true };
      const id = clipItemId(itemId);
      if (!id) return null;
      return nativeToolEvent({
        kind: "tool_result",
        turnSessionId,
        turnKey,
        conversationId,
        itemId: id,
        tool,
        status: isError === true ? "failed" : "completed",
        resultSummary: boundedToolResultSummary(output),
      });
    },
    eventCount() {
      return eventCount;
    },
  };
}

module.exports = {
  BUSINESS_MCP_SERVER_NAME,
  BUSINESS_MCP_TOKEN_ENV,
  BUSINESS_MCP_MAX_TOOLS,
  BUSINESS_MAX_TOOL_EVENTS_PER_TURN,
  boundedArgumentsSummary,
  boundedToolResultSummary,
  createBusinessToolTracker,
  sanitizeBusinessMcpDescriptor,
  sanitizeBusinessTurnContext,
};
