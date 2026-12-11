// Shared Agent Client Protocol (ACP) single-turn JSON-RPC stdio driver.
//
// Powers multimodal (image / audio / embedded-resource) turns and the
// controlled vocatrya_business MCP bridge across every ACP-capable desktop
// CLI runtime: Devin (`devin acp`), Cursor (`agent acp`), Grok
// (`grok agent stdio`), and Antigravity (`agy acp`).
//
// Protocol lifecycle:
//   1. initialize (clientCapabilities: fs disabled, terminal disabled)
//   2. optional authenticate(authMethodId) when adapter requires it
//   3. session/new with the isolated cwd and the per-turn business MCP server
//   4. optional session/set_model({ sessionId, modelId }) when adapter requests it
//   5. session/prompt({ sessionId, prompt: buildAcpPromptBlocks(...) })
//   6. stream session/update (agent_message_chunk → text-delta,
//      allowlisted business tool_call updates → neutral native events)
//   7. on session/prompt result → completed(accumulatedText), close stdin
//
// Security boundary:
// - Advertises fs.readTextFile=false, fs.writeTextFile=false, terminal=false.
// - Mounts at most one HTTP MCP server: the backend-ticketed vocatrya_business
//   loopback endpoint for this exact turn.
// - Permission decisions never trust display titles or free-form JSON text.
//   Only structured runtime evidence correlated by toolCallId may identify a
//   business call; everything else — shell, file, foreign MCP, or ambiguity —
//   is cancelled. Approval is always allow_once, never allow_always.
const { StringDecoder } = require("node:string_decoder");
const { STREAM_FAILURE_CODES } = require("./streaming");
const { buildAcpPromptBlocks } = require("./media-input");
const {
  BUSINESS_MCP_SERVER_NAME,
  createBusinessToolTracker,
  sanitizeBusinessMcpDescriptor,
  sanitizeBusinessTurnContext,
} = require("./business-mcp-stream");

const CLIENT_INFO_VERSION = require("../../../package.json").version;

const ACP_MCP_HTTP_UNSUPPORTED = "ACP_MCP_HTTP_UNSUPPORTED";
const MAX_TOOL_SUMMARY_CHARS = 2100;
const BUSINESS_SERVER_NAME = BUSINESS_MCP_SERVER_NAME;

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseObject(value) {
  if (isPlainObject(value)) return value;
  if (typeof value !== "string" || value.length > 64 * 1024) return null;
  try {
    const parsed = JSON.parse(value);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function stringValue(value, maxChars = 256) {
  return typeof value === "string" && value.length > 0 && value.length <= maxChars
    ? value
    : null;
}

function validBusinessToolName(value) {
  return typeof value === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(value);
}

function qualifiedBusinessTool(value) {
  const name = stringValue(value, 192);
  if (!name) return null;
  const prefixes = [
    `mcp__${BUSINESS_SERVER_NAME}__`,
    `${BUSINESS_SERVER_NAME}__`,
    `${BUSINESS_SERVER_NAME}:`,
    `${BUSINESS_SERVER_NAME}/`,
  ];
  for (const prefix of prefixes) {
    if (!name.startsWith(prefix)) continue;
    const tool = name.slice(prefix.length);
    if (validBusinessToolName(tool)) return tool;
  }
  return null;
}

function firstObject(...values) {
  for (const value of values) {
    const parsed = parseObject(value);
    if (parsed) return parsed;
  }
  return null;
}

function directString(object, keys) {
  if (!isPlainObject(object)) return null;
  for (const key of keys) {
    const value = stringValue(object[key], 256);
    if (value) return value;
  }
  return null;
}

function addIdentity(out, identity) {
  if (!identity || identity.server !== BUSINESS_SERVER_NAME) return;
  if (!validBusinessToolName(identity.tool)) return;
  if (
    out.some(
      (item) => item.server === identity.server && item.tool === identity.tool,
    )
  ) {
    return;
  }
  out.push(identity);
}

function identityFromDirectContainer(container, args) {
  if (!isPlainObject(container)) return null;
  const server = directString(container, [
    "providerIdentifier",
    "serverName",
    "server",
    "mcpServerName",
    "mcpServer",
  ]);
  const tool = directString(container, ["toolName", "tool", "name"]);
  if (server && tool && validBusinessToolName(tool)) {
    return { server, tool, args };
  }

  // Claude/Devin-style fully qualified MCP tool names, and the Grok catalog
  // spelling. The server prefix must be exact — a bare tool name is never
  // enough evidence that this is the vocatrya_business server.
  for (const key of ["name", "toolName", "tool"]) {
    const qualified = qualifiedBusinessTool(container[key]);
    if (qualified) {
      return { server: BUSINESS_SERVER_NAME, tool: qualified, args };
    }
  }
  return null;
}

function identityFromMetaTool(container, fallbackArgs) {
  if (!isPlainObject(container)) return null;
  const outerName = directString(container, ["name", "toolName", "tool", "_toolName"]);
  const normalizedOuter = outerName?.replace(/[\s-]+/g, "_").toLowerCase();
  const args = firstObject(
    container.args,
    container.arguments,
    container.input,
    container.rawInput,
    container,
    fallbackArgs,
  );
  if (!args) return null;

  if (normalizedOuter === "call_mcp_tool" || normalizedOuter === "callmcptool") {
    const server = directString(args, ["ServerName", "serverName", "server"]);
    const tool = directString(args, ["ToolName", "toolName", "tool"]);
    if (server && tool) {
      return {
        server,
        tool,
        args: firstObject(
          args.Arguments,
          args.arguments,
          args.args,
          args.input,
          args.tool_input,
        ) ?? {},
      };
    }
  }

  // Grok mediates MCP calls through use_tool({tool_name, tool_input}). Some
  // shells expose the same operation as a file-backed call_mcp_tool shape.
  const hasUseToolShape =
    normalizedOuter === "use_tool" ||
    normalizedOuter === "usetool" ||
    (!outerName &&
      typeof args.tool_name === "string" &&
      args.tool_input !== undefined);
  if (hasUseToolShape) {
    const qualified = qualifiedBusinessTool(args.tool_name ?? args.toolName);
    if (qualified) {
      return {
        server: BUSINESS_SERVER_NAME,
        tool: qualified,
        args: firstObject(args.tool_input, args.input, args.arguments, args.args) ?? {},
      };
    }
  }
  return null;
}

// Returns exactly one high-confidence identity, or null when evidence is
// absent or ambiguous. `call` is the merge of the permission request's
// toolCall object with the latest session/update state for the same id.
function extractBusinessToolIdentity(call) {
  if (!isPlainObject(call)) return null;
  const rawInput = parseObject(call.rawInput);
  const input = parseObject(call.input);
  const args = firstObject(call.args, call.arguments, rawInput?.args, input?.args);
  const identities = [];

  // Cursor emits rawInput {providerIdentifier, toolName, args}; other
  // runtimes may expose server/tool or a fully qualified MCP name directly.
  for (const container of [call, rawInput, input]) {
    addIdentity(identities, identityFromDirectContainer(container, args ?? rawInput?.args ?? {}));
  }

  // Antigravity's private call_mcp_tool and Grok's use_tool mediation are
  // accepted only when the outer tool identity itself is the meta-tool. We
  // deliberately do not scan arbitrary nested command/text payloads.
  for (const container of [call, rawInput, input]) {
    addIdentity(identities, identityFromMetaTool(container, args));
  }

  if (identities.length !== 1) return null;
  return identities[0];
}

function permissionToolCall(params) {
  if (!isPlainObject(params)) return null;
  const subject = isPlainObject(params.subject) ? params.subject : null;
  const nested = isPlainObject(subject?.toolCall) ? subject.toolCall : null;
  const direct = isPlainObject(params.toolCall) ? params.toolCall : null;
  const base = nested || direct;
  if (!base) return null;
  return {
    ...base,
    ...(direct ? direct : {}),
    ...(nested ? nested : {}),
  };
}

function toolCallIdFrom(value, fallbackParams) {
  if (!isPlainObject(value)) value = {};
  const subject = isPlainObject(fallbackParams?.subject) ? fallbackParams.subject : null;
  return (
    stringValue(value.toolCallId) ||
    stringValue(value.id) ||
    stringValue(fallbackParams?.toolCallId) ||
    stringValue(subject?.toolCallId) ||
    null
  );
}

function mergeDefined(previous, patch) {
  const next = { ...previous };
  for (const [key, value] of Object.entries(patch || {})) {
    if (value !== undefined) next[key] = value;
  }
  return next;
}

function boundedJsonSummary(value, maxChars = MAX_TOOL_SUMMARY_CHARS) {
  if (value === undefined || value === null) return undefined;
  let text;
  try {
    text = typeof value === "string" ? value : JSON.stringify(value);
  } catch {
    return undefined;
  }
  if (typeof text !== "string" || !text) return undefined;
  return text.length > maxChars ? `${text.slice(0, maxChars)}…` : text;
}

function textFromContentBlocks(value, depth = 0) {
  if (depth > 4 || value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value
      .map((entry) => textFromContentBlocks(entry, depth + 1))
      .filter(Boolean)
      .join("\n");
  }
  if (!isPlainObject(value)) return "";
  if (typeof value.text === "string") return value.text;
  for (const key of ["content", "result", "value", "structuredContent"]) {
    const text = textFromContentBlocks(value[key], depth + 1);
    if (text) return text;
  }
  return "";
}

function resultSummaryFromToolState(state) {
  const direct = textFromContentBlocks(state?.rawOutput);
  if (direct) return direct;
  const contentText = textFromContentBlocks(state?.content);
  if (contentText) return contentText;
  const raw = state?.rawOutput;
  if (Array.isArray(raw) && raw.length === 0) return undefined;
  if (isPlainObject(raw)) {
    if (isPlainObject(raw.structuredContent)) return JSON.stringify(raw.structuredContent);
    if (Array.isArray(raw.content) || Object.keys(raw).length === 0) return undefined;
  }
  return boundedJsonSummary(state?.rawOutput);
}

function supportsHttpMcp(initializeResult) {
  const capabilities = initializeResult?.agentCapabilities;
  if (!isPlainObject(capabilities)) return false;
  if (capabilities.mcpCapabilities?.http === true) return true;
  // Compatibility with the newer sessionCapabilities.mcp spelling seen in
  // ACP schema revisions. Both shapes mean the agent can consume HTTP MCP
  // descriptors on session/new; absence remains fail-closed.
  if (capabilities.sessionCapabilities?.mcp?.http === true) return true;
  if (capabilities.mcp?.http === true) return true;
  return false;
}

function classifyAcpResponseError(method, error, hasBusinessBridge) {
  const message = typeof error?.message === "string" ? error.message : "";
  if (/does not support tools?(?: use| calling)?|tool (use|calling) (is )?not supported|function calling (is )?not supported|tools are not supported/i.test(message)) {
    return "TOOLS_NOT_SUPPORTED";
  }
  if (hasBusinessBridge && method === "session/new") {
    return "TOOL_BRIDGE_UNAVAILABLE";
  }
  return STREAM_FAILURE_CODES.STREAM_VENDOR_ERROR;
}

function acpBusinessServerDescriptor(mcp) {
  return {
    type: "http",
    name: BUSINESS_SERVER_NAME,
    url: mcp.url,
    headers: [
      { name: "Authorization", value: `Bearer ${mcp.token}` },
    ],
  };
}

function createAcpTurnStreamParser({
  prompt,
  model,
  workingDirectory,
  attachments = [],
  nativeBusinessMcp = null,
  businessTurn = null,
  authMethodId = null,
  setModelViaAcp = false,
} = {}) {
  const business = nativeBusinessMcp
    ? sanitizeBusinessMcpDescriptor(nativeBusinessMcp)
    : null;
  const businessContext = business ? sanitizeBusinessTurnContext(businessTurn) : null;
  const businessServer = business && businessContext
    ? acpBusinessServerDescriptor(business)
    : null;
  const businessTracker = business && businessContext
    ? createBusinessToolTracker({
        ceilingTools: business.ceilingTools,
        turnSessionId: businessContext.sessionId,
        turnKey: businessContext.turnKey,
        conversationId: businessContext.conversationId,
      })
    : null;
  const allowedBusinessTools = new Set(business?.ceilingTools ?? []);

  const decoder = new StringDecoder("utf8");
  let lineBuf = "";
  let malformedLineCount = 0;
  let ignoredLineCount = 0;

  const pendingEvents = [];
  const queueEvent = (event) => pendingEvents.push(event);
  const drain = () => pendingEvents.splice(0, pendingEvents.length);

  let stdin = null;
  let nextRequestId = 1;
  const pendingRequests = new Map();
  let terminalEmitted = false;
  let vendorFailure = false;
  let promptCapabilities = null;
  let sessionId = null;
  let deltaText = "";
  const toolCallStates = new Map();
  const emittedToolEvents = new Map();

  const endStdin = () => {
    try {
      stdin?.end();
    } catch {
      /* pipe already closed */
    }
  };

  const sendMessage = (message) => {
    if (!stdin || terminalEmitted) return;
    try {
      stdin.write(`${JSON.stringify(message)}\n`);
    } catch {
      emitTerminalError(STREAM_FAILURE_CODES.STREAM_PROTOCOL_PARSE_FAILED);
    }
  };

  const sendRequest = (method, params) => {
    const id = nextRequestId++;
    pendingRequests.set(id, method);
    sendMessage({ jsonrpc: "2.0", id, method, params });
    return id;
  };

  const emitTerminalError = (code) => {
    if (terminalEmitted) return;
    terminalEmitted = true;
    endStdin();
    queueEvent({ type: "error", code });
  };

  const emitCompleted = (finalText) => {
    if (terminalEmitted) return;
    terminalEmitted = true;
    endStdin();
    const text =
      typeof finalText === "string" && finalText.length > 0 && !deltaText
        ? finalText
        : deltaText;
    queueEvent({ type: "completed", text });
  };

  const startSession = () => {
    sendRequest("session/new", {
      cwd: workingDirectory,
      mcpServers: businessServer ? [businessServer] : [],
    });
  };

  const sendPrompt = () => {
    const blocks = buildAcpPromptBlocks(prompt, attachments, promptCapabilities);
    sendRequest("session/prompt", {
      sessionId,
      prompt: blocks,
    });
  };

  const emitBusinessToolEvents = (toolCallId, state, promptFinished = false) => {
    if (!businessTracker || !toolCallId) return;
    const identity = extractBusinessToolIdentity(state);
    if (!identity || identity.server !== BUSINESS_SERVER_NAME) return;
    const resolved = businessTracker.resolveTool(identity.tool);
    if (!resolved) return;
    if (resolved.violation === true) {
      emitTerminalError("CLI_BUSINESS_UNEXPECTED_TOOL");
      return;
    }
    const emitted = emittedToolEvents.get(toolCallId) || {
      running: false,
      terminal: false,
    };

    if (!emitted.running) {
      const event = businessTracker.toolCall({
        itemId: toolCallId,
        tool: identity.tool,
        input: identity.args,
      });
      if (event?.violation === true) {
        emitTerminalError("CLI_BUSINESS_PROTOCOL_VIOLATION");
        return;
      }
      if (event) queueEvent(event);
      emitted.running = true;
    }

    const status = typeof state.status === "string" ? state.status : "";
    const terminal =
      status === "completed" || status === "failed" || status === "error";
    const output = resultSummaryFromToolState(state);
    // Some adapters report completion before delivering rawOutput in a
    // subsequent update. Keep that result open until output or prompt end.
    if (terminal && !emitted.terminal && (output || promptFinished || status !== "completed")) {
      const event = businessTracker.toolResult({
        itemId: toolCallId,
        tool: identity.tool,
        output,
        isError: status !== "completed",
      });
      if (event?.violation === true) {
        emitTerminalError("CLI_BUSINESS_PROTOCOL_VIOLATION");
        return;
      }
      if (event) queueEvent(event);
      emitted.terminal = true;
    }
    emittedToolEvents.set(toolCallId, emitted);
  };

  const rememberToolUpdate = (update) => {
    if (!isPlainObject(update)) return null;
    const toolCallId = stringValue(update.toolCallId) || stringValue(update.id);
    if (!toolCallId) return null;
    const previous = toolCallStates.get(toolCallId) || {};
    const state = mergeDefined(previous, update);
    toolCallStates.set(toolCallId, state);
    emitBusinessToolEvents(toolCallId, state);
    return state;
  };

  const handleResponse = (msg) => {
    const method = pendingRequests.get(msg.id);
    pendingRequests.delete(msg.id);
    if (!method) {
      ignoredLineCount += 1;
      return;
    }
    if (msg.error !== undefined) {
      // If optional session/set_model is unsupported (-32601), proceed with
      // the session's active/CLI-flag model instead of failing the turn.
      if (!businessServer && method === "session/set_model") {
        sendPrompt();
        return;
      }
      vendorFailure = true;
      emitTerminalError(classifyAcpResponseError(method, msg.error, Boolean(businessServer)));
      return;
    }

    switch (method) {
      case "initialize": {
        if (businessServer && !supportsHttpMcp(msg.result)) {
          emitTerminalError(ACP_MCP_HTTP_UNSUPPORTED);
          return;
        }
        promptCapabilities =
          msg.result?.agentCapabilities?.promptCapabilities ?? null;
        if (typeof authMethodId === "string" && authMethodId.length > 0) {
          sendRequest("authenticate", { methodId: authMethodId });
        } else {
          startSession();
        }
        break;
      }
      case "authenticate": {
        startSession();
        break;
      }
      case "session/new": {
        const sid = msg.result?.sessionId;
        if (typeof sid !== "string" || !sid) {
          emitTerminalError(STREAM_FAILURE_CODES.STREAM_PROTOCOL_PARSE_FAILED);
          return;
        }
        sessionId = sid;
        if (setModelViaAcp && typeof model === "string" && model.length > 0) {
          sendRequest("session/set_model", { sessionId, modelId: model });
        } else {
          sendPrompt();
        }
        break;
      }
      case "session/set_model": {
        sendPrompt();
        break;
      }
      case "session/prompt": {
        const stopReason = msg.result?.stopReason;
        if (stopReason === "error" || stopReason === "refusal") {
          vendorFailure = true;
          emitTerminalError(STREAM_FAILURE_CODES.STREAM_VENDOR_ERROR);
          return;
        }
        const fallbackText =
          typeof msg.result?.text === "string" ? msg.result.text : "";
        for (const [toolCallId, state] of toolCallStates) {
          emitBusinessToolEvents(toolCallId, state, true);
        }
        emitCompleted(fallbackText);
        break;
      }
      default:
        break;
    }
  };

  const permissionAllowsBusinessCall = (params) => {
    if (!business || params?.sessionId !== sessionId) return false;
    const requestCall = permissionToolCall(params);
    if (!requestCall) return false;
    const kind = stringValue(requestCall.kind, 64);
    if (kind && kind !== "other" && kind !== "mcp") return false;

    const toolCallId = toolCallIdFrom(requestCall, params);
    const correlated = toolCallId ? toolCallStates.get(toolCallId) : null;
    const merged = correlated ? mergeDefined(correlated, requestCall) : requestCall;
    const identity = extractBusinessToolIdentity(merged);
    return Boolean(
      identity &&
        identity.server === BUSINESS_SERVER_NAME &&
        allowedBusinessTools.has(identity.tool),
    );
  };

  const handleServerRequest = (msg) => {
    if (msg.method === "session/request_permission") {
      const allowBusinessCall = permissionAllowsBusinessCall(msg.params);
      const option =
        allowBusinessCall &&
        Array.isArray(msg.params?.options)
          ? msg.params.options.find((item) => item?.kind === "allow_once")
          : null;
      sendMessage({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          outcome: option
            ? { outcome: "selected", optionId: option.optionId }
            : { outcome: "cancelled" },
        },
      });
      return;
    }
    sendMessage({
      jsonrpc: "2.0",
      id: msg.id,
      error: { code: -32601, message: "unsupported" },
    });
  };

  const handleNotification = (msg) => {
    const isSessionUpdate =
      msg.method === "session/update" ||
      msg.type === "session_update" ||
      msg.type === "sessionUpdate";
    if (!isSessionUpdate) {
      ignoredLineCount += 1;
      return;
    }
    if (
      sessionId &&
      typeof msg.params?.sessionId === "string" &&
      msg.params.sessionId !== sessionId
    ) {
      ignoredLineCount += 1;
      return;
    }
    const update = msg.params?.update || msg.update || null;
    const kind = update?.sessionUpdate || update?.type;
    if (kind === "agent_message_chunk") {
      const content = update.content;
      const text =
        typeof content?.text === "string"
          ? content.text
          : Array.isArray(content)
            ? content
                .filter((c) => c && typeof c.text === "string")
                .map((c) => c.text)
                .join("")
            : typeof update.text === "string"
              ? update.text
              : null;
      if (text) {
        deltaText += text;
        queueEvent({ type: "text-delta", delta: text });
      }
      return;
    }
    if (kind === "tool_call" || kind === "tool_call_update") {
      rememberToolUpdate(update);
      return;
    }
    if (kind === "error") {
      vendorFailure = true;
      emitTerminalError(STREAM_FAILURE_CODES.STREAM_VENDOR_ERROR);
      return;
    }
    ignoredLineCount += 1;
  };

  const handleLine = (rawLine) => {
    const line = rawLine.trim();
    if (!line) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      malformedLineCount += 1;
      return;
    }
    if (!msg || typeof msg !== "object") {
      malformedLineCount += 1;
      return;
    }
    if (
      msg.id !== undefined &&
      (msg.result !== undefined || msg.error !== undefined)
    ) {
      handleResponse(msg);
      return;
    }
    if (msg.id !== undefined && typeof msg.method === "string") {
      handleServerRequest(msg);
      return;
    }
    if (typeof msg.method === "string" || typeof msg.type === "string") {
      handleNotification(msg);
      return;
    }
    ignoredLineCount += 1;
  };

  // A malformed business descriptor or missing Vocatrya turn identity is a
  // boundary failure, not a silent text-only turn. No initialize handshake is
  // ever sent in either case.
  if (nativeBusinessMcp && (!business || !businessContext)) {
    terminalEmitted = true;
    queueEvent({ type: "error", code: "PERMISSION_BOUNDARY_NOT_READY" });
  }

  return {
    attachStdin(stream) {
      stdin = stream;
      if (terminalEmitted) {
        endStdin();
        return;
      }
      sendRequest("initialize", {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        clientInfo: {
          name: "vocatrya",
          version: CLIENT_INFO_VERSION,
        },
      });
    },
    push(chunk) {
      lineBuf += typeof chunk === "string" ? chunk : decoder.write(chunk);
      let nl;
      while ((nl = lineBuf.indexOf("\n")) >= 0) {
        const line = lineBuf.slice(0, nl);
        lineBuf = lineBuf.slice(nl + 1);
        handleLine(line);
      }
      return drain();
    },
    finish() {
      lineBuf += decoder.end();
      if (lineBuf.trim()) handleLine(lineBuf);
      lineBuf = "";
      if (!terminalEmitted) {
        terminalEmitted = true;
        queueEvent({
          type: "error",
          code: vendorFailure
            ? STREAM_FAILURE_CODES.STREAM_VENDOR_ERROR
            : STREAM_FAILURE_CODES.STREAM_PROTOCOL_PARSE_FAILED,
        });
      }
      return drain();
    },
    stats() {
      return { malformedLineCount, ignoredLineCount };
    },
  };
}

module.exports = {
  ACP_MCP_HTTP_UNSUPPORTED,
  BUSINESS_SERVER_NAME,
  createAcpTurnStreamParser,
  extractBusinessToolIdentity,
};
