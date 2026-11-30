import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import cacheModule from "./runtime-capability-cache.js";
import probeModule from "./devin-capability-probe.js";
import genericProbeModule from "./runtime-capability-probe.js";
import antigravityModule from "./antigravity.js";

const { createCapabilityCache } = cacheModule;
const { evaluateDevinProbe } = probeModule;
const { runRuntimeCapabilityProbe } = genericProbeModule;
const { antigravityAdapter } = antigravityModule;
const K = "DEVIN_RUNTIME";

describe("runtime capability cache", () => {
  it("seeds PASS and treats unknown versions as unjudged", () => {
    const c = createCapabilityCache({});
    expect(c.verdict(K, "3000.10.31", "streaming")).toBe("PASS");
    expect(c.verdict(K, "3000.10.31", "structured")).toBe("PASS");
    expect(c.verdict(K, "3000.14.30821", "structured")).toBeNull();
    expect(c.verdict(K, "9.9.9", "streaming")).toBeNull();
  });

  it("probes an unknown version once, shares concurrent callers, caches", async () => {
    const c = createCapabilityCache({});
    const probe = vi.fn(async () => ({ streaming: "PASS", structured: "PASS" }));
    const [a, b] = await Promise.all([
      c.ensure(K, "9.9.9", "streaming", probe),
      c.ensure(K, "9.9.9", "structured", probe),
    ]);
    expect([a, b]).toEqual(["PASS", "PASS"]);
    await c.ensure(K, "9.9.9", "streaming", probe);
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it("caches FAIL/UNVERIFIED in memory; a cancelled probe caches nothing", async () => {
    const c = createCapabilityCache({});
    expect(await c.ensure(K, "1", "streaming", async () => ({ streaming: "FAIL", structured: "FAIL" }))).toBe("FAIL");
    expect(await c.ensure(K, "2", "streaming", async () => { throw new Error("x"); })).toBe("UNVERIFIED");
    expect(await c.ensure(K, "3", "streaming", async () => null)).toBe("UNVERIFIED");
    expect(c.verdict(K, "3", "streaming")).toBeNull();
  });

  it("persists PASS only; restart retries FAIL; clear forgets", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "capcache-"));
    const filePath = path.join(dir, "runtime-capabilities.json");
    const c = createCapabilityCache({ filePath });
    await c.ensure(K, "5.0", "streaming", async () => ({ streaming: "PASS", structured: "FAIL" }));
    const disk = JSON.parse(fs.readFileSync(filePath, "utf8"));
    expect(disk[K]["5.0"]).toMatchObject({ streaming: "PASS", structured: "FAIL" });
    const again = createCapabilityCache({ filePath });
    expect(again.verdict(K, "5.0", "streaming")).toBe("PASS");
    expect(again.verdict(K, "5.0", "structured")).toBeNull();
    again.clear(K);
    expect(again.verdict(K, "3000.10.31", "streaming")).toBeNull();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("overlay: unjudged allows attempt, FAIL rebinds so version checks refuse", async () => {
    const c = createCapabilityCache({});
    const base = {
      backendKind: K,
      execution: { streamingVerifiedRuntimeVersion: [] },
      structuredOutput: { verifiedRuntimeVersion: "3000.10.31" },
    };
    const pending = c.overlayDescriptor(base, "7.0");
    expect(pending.execution.streamingVerifiedRuntimeVersion).toBe("7.0");
    expect(pending.capabilityProbe.structured).toBe("PENDING");
    await c.ensure(K, "7.0", "streaming", async () => ({ streaming: "FAIL", structured: "FAIL" }));
    const failed = c.overlayDescriptor(base, "7.0");
    expect(failed.execution.streamingVerifiedRuntimeVersion).not.toContain("7.0");
    expect(failed.structuredOutput.verifiedRuntimeVersion).not.toBe("7.0");
    expect(failed.capabilityProbe.structured).toBe("FAIL");
  });

  it("a structured probe never downgrades a seeded streaming PASS", async () => {
    const c = createCapabilityCache({});
    const v = "3000.14.30821";
    const verdict = await c.ensure(K, v, "structured", async () => ({
      streaming: "UNVERIFIED",
      structured: "UNVERIFIED",
    }));
    expect(verdict).toBe("UNVERIFIED");
    expect(c.verdict(K, v, "streaming")).toBe("PASS");
  });

  it("a probe result on a seeded version survives two restarts", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "capcache-"));
    const filePath = path.join(dir, "runtime-capabilities.json");
    const v = "3000.14.30821";
    const first = createCapabilityCache({ filePath });
    await first.ensure(K, v, "structured", async () => ({ streaming: "PASS", structured: "PASS" }));
    const second = createCapabilityCache({ filePath });
    expect(second.verdict(K, v, "structured")).toBe("PASS");
    // An unrelated record rewrites the file; the seeded-version entry stays.
    await second.ensure(K, "8.0", "streaming", async () => ({ streaming: "PASS", structured: "PASS" }));
    const third = createCapabilityCache({ filePath });
    expect(third.verdict(K, v, "structured")).toBe("PASS");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("UNVERIFIED expires so a later login is retried without a restart", async () => {
    let clock = new Date("2026-11-21T00:00:00Z");
    const c = createCapabilityCache({ now: () => clock, unverifiedTtlMs: 1000 });
    const probe = vi
      .fn()
      .mockResolvedValueOnce({ streaming: "UNVERIFIED", structured: "UNVERIFIED" })
      .mockResolvedValueOnce({ streaming: "PASS", structured: "PASS" });
    expect(await c.ensure(K, "9.1", "structured", probe)).toBe("UNVERIFIED");
    expect(await c.ensure(K, "9.1", "structured", probe)).toBe("UNVERIFIED");
    expect(probe).toHaveBeenCalledTimes(1);
    const base = {
      backendKind: K,
      execution: { streamingVerifiedRuntimeVersion: [] },
      structuredOutput: { verifiedRuntimeVersion: "3000.10.31" },
    };
    expect(c.overlayDescriptor(base, "9.1").structuredOutput.verifiedRuntimeVersion).not.toBe("9.1");
    clock = new Date(clock.getTime() + 2000);
    // Expired: the overlay lets the backend pre-flight through again ...
    expect(c.overlayDescriptor(base, "9.1").structuredOutput.verifiedRuntimeVersion).toBe("9.1");
    // ... and the gate re-probes.
    expect(await c.ensure(K, "9.1", "structured", probe)).toBe("PASS");
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it("FAIL does not expire within the process", async () => {
    let clock = new Date("2026-11-21T00:00:00Z");
    const c = createCapabilityCache({ now: () => clock, unverifiedTtlMs: 1000 });
    await c.ensure(K, "9.2", "structured", async () => ({ streaming: "FAIL", structured: "FAIL" }));
    clock = new Date(clock.getTime() + 60_000);
    expect(c.verdict(K, "9.2", "structured")).toBe("FAIL");
  });
});

describe("evaluateDevinProbe", () => {
  const ok = '{"probe":"VOCATRYA_CAPABILITY_PROBE","ok":true}';
  it("PASS on well-formed output", () => {
    expect(evaluateDevinProbe({ chunks: [ok], exitCode: 0 })).toEqual({ streaming: "PASS", structured: "PASS" });
  });
  it("structured FAIL on non-JSON, streaming still PASS", () => {
    expect(evaluateDevinProbe({ chunks: ["hello"], exitCode: 0 })).toEqual({ streaming: "PASS", structured: "FAIL" });
  });
  it("FAIL on empty output", () => {
    expect(evaluateDevinProbe({ chunks: [], exitCode: 0 })).toEqual({ streaming: "FAIL", structured: "FAIL" });
  });
});

describe("multi-runtime capability cache coverage", () => {
  it("manages all seven streaming-capable account runtimes and overlays PENDING/FAIL cleanly", async () => {
    const c = createCapabilityCache({});
    for (const kind of [
      "CODEX_RUNTIME",
      "DEVIN_RUNTIME",
      "GROK_RUNTIME",
      "CLAUDE_RUNTIME",
      "CURSOR_RUNTIME",
      "OPENCODE_RUNTIME",
      "ANTIGRAVITY_RUNTIME",
    ]) {
      expect(c.manages(kind), kind).toBe(true);
    }
    expect(c.manages("COPILOT_RUNTIME")).toBe(false);
    expect(c.verdict("CODEX_RUNTIME", "0.165.0", "streaming")).toBe("PASS");
    expect(c.verdict("CODEX_RUNTIME", "0.165.0", "structured")).toBe("PASS");

    const grokBase = {
      backendKind: "GROK_RUNTIME",
      execution: {
        streaming: false,
        streamingVerification: "PENDING",
        streamingMechanism: "grok -p --output-format streaming-messages-json",
        streamingVerifiedRuntimeVersion: null,
      },
      structuredOutput: {
        strategy: "NATIVE_JSON_SCHEMA",
        verification: "PENDING",
        verifiedRuntimeVersion: null,
      },
    };
    const pending = c.overlayDescriptor(grokBase, "1.0.92");
    expect(pending.execution.streaming).toBe(true);
    expect(pending.execution.streamingVerification).toBe("PASS");
    expect(pending.execution.streamingVerifiedRuntimeVersion).toBe("1.0.92");
    expect(pending.structuredOutput.verification).toBe("PASS");
    expect(pending.structuredOutput.verifiedRuntimeVersion).toBe("1.0.92");

    // Antigravity is cache-managed too: before the first-use probe finishes,
    // a PENDING verdict still opens the UI/execution gate exactly once so the
    // production invocation can be verified instead of being statically blocked.
    const antigravityPending = c.overlayDescriptor(
      {
        backendKind: "ANTIGRAVITY_RUNTIME",
        execution: {
          streaming: false,
          streamingVerification: "PENDING",
          streamingMechanism:
            "agy --print= --input-format stream-json --output-format stream-json",
          streamingVerifiedRuntimeVersion: null,
        },
        structuredOutput: {
          strategy: "NATIVE_JSON_SCHEMA",
          verification: "PENDING",
          verifiedRuntimeVersion: null,
        },
      },
      "1.5.20",
    );
    expect(antigravityPending.execution.streaming).toBe(true);
    expect(antigravityPending.execution.streamingVerification).toBe("PASS");
    expect(antigravityPending.execution.streamingVerifiedRuntimeVersion).toBe("1.5.20");
    expect(antigravityPending.structuredOutput.verification).toBe("PASS");
    expect(antigravityPending.structuredOutput.verifiedRuntimeVersion).toBe("1.5.20");
    expect(antigravityPending.capabilityProbe).toMatchObject({
      version: "1.5.20",
      streaming: "PENDING",
      structured: "PENDING",
    });

    // Partial streaming-only verdict leaves structured unjudged (PENDING).
    await c.ensure("GROK_RUNTIME", "1.0.92", "streaming", async () => ({
      streaming: "PASS",
    }));
    expect(c.verdict("GROK_RUNTIME", "1.0.92", "streaming")).toBe("PASS");
    expect(c.verdict("GROK_RUNTIME", "1.0.92", "structured")).toBeNull();

    // FAIL keeps execution.streaming=true so callers see STREAMING_NOT_VERIFIED
    // instead of misleading STREAMING_NOT_SUPPORTED.
    await c.ensure("GROK_RUNTIME", "1.0.93", "streaming", async () => ({
      streaming: "FAIL",
    }));
    const failed = c.overlayDescriptor(grokBase, "1.0.93");
    expect(failed.execution.streaming).toBe(true);
    expect(failed.execution.streamingVerifiedRuntimeVersion).not.toContain("1.0.93");
    expect(failed.capabilityProbe.streaming).toBe("FAIL");
  });

  it("probing(kind, version) reports true while an ensure call is inflight", async () => {
    const c = createCapabilityCache({});
    let release;
    const gate = new Promise((r) => {
      release = r;
    });
    const p = c.ensure("GROK_RUNTIME", "1.0.99", "streaming", async () => {
      await gate;
      return { streaming: "PASS" };
    });
    expect(c.probing("GROK_RUNTIME", "1.0.99")).toBe(true);
    release();
    expect(await p).toBe("PASS");
    expect(c.probing("GROK_RUNTIME", "1.0.99")).toBe(false);
  });
});

describe("generic runtime capability probe — Antigravity production hooks", () => {
  function makeDirs() {
    return {
      profileDir: fs.mkdtempSync(path.join(os.tmpdir(), "agy-cap-profile-")),
      workingDirectory: fs.mkdtempSync(path.join(os.tmpdir(), "agy-cap-work-")),
    };
  }
  function cleanup({ profileDir, workingDirectory }) {
    fs.rmSync(profileDir, { recursive: true, force: true });
    fs.rmSync(workingDirectory, { recursive: true, force: true });
  }
  const line = (value) => `${JSON.stringify(value)}\n`;

  it("passes streaming when step_update deltas reconcile with the terminal result", async () => {
    const dirs = makeDirs();
    const probeJson = JSON.stringify({ probe: "VOCATRYA_CAPABILITY_PROBE", ok: true });
    const first = probeJson.slice(0, 19);
    const second = probeJson.slice(19);
    const transcript =
      line({ event: "init", init: {} }) +
      line({ event: "step_update", step_update: { step_index: 1, state: "RUNNING", step_type: "agent_response", text_delta: first } }) +
      line({ event: "step_update", step_update: { step_index: 1, state: "DONE", step_type: "agent_response", text_delta: second } }) +
      line({ event: "result", result: { status: "SUCCESS", response: `${probeJson}\n` } });
    let invocationSeen = null;
    const runner = async (invocation) => {
      invocationSeen = invocation;
      const bytes = Buffer.from(transcript, "utf8");
      invocation.onStdout(bytes.subarray(0, 31));
      invocation.onStdout(bytes.subarray(31));
      return { exitCode: 0, stdout: "", stderr: "" };
    };
    await expect(
      runRuntimeCapabilityProbe({
        adapter: antigravityAdapter,
        dimension: "streaming",
        runner,
        executablePath: "C:\\agy\\agy.exe",
        profileDir: dirs.profileDir,
        baseEnv: { PATH: "C:\\Windows" },
        workingDirectory: dirs.workingDirectory,
        model: "gemini-3.8-flash-low",
      }),
    ).resolves.toEqual({ streaming: "PASS" });
    expect(invocationSeen.args).toContain("--print=");
    expect(invocationSeen.args).toContain("stream-json");
    expect(invocationSeen.args).not.toContain(expect.stringContaining("VOCATRYA_CAPABILITY_PROBE"));
    cleanup(dirs);
  });

  it("passes native structured output through --json-schema and structured_output extraction", async () => {
    const dirs = makeDirs();
    let schemaOnArgv = null;
    const runner = async (invocation) => {
      const flag = invocation.args.indexOf("--json-schema");
      schemaOnArgv = invocation.args[flag + 1];
      expect(schemaOnArgv.startsWith(dirs.workingDirectory)).toBe(true);
      expect(JSON.parse(fs.readFileSync(schemaOnArgv, "utf8"))).toMatchObject({
        required: ["probe", "ok"],
      });
      return {
        exitCode: 0,
        stdout: line({
          event: "result",
          result: {
            status: "SUCCESS",
            structured_output: { probe: "VOCATRYA_CAPABILITY_PROBE", ok: true },
          },
        }),
        stderr: "",
      };
    };
    await expect(
      runRuntimeCapabilityProbe({
        adapter: antigravityAdapter,
        dimension: "structured",
        runner,
        executablePath: "C:\\agy\\agy.exe",
        profileDir: dirs.profileDir,
        baseEnv: { PATH: "C:\\Windows" },
        workingDirectory: dirs.workingDirectory,
        model: "gemini-3.8-flash-low",
      }),
    ).resolves.toEqual({ structured: "PASS" });
    cleanup(dirs);
  });
});
