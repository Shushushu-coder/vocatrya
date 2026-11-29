// Generic per-version runtime capability self-check (streaming + structured),
// run ONCE per installed build and cached by runtime-capability-cache.js.
//
// Works for every ACCOUNT_LOGIN runtime whose adapter exposes the standard
// streaming and/or structured invocation hooks (Codex, Devin, Grok, Claude,
// Cursor, OpenCode):
// - PROMPT_AND_VALIDATE runtimes (no buildStructuredInvocation — Devin,
//   Cursor, OpenCode): one minimal streaming call tests BOTH streaming (via
//   the adapter's production createStreamParser) and structured JSON output
//   ({probe, ok:true}) simultaneously.
// - NATIVE_JSON_SCHEMA runtimes (buildStructuredInvocation — Codex, Grok,
//   Claude): streaming is probed through buildStreamingInvocation +
//   createStreamParser (including stdio-protocol attachStdin for Codex
//   app-server); structured is probed through buildStructuredInvocation +
//   extractText with a tiny schema. Each dimension is probed on demand so
//   plain chat never pays for an unused structured probe.
//
// Verdicts:
// - PASS: the CLI exited 0 and satisfied the production parser / JSON contract.
// - FAIL: the CLI ran cleanly (exit 0) and violated the contract (empty
//   output, inconsistent deltas, invalid JSON / wrong probe fields).
// - UNVERIFIED: inconclusive (timeout, spawn error, non-zero exit with no
//   content / vendor error — usually auth, network, quota, or model issue).
//   Expires after UNVERIFIED_TTL_MS so login or network recovery retries.
// - null: caller aborted — nothing is cached.
const CAPABILITY_PROBE_TOKEN = "VOCATRYA_CAPABILITY_PROBE";
const CAPABILITY_PROBE_PROMPT = `Reply with ONLY this exact JSON object and no other text or code fences: {"probe":"${CAPABILITY_PROBE_TOKEN}","ok":true}`;
const CAPABILITY_PROBE_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  required: ["probe", "ok"],
  properties: {
    probe: { type: "string" },
    ok: { type: "boolean" },
  },
});

const RUNTIME_PROBE_TIMEOUT_MS = 45 * 1000;

function extractJsonObject(text) {
  const trimmed = String(text || "").trim();
  if (!trimmed) return null;
  const candidates = [trimmed];
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start >= 0 && end > start) candidates.push(trimmed.slice(start, end + 1));
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed;
      }
    } catch {
      // try next candidate
    }
  }
  return null;
}

function matchesProbeObject(json) {
  return (
    json !== null &&
    json.probe === CAPABILITY_PROBE_TOKEN &&
    json.ok === true
  );
}

// Pure verdict evaluator for normalized stream events produced by any
// adapter's production createStreamParser().
function evaluateStreamingProbeEvents({
  events,
  exitCode,
  checkStructured = false,
}) {
  const list = Array.isArray(events) ? events : [];
  const deltas = list.filter(
    (e) => e && e.type === "text-delta" && typeof e.delta === "string" && e.delta.length > 0,
  );
  const completed = list.find((e) => e && e.type === "completed");
  const errorEvents = list.filter((e) => e && e.type === "error");
  const joined = deltas.map((e) => e.delta).join("");
  const completedText =
    typeof completed?.text === "string" ? completed.text : null;

  // Non-zero exit with no assistant text delivered (or vendor error frame)
  // is usually auth/network/quota/model trouble rather than a permanent
  // protocol break: inconclusive, never a sticky hard FAIL.
  if (exitCode !== 0 && joined.trim().length === 0) {
    return checkStructured
      ? { streaming: "UNVERIFIED", structured: "UNVERIFIED" }
      : { streaming: "UNVERIFIED" };
  }
  if (
    errorEvents.length > 0 &&
    joined.trim().length === 0 &&
    errorEvents.every((e) => e.code === "STREAM_VENDOR_ERROR")
  ) {
    return checkStructured
      ? { streaming: "UNVERIFIED", structured: "UNVERIFIED" }
      : { streaming: "UNVERIFIED" };
  }

  const streamingOk =
    exitCode === 0 &&
    errorEvents.length === 0 &&
    deltas.length > 0 &&
    completedText !== null &&
    completedText.trim().length > 0 &&
    completedText.trim() === joined.trim();

  if (!checkStructured) {
    return { streaming: streamingOk ? "PASS" : "FAIL" };
  }
  const json = extractJsonObject(joined);
  const structuredOk =
    exitCode === 0 &&
    errorEvents.length === 0 &&
    matchesProbeObject(json);
  return {
    streaming: streamingOk ? "PASS" : "FAIL",
    structured: structuredOk ? "PASS" : "FAIL",
  };
}

// Pure verdict evaluator for a native structured-output invocation
// (`codex --output-schema`, `grok --json-schema`, `claude --json-schema`).
function evaluateStructuredProbeText({ text, exitCode, reportedError = false }) {
  const trimmed = String(text || "").trim();
  if (exitCode !== 0 && (!trimmed || reportedError)) {
    return { structured: "UNVERIFIED" };
  }
  if (reportedError && !trimmed) {
    return { structured: "UNVERIFIED" };
  }
  const json = extractJsonObject(trimmed);
  const structuredOk =
    exitCode === 0 && !reportedError && matchesProbeObject(json);
  return { structured: structuredOk ? "PASS" : "FAIL" };
}

async function runStreamingProbe({
  adapter,
  runner,
  executablePath,
  profileDir,
  baseEnv,
  workingDirectory,
  model,
  signal,
  timeoutMs,
  checkStructured,
}) {
  const invocationArgs = {
    executablePath,
    profileDir,
    baseEnv,
    workingDirectory,
    model,
    prompt: CAPABILITY_PROBE_PROMPT,
  };
  const invocation =
    typeof adapter.buildCapabilityProbeInvocation === "function"
      ? adapter.buildCapabilityProbeInvocation(invocationArgs)
      : adapter.buildStreamingInvocation(invocationArgs);
  const parser = adapter.createStreamParser({
    prompt: CAPABILITY_PROBE_PROMPT,
    model,
    workingDirectory,
  });
  const events = [];
  let sawStdout = false;
  let result;
  try {
    result = await runner({
      ...invocation,
      timeoutMs,
      signal,
      binaryStdout: true,
      ...(typeof parser.attachStdin === "function"
        ? { onStdinReady: (stdin) => parser.attachStdin(stdin) }
        : {}),
      onStdout: (chunk) => {
        sawStdout = true;
        for (const ev of parser.push(chunk)) events.push(ev);
      },
    });
  } catch {
    return checkStructured
      ? { streaming: "UNVERIFIED", structured: "UNVERIFIED" }
      : { streaming: "UNVERIFIED" };
  }
  if (result?.aborted || signal?.aborted) return null;
  if (!result || result.timedOut || result.error) {
    return checkStructured
      ? { streaming: "UNVERIFIED", structured: "UNVERIFIED" }
      : { streaming: "UNVERIFIED" };
  }
  // Some unit-test mocks resolve `{ stdout }` without calling `onStdout`.
  if (!sawStdout && typeof result.stdout === "string" && result.stdout.length > 0) {
    for (const ev of parser.push(Buffer.from(result.stdout, "utf8"))) {
      events.push(ev);
    }
  }
  for (const ev of parser.finish()) events.push(ev);
  return evaluateStreamingProbeEvents({
    events,
    exitCode: result.exitCode,
    checkStructured,
  });
}

async function runStructuredProbe({
  adapter,
  runner,
  executablePath,
  profileDir,
  baseEnv,
  workingDirectory,
  model,
  signal,
  timeoutMs,
}) {
  let invocation;
  try {
    invocation = adapter.buildStructuredInvocation({
      executablePath,
      profileDir,
      baseEnv,
      workingDirectory,
      model,
      prompt: CAPABILITY_PROBE_PROMPT,
      schema: CAPABILITY_PROBE_SCHEMA,
      schemaName: "vocatrya_capability_probe",
    });
  } catch {
    return { structured: "FAIL" };
  }
  let result;
  try {
    result = await runner({
      ...invocation,
      timeoutMs,
      signal,
    });
  } catch {
    return { structured: "UNVERIFIED" };
  }
  if (result?.aborted || signal?.aborted) return null;
  if (!result || result.timedOut || result.error) {
    return { structured: "UNVERIFIED" };
  }
  const extracted =
    typeof adapter.extractText === "function"
      ? adapter.extractText({ result, workDir: workingDirectory })
      : { text: String(result.stdout || "").trim(), reportedError: false };
  return evaluateStructuredProbeText({
    text: extracted?.text ?? "",
    exitCode: result.exitCode,
    reportedError: Boolean(extracted?.reportedError),
  });
}

// Returns a partial or full verdicts map (`{ streaming?, structured? }`),
// or null when cancelled by the caller's AbortSignal.
async function runRuntimeCapabilityProbe({
  adapter,
  dimension,
  runner,
  executablePath,
  profileDir,
  baseEnv,
  workingDirectory,
  model,
  signal,
  timeoutMs = RUNTIME_PROBE_TIMEOUT_MS,
}) {
  const hasNativeStructured =
    typeof adapter.buildStructuredInvocation === "function";
  if (dimension === "structured" && hasNativeStructured) {
    return runStructuredProbe({
      adapter,
      runner,
      executablePath,
      profileDir,
      baseEnv,
      workingDirectory,
      model,
      signal,
      timeoutMs,
    });
  }
  return runStreamingProbe({
    adapter,
    runner,
    executablePath,
    profileDir,
    baseEnv,
    workingDirectory,
    model,
    signal,
    timeoutMs,
    checkStructured: !hasNativeStructured,
  });
}

module.exports = {
  CAPABILITY_PROBE_PROMPT,
  CAPABILITY_PROBE_SCHEMA,
  CAPABILITY_PROBE_TOKEN,
  RUNTIME_PROBE_TIMEOUT_MS,
  evaluateStreamingProbeEvents,
  evaluateStructuredProbeText,
  extractJsonObject,
  runRuntimeCapabilityProbe,
};
