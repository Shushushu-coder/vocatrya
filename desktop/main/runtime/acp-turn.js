// Shared Agent Client Protocol (ACP) single-turn JSON-RPC stdio driver.
//
// Powers multimodal (image / audio / embedded-resource) turns across every
// ACP-capable desktop CLI runtime: Devin (`devin acp`), Cursor (`agent acp`),
// Grok (`grok agent stdio`), and Antigravity (`agy acp`).
//
// Protocol lifecycle:
//   1. initialize (clientCapabilities: fs disabled, terminal disabled)
//   2. optional authenticate(authMethodId) when adapter requires it
//   3. session/new({ cwd: workingDirectory, mcpServers: [] })
//   4. optional session/set_model({ sessionId, modelId }) when adapter requests it
//   5. session/prompt({ sessionId, prompt: buildAcpPromptBlocks(...) })
//   6. stream session/update (agent_message_chunk → text-delta)
//   7. on session/prompt result → completed(accumulatedText), close stdin
//
// Security boundary:
// - Advertises fs.readTextFile=false, fs.writeTextFile=false, terminal=false.
// - Rejects any server→client tool/permission request (cancels
//   session/request_permission, returns -32601 on everything else).
const { StringDecoder } = require("node:string_decoder");
const { STREAM_FAILURE_CODES } = require("./streaming");
const { buildAcpPromptBlocks } = require("./media-input");

const CLIENT_INFO_VERSION = require("../../../package.json").version;

function createAcpTurnStreamParser({
  prompt,
  model,
  workingDirectory,
  attachments = [],
  authMethodId = null,
  setModelViaAcp = false,
} = {}) {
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
      mcpServers: [],
    });
  };

  const sendPrompt = () => {
    const blocks = buildAcpPromptBlocks(prompt, attachments, promptCapabilities);
    sendRequest("session/prompt", {
      sessionId,
      prompt: blocks,
    });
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
      if (method === "session/set_model") {
        sendPrompt();
        return;
      }
      vendorFailure = true;
      emitTerminalError(STREAM_FAILURE_CODES.STREAM_VENDOR_ERROR);
      return;
    }

    switch (method) {
      case "initialize": {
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
        emitCompleted(fallbackText);
        break;
      }
      default:
        break;
    }
  };

  const handleServerRequest = (msg) => {
    // Never grant host filesystem, terminal, or tool permissions during a
    // TEXT_ONLY / app-orchestrated inference turn.
    if (msg.method === "session/request_permission") {
      sendMessage({
        jsonrpc: "2.0",
        id: msg.id,
        result: { outcome: { outcome: "cancelled" } },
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

  return {
    attachStdin(stream) {
      stdin = stream;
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
  createAcpTurnStreamParser,
};
