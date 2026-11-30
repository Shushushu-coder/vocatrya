// Streaming validation layer — provider-neutral machinery for consuming
// incremental assistant text out of the managed one-shot runtimes.
//
// Every vendor stream is normalized into the internal event model:
//   { type: "text-delta", delta: string }  — ordered assistant content
//   { type: "completed", text?: string }   — vendor terminal event (text
//                                            is the canonical final answer
//                                            when the protocol carries one)
//   { type: "error", code: string }        — stable failure classification
//
// Nothing here spawns processes or knows about connections — adapters wire
// a parser to the locked-down streaming invocation; connection-service
// drives it through RuntimeCommandRunner's stdout observer.
//
// Rules enforced by these helpers:
// - NDJSON is decoded through an incremental UTF-8 StringDecoder and a
//   line buffer — one stdout chunk is never assumed to be one event, and a
//   multi-byte sequence split across chunks is never corrupted.
// - Malformed or unknown vendor lines are counted and ignored — they never
//   emit content and never leak raw prompt/output into events.
// - Cumulative-snapshot transports (opencode part.text) are diffed only
//   while each snapshot is a strict prefix-extension of the previous one;
//   a rewrite is STREAM_COMPLETION_INCONSISTENT, never a guessed diff.
// - Protocol drivers (codex app-server JSON-RPC) reconcile the delta
//   channel against each completed item's canonical text; any mismatch is
//   STREAM_COMPLETION_INCONSISTENT.
const { StringDecoder } = require("node:string_decoder");

// The version Vocatrya reports about itself to ACP peers (clientInfo). The
// bundled package.json is the only application version source in this
// process — packaged or dev it always equals what About shows, and it can
// never drift because it is the same file electron-builder reads.
const CLIENT_INFO_VERSION = require("../../../package.json").version;

const STREAM_FAILURE_CODES = Object.freeze({
  // No consumable assistant-text delta was ever observed.
  NO_REAL_TEXT_DELTA: "NO_REAL_TEXT_DELTA",
  // The runtime has no usable streaming mechanism.
  STREAM_PROTOCOL_UNSUPPORTED: "STREAM_PROTOCOL_UNSUPPORTED",
  // The vendor stream could not be parsed into the event model.
  STREAM_PROTOCOL_PARSE_FAILED: "STREAM_PROTOCOL_PARSE_FAILED",
  // The runtime did not terminate on abort.
  STREAM_ABORT_FAILED: "STREAM_ABORT_FAILED",
  // Delta reconstruction disagreed with the canonical final text.
  STREAM_COMPLETION_INCONSISTENT: "STREAM_COMPLETION_INCONSISTENT",
  // The vendor stream itself reported an error event.
  STREAM_VENDOR_ERROR: "STREAM_VENDOR_ERROR",
});

// Terminal state for an aborted run — deliberately NOT the generic
// AI_EXECUTION_FAILED bucket so callers can distinguish a cancellation.
const STREAM_ABORTED_CODE = "ABORTED";

function textDelta(delta) {
  return { type: "text-delta", delta };
}
function completed(text) {
  const event = { type: "completed" };
  if (typeof text === "string") event.text = text;
  return event;
}
function errorEvent(code) {
  return { type: "error", code };
}

const ANSI_PATTERN = new RegExp(
  [
    "\\x1b\\[[0-9;?]*[A-Za-z]",
    "\\x1b\\][^\\x07\\x1b]*(?:\\x07|\\x1b\\\\)",
    "\\x1b\\([0-9A-Z]",
    "\\x1b.",
  ].join("|"),
  "g",
);

// ---------------------------------------------------------------------------
// Incremental NDJSON parser. mapEvent(parsed) → event | event[] | null; a
// null return marks the line ignored (progress/usage/system noise). The
// parser owns the UTF-8 decoder + line buffer and per-line statistics.
// finishEvent() produces the terminal completed event when the protocol
// did not already emit one.
// ---------------------------------------------------------------------------
function createNdjsonStreamParser({ mapEvent, finishEvent }) {
  const decoder = new StringDecoder("utf8");
  let buffer = "";
  let vendorEventCount = 0;
  let malformedLineCount = 0;
  let ignoredLineCount = 0;
  let finished = false;

  function handleLine(rawLine) {
    const line = rawLine.trim();
    if (!line) return [];
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      // A non-JSON line is noise, not content — counted, never emitted.
      malformedLineCount += 1;
      return [];
    }
    vendorEventCount += 1;
    const mapped = mapEvent(parsed);
    if (!mapped) {
      ignoredLineCount += 1;
      return [];
    }
    return Array.isArray(mapped) ? mapped : [mapped];
  }

  return {
    push(chunk) {
      if (finished) return [];
      // Buffer/TypedArray chunks decode incrementally; anything else is a
      // string already. (typeof, not instanceof — test realms differ.)
      buffer +=
        typeof chunk === "string" ? chunk : decoder.write(chunk);
      const events = [];
      let index;
      while ((index = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        events.push(...handleLine(line));
      }
      return events;
    },
    // Flushes the decoder + any trailing unterminated line, then emits the
    // parser's terminal completed event (when the protocol didn't already).
    finish() {
      if (finished) return [];
      finished = true;
      buffer += decoder.end();
      const events = [];
      if (buffer.trim()) events.push(...handleLine(buffer));
      buffer = "";
      const terminal =
        typeof finishEvent === "function" ? finishEvent() : completed();
      if (terminal) events.push(terminal);
      return events;
    },
    stats() {
      return { vendorEventCount, malformedLineCount, ignoredLineCount };
    },
  };
}

// Prefix-extension differ for cumulative-snapshot transports. Returns
// {delta} while every snapshot strictly extends the previous one; a
// rewrite/shrink yields {inconsistent:true} — never a guessed diff.
function createCumulativeDiffer() {
  let snapshot = "";
  let inconsistent = false;
  return {
    push(next) {
      if (typeof next !== "string" || inconsistent) {
        return { inconsistent: true };
      }
      if (!next.startsWith(snapshot)) {
        inconsistent = true;
        return { inconsistent: true };
      }
      const delta = next.slice(snapshot.length);
      snapshot = next;
      return { delta };
    },
    snapshot() {
      return snapshot;
    },
    isInconsistent() {
      return inconsistent;
    },
  };
}

// ---------------------------------------------------------------------------
// Plain-stdout parser (devin -p): the transport carries raw assistant text
// — every decoded chunk that survives ANSI-stripping is a text-delta. The
// canonical answer is the delta concatenation itself; there is no separate
// vendor envelope.
// ---------------------------------------------------------------------------
function createPlainTextStreamParser() {
  const decoder = new StringDecoder("utf8");
  let accumulated = "";
  let finished = false;
  return {
    push(chunk) {
      if (finished) return [];
      const text =
        typeof chunk === "string" ? chunk : decoder.write(chunk);
      const clean = text.replace(ANSI_PATTERN, "");
      if (!clean) return [];
      accumulated += clean;
      return [textDelta(clean)];
    },
    finish() {
      if (finished) return [];
      finished = true;
      const tail = decoder.end().replace(ANSI_PATTERN, "");
      const events = [];
      if (tail) {
        accumulated += tail;
        events.push(textDelta(tail));
      }
      events.push(completed(accumulated));
      return events;
    },
    stats() {
      return {
        vendorEventCount: 0,
        malformedLineCount: 0,
        ignoredLineCount: 0,
      };
    },
  };
}

// ---------------------------------------------------------------------------
// Vendor event mappers. Each maps one parsed NDJSON event to normalized
// events (or null to ignore). State is carried in closures so a mapper is
// single-use per run.
// ---------------------------------------------------------------------------

// OpenCode `run --format json`: {type:"text", part:{id, text}} carries a
// CUMULATIVE part snapshot per part id — prefix-diffed into deltas.
// step_start/step_finish/tool events are progress, never content.
function createOpencodeEventMapper() {
  const differs = new Map(); // partId -> differ
  const partOrder = [];
  let inconsistent = false;
  let sawError = false;

  function canonicalText() {
    return partOrder.map((id) => differs.get(id).snapshot()).join("");
  }

  return {
    mapEvent(event) {
      if (!event || typeof event !== "object") return null;
      if (event.type === "error" || event.is_error === true) {
        sawError = true;
        return errorEvent(STREAM_FAILURE_CODES.STREAM_VENDOR_ERROR);
      }
      if (
        event.type === "text" &&
        event.part &&
        event.part.type === "text"
      ) {
        const id = typeof event.part.id === "string" ? event.part.id : "";
        const text = event.part.text;
        if (typeof text !== "string") return null;
        if (!differs.has(id)) {
          differs.set(id, createCumulativeDiffer());
          partOrder.push(id);
        }
        const diff = differs.get(id).push(text);
        if (diff.inconsistent) {
          inconsistent = true;
          return errorEvent(
            STREAM_FAILURE_CODES.STREAM_COMPLETION_INCONSISTENT,
          );
        }
        return diff.delta ? [textDelta(diff.delta)] : [];
      }
      return null;
    },
    finishEvent() {
      if (inconsistent || sawError) return null;
      return completed(canonicalText());
    },
  };
}

// Anthropic Messages / Claude stream-json shape — covers
// `claude -p --output-format stream-json --verbose --include-partial-messages`
// and `grok -p --output-format streaming-messages-json
// --include-partial-messages`. Recognizes:
//   stream_event{event:{content_block_delta|message_stop}}
//   bare content_block_delta / message_stop (unwrapped Anthropic wire)
//   assistant{message:{id, content:[{type:"text", text}]}} snapshots
//   result{result, is_error} terminal envelope
// Assistant snapshots are only diffed when no delta events were seen for
// the run — snapshot and delta channels carry the same text and must
// never double-count.
function createAnthropicEventMapper() {
  const messageDiffers = new Map(); // message id -> differ
  const messageOrder = [];
  let sawDeltas = false;
  let deltaText = "";
  let resultText = null;
  let sawCompleted = false;
  let sawError = false;
  let inconsistent = false;

  function extractDeltaText(inner) {
    const delta = inner?.delta;
    if (!delta || typeof delta !== "object") return null;
    if (delta.type === "text_delta" && typeof delta.text === "string") {
      return delta.text;
    }
    return null;
  }

  function mapAssistantMessage(message) {
    if (!message || typeof message !== "object") return null;
    const id = typeof message.id === "string" ? message.id : "";
    const content = Array.isArray(message.content) ? message.content : [];
    const text = content
      .filter((block) => block && block.type === "text")
      .map((block) => (typeof block.text === "string" ? block.text : ""))
      .join("");
    if (sawDeltas) return null; // the delta channel already covered it
    if (!messageDiffers.has(id)) {
      messageDiffers.set(id, createCumulativeDiffer());
      messageOrder.push(id);
    }
    const diff = messageDiffers.get(id).push(text);
    if (diff.inconsistent) {
      inconsistent = true;
      return errorEvent(STREAM_FAILURE_CODES.STREAM_COMPLETION_INCONSISTENT);
    }
    return diff.delta ? [textDelta(diff.delta)] : [];
  }

  function canonicalText() {
    if (typeof resultText === "string") return resultText;
    if (sawDeltas) return deltaText;
    return messageOrder.map((id) => messageDiffers.get(id).snapshot()).join("");
  }

  return {
    mapEvent(event) {
      if (!event || typeof event !== "object") return null;
      if (event.is_error === true || event.type === "error") {
        sawError = true;
        return errorEvent(STREAM_FAILURE_CODES.STREAM_VENDOR_ERROR);
      }
      if (event.type === "assistant") {
        return mapAssistantMessage(event.message);
      }
      if (event.type === "result") {
        if (typeof event.result === "string") resultText = event.result;
        sawCompleted = true;
        return completed(canonicalText());
      }
      // Unwrap the stream_event envelope when present.
      const inner =
        event.type === "stream_event" &&
        event.event &&
        typeof event.event === "object"
          ? event.event
          : event;
      if (inner.type === "content_block_delta") {
        const text = extractDeltaText(inner);
        if (text == null) return null;
        sawDeltas = true;
        deltaText += text;
        return text ? [textDelta(text)] : [];
      }
      if (inner.type === "message_stop") {
        sawCompleted = true;
        return completed(canonicalText());
      }
      return null;
    },
    finishEvent() {
      if (inconsistent || sawError) return null;
      if (sawCompleted) return null;
      return completed(canonicalText());
    },
  };
}

// Antigravity `--print= --input-format stream-json --output-format
// stream-json`: stdout is a typed NDJSON event stream
// (init/step_update/result). Only step_update text_delta payloads are
// assistant deltas; init, tool/action progress and usage never become
// content. The terminal result frame carries the canonical response and
// must agree with the reconstructed delta text — edge whitespace alone is
// tolerated because the execution layer already treats trim-only variance
// as the same answer. A missing terminal result is a protocol failure,
// never a truncated answer passed off as complete.
function createAntigravityEventMapper() {
  let deltaText = "";
  let sawResult = false;
  let terminalSettled = false;

  function compatibleWithDeltas(response) {
    return response === deltaText || response.trim() === deltaText.trim();
  }

  function fail(code) {
    terminalSettled = true;
    return errorEvent(code);
  }

  return {
    mapEvent(frame) {
      if (!frame || typeof frame !== "object") return null;
      if (terminalSettled) return null;
      if (frame.is_error === true || frame.event === "error" || frame.type === "error") {
        return fail(STREAM_FAILURE_CODES.STREAM_VENDOR_ERROR);
      }
      const kind = frame.event ?? frame.type;
      if (kind === "step_update") {
        const update =
          frame.step_update && typeof frame.step_update === "object"
            ? frame.step_update
            : frame.stepUpdate && typeof frame.stepUpdate === "object"
              ? frame.stepUpdate
              : null;
        const stepType = update?.step_type ?? update?.stepType;
        if (typeof stepType === "string" && stepType !== "agent_response") {
          return null;
        }
        const text =
          typeof update?.text_delta === "string"
            ? update.text_delta
            : typeof update?.textDelta === "string"
              ? update.textDelta
              : null;
        if (text == null) return null;
        deltaText += text;
        return text ? [textDelta(text)] : [];
      }
      if (kind === "result") {
        const result =
          frame.result && typeof frame.result === "object" ? frame.result : frame;
        const status = typeof result.status === "string" ? result.status : null;
        const errorText =
          typeof result.error_message === "string" && result.error_message
            ? result.error_message
            : typeof result.errorMessage === "string" && result.errorMessage
              ? result.errorMessage
              : typeof result.error === "string" && result.error
                ? result.error
                : typeof result.error?.message === "string"
                  ? result.error.message
                  : null;
        sawResult = true;
        if ((status && status !== "SUCCESS") || result.is_error === true || errorText) {
          return fail(STREAM_FAILURE_CODES.STREAM_VENDOR_ERROR);
        }
        const response =
          typeof result.response === "string"
            ? result.response
            : typeof result.text === "string"
              ? result.text
              : null;
        if (response == null) {
          return fail(STREAM_FAILURE_CODES.STREAM_PROTOCOL_PARSE_FAILED);
        }
        if (!compatibleWithDeltas(response)) {
          return fail(STREAM_FAILURE_CODES.STREAM_COMPLETION_INCONSISTENT);
        }
        terminalSettled = true; // terminal success — no later frame can rewrite it
        return completed(response);
      }
      return null;
    },
    finishEvent() {
      if (terminalSettled) return null;
      if (!sawResult) {
        return errorEvent(STREAM_FAILURE_CODES.STREAM_PROTOCOL_PARSE_FAILED);
      }
      return null;
    },
  };
}

// ACP `session/update` NDJSON (cursor-agent streaming-json; the generic
// Agent Client Protocol notification channel). Only agent_message_chunk
// text content is assistant text — thought chunks, tool calls, plans and
// usage are never content.
function createAcpEventMapper() {
  let deltaText = "";
  let sawError = false;
  return {
    mapEvent(frame) {
      if (!frame || typeof frame !== "object") return null;
      const isSessionUpdate =
        frame.method === "session/update" ||
        frame.type === "session_update" ||
        frame.type === "sessionUpdate";
      const update = frame.params?.update || frame.update || null;
      if (!isSessionUpdate) {
        // Other JSON-RPC traffic (responses, requests) is never content.
        return null;
      }
      const kind = update?.sessionUpdate || update?.type;
      if (kind === "agent_message_chunk") {
        const content = update.content;
        const text =
          typeof content?.text === "string"
            ? content.text
            : typeof update.text === "string"
              ? update.text
              : null;
        if (text == null) return null;
        deltaText += text;
        return text ? [textDelta(text)] : [];
      }
      if (kind === "error" || frame.error) {
        sawError = true;
        return errorEvent(STREAM_FAILURE_CODES.STREAM_VENDOR_ERROR);
      }
      return null;
    },
    finishEvent() {
      if (sawError) return null;
      return completed(deltaText);
    },
  };
}

// ---------------------------------------------------------------------------
// codex app-server (stdio JSON-RPC) — the verified incremental mechanism
// on codex-cli 0.154.0. `codex exec --json` was probed and is NOT a real
// stream (one terminal item.completed snapshot); `codex app-server
// --listen stdio://` emits real `item/agentMessage/delta` notifications —
// model deltas on separate stdout deliveries — before `turn/completed`.
//
// This parser is a stateful protocol driver, not just a line mapper:
// attachStdin() hands it the child's stdin so it can issue the handshake
// (initialize → initialized → thread/start → turn/start) and advance it
// as each response arrives. The one-shot driver closes stdin after the
// terminal notification so the server exits on EOF.
//
// persistent:true keeps stdin open after initialize. Each Vocatrya turn
// calls startTurn(), which opens a new Codex thread. The process/session
// framing stays here; per-turn buffers are reset by startTurn() and
// cleared when the turn terminates. A clean turn/completed failure is not
// fatal. A missing thread id, a reconciliation mismatch, a write failure,
// or EOF mid-turn marks the session fatal so the pool can retire it.
//
// Reconciliation is per-item: concat(deltas[itemId]) must equal that
// agentMessage item's completed text or the run fails
// STREAM_COMPLETION_INCONSISTENT — never ship mismatched text. A stream
// that ends without turn/completed is a protocol failure, never a
// truncated answer passed off as complete.
// ---------------------------------------------------------------------------
function createCodexStreamParser({
  prompt,
  model,
  workingDirectory,
  attachments = [],
  persistent = false,
} = {}) {
  const decoder = new StringDecoder("utf8");
  let lineBuf = "";
  let malformedLineCount = 0;
  let ignoredLineCount = 0;

  // Events produced by mid-push state transitions (handshake steps,
  // terminal events) queue here and drain through the push()/finish()
  // return value — the driver never calls out asynchronously.
  const pendingEvents = [];
  const queueEvent = (event) => pendingEvents.push(event);
  const drain = () => pendingEvents.splice(0, pendingEvents.length);

  let stdin = null;
  let nextRequestId = 1;
  // In-flight requests by id — only the handshake methods are ever issued;
  // anything else on the wire carrying an id is a server→client request
  // and is declined (TEXT_ONLY never grants a channel back into the host).
  const pendingRequests = new Map();
  let terminalEmitted = false;
  let vendorFailure = false;
  let driverFailed = false;
  let sessionReady = false;
  let fatal = false;
  let fatalReason = null;
  let turnActive = !persistent;
  let turnPrompt = prompt;
  let turnModel = model;
  let turnCwd = workingDirectory;
  let turnAttachments = Array.isArray(attachments) ? attachments : [];
  let lastThreadId = null;
  let pendingTurn = false;
  let resolveReady = () => {};
  let rejectReady = () => {};
  const readyPromise = persistent
    ? new Promise((resolve, reject) => {
        resolveReady = resolve;
        rejectReady = reject;
      })
    : Promise.resolve();

  // itemId → concatenated delta text / completed text — the strict
  // per-item reconciliation pair.
  const deltasByItem = new Map();
  const completedByItem = new Map();
  // First-delta arrival order — canonical ordering if a turn ever yields
  // more than one agentMessage item.
  const itemOrder = [];

  const endStdin = () => {
    if (persistent) return;
    try {
      stdin?.end();
    } catch {
      /* pipe already gone */
    }
  };

  const markFatal = (reason) => {
    if (fatal) return;
    fatal = true;
    fatalReason = reason;
    if (!sessionReady) {
      try {
        rejectReady(new Error(reason));
      } catch {
        /* ready waiter already settled */
      }
    }
  };

  const releaseTurn = () => {
    turnActive = false;
    pendingTurn = false;
    turnPrompt = null;
    turnAttachments = [];
  };

  const resetTurnBuffers = () => {
    deltasByItem.clear();
    completedByItem.clear();
    itemOrder.length = 0;
    terminalEmitted = false;
    vendorFailure = false;
    driverFailed = false;
  };

  const sendMessage = (message) => {
    if (!stdin || fatal) return;
    if (!persistent && terminalEmitted) return;
    try {
      stdin.write(JSON.stringify(message) + "\n");
    } catch {
      driverFailed = true;
      markFatal("write");
      if (turnActive && !terminalEmitted) {
        terminalEmitted = true;
        releaseTurn();
        endStdin();
        queueEvent({
          type: "error",
          code: STREAM_FAILURE_CODES.STREAM_PROTOCOL_PARSE_FAILED,
        });
      } else {
        endStdin();
      }
    }
  };

  const sendRequest = (method, params) => {
    const id = nextRequestId++;
    pendingRequests.set(id, method);
    sendMessage({ method, id, params });
  };

  const emitTerminalError = (code, { fatalReason } = {}) => {
    if (terminalEmitted) return;
    terminalEmitted = true;
    if (fatalReason) markFatal(fatalReason);
    releaseTurn();
    endStdin();
    queueEvent({ type: "error", code });
  };

  const emitCompleted = () => {
    if (terminalEmitted) return;
    terminalEmitted = true;
    releaseTurn();
    endStdin();
    // Per-item reconciliation: every completed agentMessage must equal
    // its own delta channel exactly — a partial match means the wire was
    // not faithful and nothing may ship as the answer.
    let canonical = "";
    for (const itemId of itemOrder) {
      const completedText = completedByItem.get(itemId);
      if (completedText === undefined) {
        canonical += deltasByItem.get(itemId) ?? "";
        continue;
      }
      if ((deltasByItem.get(itemId) ?? "") !== completedText) {
        markFatal("protocol");
        queueEvent({
          type: "error",
          code: STREAM_FAILURE_CODES.STREAM_COMPLETION_INCONSISTENT,
        });
        return;
      }
      canonical += completedText;
    }
    // An agentMessage item that completed without a single delta carries
    // no incremental prefix — it still belongs to the answer.
    for (const [itemId, text] of completedByItem) {
      if (!itemOrder.includes(itemId)) canonical += text;
    }
    queueEvent(completed(canonical));
  };

  const issueThreadStart = () => {
    if (fatal) return;
    turnActive = true;
    resetTurnBuffers();
    sendRequest("thread/start", {
      cwd: turnCwd,
      model: turnModel ?? null,
      // Never let the provider silently substitute a model — the
      // business layer pinned this exact model id. Every thread states
      // the sandbox again so a reused process cannot inherit a looser
      // policy from an earlier turn.
      allowProviderModelFallback: false,
      approvalPolicy: "never",
      sandbox: "read-only",
      ephemeral: true,
    });
  };

  const handleResponse = (msg) => {
    const method = pendingRequests.get(msg.id);
    pendingRequests.delete(msg.id);
    if (msg.error !== undefined) {
      vendorFailure = true;
      // initialize never opened a reusable session. A later thread/turn
      // RPC error is a clean terminal turn failure: the framing stayed
      // valid, so a persistent process may be reused.
      emitTerminalError(STREAM_FAILURE_CODES.STREAM_VENDOR_ERROR, {
        fatalReason: method === "initialize" || !method ? "initialize" : null,
      });
      return;
    }
    switch (method) {
      case "initialize":
        sendMessage({ method: "initialized" });
        if (persistent) {
          sessionReady = true;
          resolveReady();
          if (pendingTurn) {
            pendingTurn = false;
            issueThreadStart();
          }
        } else {
          issueThreadStart();
        }
        break;
      case "thread/start": {
        const threadId = msg.result?.thread?.id;
        if (typeof threadId !== "string" || !threadId) {
          emitTerminalError(STREAM_FAILURE_CODES.STREAM_PROTOCOL_PARSE_FAILED, {
            fatalReason: "protocol",
          });
          return;
        }
        lastThreadId = threadId;
        const turnInput = [{ type: "text", text: turnPrompt, text_elements: [] }];
        for (const item of turnAttachments) {
          if (item && item.type === "image" && typeof item.dataUrl === "string") {
            turnInput.push({ type: "image", url: item.dataUrl });
          }
        }
        sendRequest("turn/start", {
          threadId,
          input: turnInput,
          model: turnModel ?? null,
        });
        break;
      }
      default:
        // turn/start — live; deltas arrive as notifications from here.
        break;
    }
  };

  const handleNotification = (msg) => {
    if (persistent && !turnActive) {
      ignoredLineCount += 1;
      return;
    }
    const params = msg.params ?? {};
    switch (msg.method) {
      case "item/agentMessage/delta": {
        const { itemId, delta } = params;
        if (typeof itemId !== "string" || typeof delta !== "string") {
          malformedLineCount += 1;
          return;
        }
        if (!deltasByItem.has(itemId)) itemOrder.push(itemId);
        deltasByItem.set(itemId, (deltasByItem.get(itemId) ?? "") + delta);
        if (delta) queueEvent(textDelta(delta));
        return;
      }
      case "item/completed": {
        const item = params.item;
        if (item && item.type === "agentMessage") {
          completedByItem.set(
            item.id,
            typeof item.text === "string" ? item.text : "",
          );
        }
        return;
      }
      case "turn/started":
        return;
      case "turn/completed": {
        const status = params.turn?.status;
        if (status === "completed") {
          emitCompleted();
        } else {
          // Vocatrya aborts by terminating the child — an interrupted or
          // failed turn we did not ask for is a vendor-side failure.
          vendorFailure = true;
          emitTerminalError(STREAM_FAILURE_CODES.STREAM_VENDOR_ERROR);
        }
        return;
      }
      case "error":
        // willRetry:true marks transport-layer reconnects (the ChatGPT
        // backend falls back from WebSocket to HTTPS across retried
        // requests) — diagnostics, not terminal failures. Non-retry
        // errors are recorded; turn/completed stays the terminal driver.
        if (params.willRetry === true) return;
        vendorFailure = true;
        return;
      default:
        // Diagnostics (thread/status, reasoning deltas, rawResponseItem,
        // warnings, …) never become content.
        ignoredLineCount += 1;
        return;
    }
  };

  const handleLine = (rawLine) => {
    const line = rawLine.trim();
    if (!line) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      // A non-JSON line is noise, not content — counted, never emitted.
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
      sendMessage({
        id: msg.id,
        error: { code: -32601, message: "unsupported" },
      });
      return;
    }
    if (typeof msg.method === "string") {
      handleNotification(msg);
      return;
    }
    ignoredLineCount += 1;
  };

  return {
    // Hands the driver the child's stdin; the handshake starts here.
    attachStdin(stream) {
      stdin = stream;
      sendRequest("initialize", {
        clientInfo: { name: "vocatrya", title: null, version: CLIENT_INFO_VERSION },
        capabilities: { experimentalApi: false, requestAttestation: false },
      });
    },
    push(chunk) {
      lineBuf +=
        typeof chunk === "string" ? chunk : decoder.write(chunk);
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
      if (turnActive && !terminalEmitted) {
        // Ended before turn/completed — a driver write failure, a vendor
        // error with no terminal, or a server that went silent mid-turn.
        // Partial deltas are never shipped as a completed answer.
        // EOF on a persistent session is fatal: the framing is gone.
        if (persistent) markFatal("eof");
        terminalEmitted = true;
        releaseTurn();
        queueEvent({
          type: "error",
          code:
            persistent || !(vendorFailure || driverFailed)
              ? STREAM_FAILURE_CODES.STREAM_PROTOCOL_PARSE_FAILED
              : STREAM_FAILURE_CODES.STREAM_VENDOR_ERROR,
        });
      }
      return drain();
    },
    stats() {
      return { malformedLineCount, ignoredLineCount };
    },
    // Persistent sessions initialize once, then open a fresh Codex thread
    // per Vocatrya turn. One-shot parsers reject this.
    startTurn({ prompt: nextPrompt, model: nextModel, workingDirectory: nextCwd, attachments: nextAttachments } = {}) {
      if (!persistent) {
        throw new Error("startTurn requires a persistent Codex session");
      }
      if (fatal) {
        throw new Error("Codex session is retired");
      }
      if (turnActive) {
        throw new Error("Codex session already has an active turn");
      }
      turnPrompt = nextPrompt;
      turnModel = nextModel;
      turnCwd = nextCwd;
      turnAttachments = Array.isArray(nextAttachments) ? nextAttachments : [];
      lastThreadId = null;
      if (sessionReady) issueThreadStart();
      else pendingTurn = true;
    },
    whenReady() {
      return readyPromise;
    },
    isReady() {
      return sessionReady;
    },
    isFatal() {
      return fatal;
    },
    fatalReason() {
      return fatalReason;
    },
    threadId() {
      return lastThreadId;
    },
    clearTurnSecrets() {
      turnPrompt = null;
      turnAttachments = [];
      lastThreadId = null;
    },
    // Process exit or a pool retire before initialize completes.
    abandon(reason) {
      markFatal(reason || "crash");
    },
  };
}

// Cursor `agent -p --output-format streaming-json` — the documented shape
// is "one ACP session update per line"; Claude-style envelopes are
// tolerated too. Both mappers share one decoded event stream: an event is
// tried against the ACP mapping first, then the Anthropic mapping.
function createCursorEventMapper() {
  const acp = createAcpEventMapper();
  const anthropic = createAnthropicEventMapper();
  let acpSawContent = false;
  return {
    mapEvent(event) {
      if (!event || typeof event !== "object") return null;
      const isAcpFrame =
        event.method === "session/update" ||
        event.type === "session_update" ||
        event.type === "sessionUpdate" ||
        (event.params && event.params.update);
      if (isAcpFrame) {
        const mapped = acp.mapEvent(event);
        if (
          Array.isArray(mapped)
            ? mapped.some((e) => e.type === "text-delta")
            : mapped?.type === "text-delta"
        ) {
          acpSawContent = true;
        }
        return mapped;
      }
      // Never feed ACP-shaped frames into the Anthropic mapper — and once
      // ACP content has been seen, an unrecognized frame stays ignored.
      if (acpSawContent) return null;
      return anthropic.mapEvent(event);
    },
    finishEvent() {
      if (acpSawContent) return acp.finishEvent();
      return anthropic.finishEvent();
    },
  };
}

// Parser factories — one per vendor mechanism the adapters wire up.
function createOpencodeStreamParser() {
  const mapper = createOpencodeEventMapper();
  return createNdjsonStreamParser({
    mapEvent: mapper.mapEvent,
    finishEvent: mapper.finishEvent,
  });
}
function createAnthropicStreamParser() {
  const mapper = createAnthropicEventMapper();
  return createNdjsonStreamParser({
    mapEvent: mapper.mapEvent,
    finishEvent: mapper.finishEvent,
  });
}
function createAntigravityStreamParser() {
  const mapper = createAntigravityEventMapper();
  return createNdjsonStreamParser({
    mapEvent: mapper.mapEvent,
    finishEvent: mapper.finishEvent,
  });
}
function createAcpStreamParser() {
  const mapper = createAcpEventMapper();
  return createNdjsonStreamParser({
    mapEvent: mapper.mapEvent,
    finishEvent: mapper.finishEvent,
  });
}
// createCodexStreamParser is defined with the app-server driver above —
// its signature ({prompt, model, workingDirectory}) carries the turn the
// JSON-RPC handshake must start.
function createCursorStreamParser() {
  const mapper = createCursorEventMapper();
  return createNdjsonStreamParser({
    mapEvent: mapper.mapEvent,
    finishEvent: mapper.finishEvent,
  });
}

module.exports = {
  STREAM_ABORTED_CODE,
  STREAM_FAILURE_CODES,
  createAcpStreamParser,
  createAnthropicStreamParser,
  createAntigravityStreamParser,
  createCodexStreamParser,
  createCumulativeDiffer,
  createCursorStreamParser,
  createNdjsonStreamParser,
  createOpencodeStreamParser,
  createPlainTextStreamParser,
};
