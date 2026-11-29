// Devin capability self-check wrapper — kept as a thin compatibility facade
// over runtime-capability-probe.js so existing callers and unit tests keep
// working unchanged.
const { createPlainTextStreamParser } = require("./streaming");
const {
  RUNTIME_PROBE_TIMEOUT_MS,
  evaluateStreamingProbeEvents,
  runRuntimeCapabilityProbe,
} = require("./runtime-capability-probe");

const DEVIN_PROBE_TIMEOUT_MS = RUNTIME_PROBE_TIMEOUT_MS;

function evaluateDevinProbe({ chunks, exitCode }) {
  const parser = createPlainTextStreamParser();
  const events = [];
  for (const chunk of chunks) events.push(...parser.push(chunk));
  events.push(...parser.finish());
  return evaluateStreamingProbeEvents({
    events,
    exitCode,
    checkStructured: true,
  });
}

async function runDevinCapabilityProbe(args) {
  return runRuntimeCapabilityProbe({
    ...args,
    dimension: "streaming",
  });
}

module.exports = {
  DEVIN_PROBE_TIMEOUT_MS,
  evaluateDevinProbe,
  runDevinCapabilityProbe,
};
