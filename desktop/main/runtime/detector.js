// Phase C RuntimeDetector + RuntimeVersionProbe — safe, read-only binary
// discovery for the seven managed runtimes.
//
// Detection order: registry-declared known install locations (existence
// check only) → PATH lookup via where.exe (Windows) / which (POSIX). No disk
// scans, no registry reads, no user-directory crawls.
const fs = require("node:fs");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { getRuntimeDefinition } = require("./registry");
const {
  invalidateCodexDiscovery,
  resolveCodexInstalls,
  resolveCodexInstallsAsync,
} = require("./codex-install");

const PATH_LOOKUP_TIMEOUT_MS = 5_000;
const VERSION_PROBE_TIMEOUT_MS = 10_000;
const DETECTION_TTL_MS = 30_000;
const CAPTURE_LIMIT_CHARS = 64 * 1024;

// Production-only memory caches. The sync exports remain for scripts and the
// connection service; when they are handed the real production spawn/fs
// functions they reuse these caches instead of repeatedly creating processes
// on the Electron main thread. Injected test doubles bypass the cache.
const detectionCache = new Map();
const detectionInFlight = new Map();
const executableCache = new Map();
const bundleCache = new Map();
const versionProbeCache = new Map();
let detectionEpoch = 0;

function expandKnownLocation(template, env) {
  return template.replace(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (match, name) => {
    const value = env?.[name];
    return typeof value === "string" && value.length > 0 ? value : match;
  });
}

function resolvePathLookupCommand(platform) {
  return platform === "win32" ? "where.exe" : "which";
}

function firstStdoutLine(output) {
  if (!output) return null;
  return output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)[0] || null;
}

function timedCacheGet(map, key) {
  const entry = map.get(key);
  if (!entry || Date.now() - entry.at >= DETECTION_TTL_MS) {
    if (entry) map.delete(key);
    return { hit: false, value: undefined };
  }
  return { hit: true, value: entry.value };
}

function timedCacheSet(map, key, value) {
  map.set(key, { at: Date.now(), value });
}

function productionPlatformAndEnv(platform, env) {
  return (!platform || platform === process.platform) && (!env || env === process.env);
}

function productionSyncFsAndSpawn({ platform, env, spawnSyncImpl, existsSyncImpl, readdirSyncImpl, statSyncImpl }) {
  return productionPlatformAndEnv(platform, env) &&
    (!spawnSyncImpl || spawnSyncImpl === spawnSync) &&
    (!existsSyncImpl || existsSyncImpl === fs.existsSync) &&
    (!readdirSyncImpl || readdirSyncImpl === fs.readdirSync) &&
    (!statSyncImpl || statSyncImpl === fs.statSync);
}

function productionAsyncDeps(deps = {}) {
  return productionPlatformAndEnv(deps.platform, deps.env) &&
    (!deps.spawnSyncImpl || deps.spawnSyncImpl === spawnSync) &&
    !deps.spawnCaptureImpl &&
    !deps.existsSyncImpl &&
    !deps.readdirSyncImpl &&
    !deps.statSyncImpl &&
    !deps.existsAsyncImpl &&
    !deps.readdirAsyncImpl &&
    !deps.statAsyncImpl;
}

// Cache invalidation is deliberately coarse: a CLI self-update can replace the
// executable, its npm shim, and the version probe result together. The epoch
// also prevents an already in-flight pre-update probe from repopulating the
// cache after the update completes.
function invalidateRuntimeDetection(backendKind) {
  detectionEpoch += 1;
  if (backendKind) {
    detectionCache.delete(backendKind);
    executableCache.delete(backendKind);
    bundleCache.delete(backendKind);
  } else {
    detectionCache.clear();
    executableCache.clear();
    bundleCache.clear();
  }
  versionProbeCache.clear();
  if (!backendKind || backendKind === "CODEX_RUNTIME") invalidateCodexDiscovery();
}

function lookupOnPath(command, { platform, env, spawnSyncImpl }) {
  const lookup = resolvePathLookupCommand(platform);
  try {
    const result = spawnSyncImpl(lookup, [command], {
      encoding: "utf8",
      windowsHide: true,
      timeout: PATH_LOOKUP_TIMEOUT_MS,
      env,
    });
    if (result.status !== 0 || !result.stdout) return null;
    return firstStdoutLine(result.stdout);
  } catch {
    return null;
  }
}

// Returns the first resolvable executable path for the definition, or null.
function findRuntimeExecutable(definition, { platform, env, spawnSyncImpl, existsSyncImpl }) {
  const cacheable = productionSyncFsAndSpawn({ platform, env, spawnSyncImpl, existsSyncImpl });
  if (cacheable) {
    const cached = timedCacheGet(executableCache, definition.backendKind);
    if (cached.hit) return cached.value;
  }
  let resolved = null;
  for (const candidate of definition.binaries || []) {
    for (const known of candidate.knownLocations || []) {
      const expanded = expandKnownLocation(known, env);
      if (expanded.includes("{")) continue; // unresolved placeholder
      if (existsSyncImpl(expanded)) {
        resolved = path.resolve(expanded);
        break;
      }
    }
    if (resolved) break;
    for (const command of candidate.commands || []) {
      const found = lookupOnPath(command, { platform, env, spawnSyncImpl });
      if (found) {
        resolved = found;
        break;
      }
    }
    if (resolved) break;
  }
  if (cacheable) timedCacheSet(executableCache, definition.backendKind, resolved);
  return resolved;
}

// Some runtimes install as a versioned interpreter bundle rather than a
// spawnable executable: the PATH/knownLocation hits are launcher shims
// that dispatch into `versions/<ver>/<interpreter> <entrypoint>`
// (cursor-agent → versions/<YYYY.MM.DD-sha>/node.exe index.js). For those
// definitions the real binary is resolved by scanning the bundle's
// versions directory — authoritative for both detection and identity, so
// an unrelated PATH binary with a colliding command name (e.g. Grok's
// agent.exe) is never mistaken for this runtime.
function resolveRuntimeBundle(
  definition,
  env,
  { existsSyncImpl, readdirSyncImpl } = {},
) {
  const bundle = definition?.bundle;
  if (!bundle || bundle.kind !== "node-versions") return null;
  const exists = existsSyncImpl || fs.existsSync;
  const readdir = readdirSyncImpl || fs.readdirSync;
  const cacheable = productionSyncFsAndSpawn({
    env,
    existsSyncImpl: exists,
    readdirSyncImpl: readdir,
  });
  if (cacheable) {
    const cached = timedCacheGet(bundleCache, definition.backendKind);
    if (cached.hit) return cached.value;
  }
  const versionsDir = expandKnownLocation(
    bundle.versionsDir,
    env || process.env,
  );
  let resolved = null;
  if (!versionsDir.includes("{")) {
    const dirPattern = new RegExp(bundle.versionDirPattern || ".");
    let entries;
    try {
      entries = readdir(versionsDir, { withFileTypes: true });
    } catch {
      entries = null;
    }
    const versions = (entries || [])
      .filter((entry) => entry.isDirectory?.() && dirPattern.test(entry.name))
      .map((entry) => entry.name)
      // Version dir names start YYYY.MM.DD — lexicographic order is
      // chronological order, so the newest bundle sorts last.
      .sort()
      .reverse();
    for (const version of versions) {
      const dir = path.join(versionsDir, version);
      const executable = path.join(dir, bundle.interpreter);
      const entrypoint = path.join(dir, bundle.entrypoint);
      if (exists(executable) && exists(entrypoint)) {
        resolved = { executable, entrypoint, versionDir: dir, bundleVersion: version };
        break;
      }
    }
  }
  if (cacheable) timedCacheSet(bundleCache, definition.backendKind, resolved);
  return resolved;
}

// argv prefix for a resolved bundle executable: `[entrypoint]` when the
// definition declares a bundle, else []. Callers spawning a resolved
// bundle binary (version probe, auth probe, adapter invocations) must
// prepend this so `node.exe <entrypoint> <args>` is the real CLI call.
function bundleEntrypointArgs(definition, executablePath) {
  const bundle = definition?.bundle;
  if (!bundle || !bundle.entrypoint || !executablePath) return [];
  return [path.join(path.dirname(executablePath), bundle.entrypoint)];
}

function parseVersionFromOutput(output) {
  if (typeof output !== "string") return null;
  const match = output.match(/\d+\.\d+(?:\.\d+)?(?:[-+][0-9A-Za-z.-]+)?/);
  return match ? match[0] : null;
}

function probeCacheKey(executablePath, definition, argsPrefix, fingerprint) {
  return [
    definition.backendKind,
    path.resolve(executablePath),
    fingerprint,
    ...(Array.isArray(argsPrefix) ? argsPrefix : []),
    ...(definition.versionProbe?.args || ["--version"]),
    definition.bundle?.versionDirPattern || "",
  ].join("|");
}

function fingerprintFromStat(executablePath, stat) {
  try {
    const s = stat(executablePath);
    return `${s.mtimeMs}|${s.size}`;
  } catch {
    return null;
  }
}

function evaluateVersionProbeOutput(result, definition) {
  if (result.error || result.status === null) {
    return { version: null, ok: false };
  }
  const output = `${result.stdout || ""}\n${result.stderr || ""}`;
  const version = parseVersionFromOutput(output);
  // Identity guard for bundle runtimes: a PATH name collision (e.g.
  // `agent` resolving to a different product) must not be reported as a
  // healthy install of this runtime.
  const identityPattern = definition.bundle?.versionDirPattern;
  if (
    result.status === 0 &&
    identityPattern &&
    version &&
    !new RegExp(identityPattern).test(version)
  ) {
    return { version: null, ok: false, code: "IDENTITY_MISMATCH" };
  }
  return { version, ok: result.status === 0 };
}

// Read-only version probe: runs the detected binary with the definition's
// version args and a bounded timeout. Never logs raw output.
function probeRuntimeVersion(
  executablePath,
  definition,
  { env, spawnSyncImpl, argsPrefix, statSyncImpl },
) {
  const stat = statSyncImpl || fs.statSync;
  const cacheable = productionSyncFsAndSpawn({ env, spawnSyncImpl, statSyncImpl: stat });
  const fingerprint = cacheable ? fingerprintFromStat(executablePath, stat) : null;
  const key = fingerprint ? probeCacheKey(executablePath, definition, argsPrefix, fingerprint) : null;
  if (key) {
    const cached = timedCacheGet(versionProbeCache, key);
    if (cached.hit) return cached.value;
  }
  const args = [
    ...(Array.isArray(argsPrefix) ? argsPrefix : []),
    ...(definition.versionProbe?.args || ["--version"]),
  ];
  const result = spawnSyncImpl(executablePath, args, {
    encoding: "utf8",
    windowsHide: true,
    timeout: VERSION_PROBE_TIMEOUT_MS,
    env,
    shell: false,
  });
  const probe = evaluateVersionProbeOutput(result, definition);
  if (key) timedCacheSet(versionProbeCache, key, probe);
  return probe;
}

function spawnCaptureAsync(executable, args, { env, timeoutMs }) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(executable, args, {
        env,
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      resolve({ error, status: null, stdout: "", stderr: "" });
      return;
    }

    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    let killFallback = null;
    const append = (current, chunk) => {
      if (current.length >= CAPTURE_LIMIT_CHARS) return current;
      return (current + chunk).slice(0, CAPTURE_LIMIT_CHARS);
    };
    const timeoutError = () => {
      const error = new Error(`Command timed out after ${timeoutMs}ms`);
      error.code = "ETIMEDOUT";
      return error;
    };
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killFallback) clearTimeout(killFallback);
      resolve(result);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill(); } catch { /* The close/error path reports the failure. */ }
      killFallback = setTimeout(() => {
        finish({ error: timeoutError(), status: null, stdout, stderr });
      }, 1_000);
      killFallback.unref?.();
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk) => { stdout = append(stdout, chunk); });
    child.stderr?.on("data", (chunk) => { stderr = append(stderr, chunk); });
    child.once("error", (error) => {
      finish({ error, status: null, stdout, stderr });
    });
    child.once("close", (code) => {
      if (timedOut) {
        finish({ error: timeoutError(), status: null, stdout, stderr });
      } else {
        finish({ status: code, stdout, stderr });
      }
    });
  });
}

async function lookupOnPathAsync(command, { platform, env, spawnCaptureImpl }) {
  const lookup = resolvePathLookupCommand(platform);
  try {
    const run = spawnCaptureImpl || spawnCaptureAsync;
    const result = await run(lookup, [command], {
      env,
      timeoutMs: PATH_LOOKUP_TIMEOUT_MS,
    });
    if (result.status !== 0 || !result.stdout) return null;
    return firstStdoutLine(result.stdout);
  } catch {
    return null;
  }
}

async function existsAsync(target, existsAsyncImpl) {
  try {
    if (existsAsyncImpl) return Boolean(await existsAsyncImpl(target));
    await fs.promises.access(target);
    return true;
  } catch {
    return false;
  }
}

async function findRuntimeExecutableAsync(definition, { platform, env, spawnCaptureImpl, existsAsyncImpl }) {
  for (const candidate of definition.binaries || []) {
    for (const known of candidate.knownLocations || []) {
      const expanded = expandKnownLocation(known, env);
      if (expanded.includes("{")) continue;
      if (await existsAsync(expanded, existsAsyncImpl)) return path.resolve(expanded);
    }
    const commands = candidate.commands || [];
    const hits = await Promise.all(
      commands.map((command) => lookupOnPathAsync(command, { platform, env, spawnCaptureImpl })),
    );
    const found = hits.find(Boolean);
    if (found) return found;
  }
  return null;
}

async function resolveRuntimeBundleAsync(definition, env, { existsAsyncImpl, readdirAsyncImpl } = {}) {
  const bundle = definition?.bundle;
  if (!bundle || bundle.kind !== "node-versions") return null;
  const versionsDir = expandKnownLocation(bundle.versionsDir, env || process.env);
  if (versionsDir.includes("{")) return null;
  const dirPattern = new RegExp(bundle.versionDirPattern || ".");
  let entries;
  try {
    entries = readdirAsyncImpl
      ? await readdirAsyncImpl(versionsDir, { withFileTypes: true })
      : await fs.promises.readdir(versionsDir, { withFileTypes: true });
  } catch {
    return null;
  }
  const versions = entries
    .filter((entry) => entry.isDirectory?.() && dirPattern.test(entry.name))
    .map((entry) => entry.name)
    .sort()
    .reverse();
  for (const version of versions) {
    const dir = path.join(versionsDir, version);
    const executable = path.join(dir, bundle.interpreter);
    const entrypoint = path.join(dir, bundle.entrypoint);
    if (await existsAsync(executable, existsAsyncImpl) && await existsAsync(entrypoint, existsAsyncImpl)) {
      return { executable, entrypoint, versionDir: dir, bundleVersion: version };
    }
  }
  return null;
}

async function fingerprintFromStatAsync(executablePath, statAsyncImpl) {
  try {
    const s = statAsyncImpl ? await statAsyncImpl(executablePath) : await fs.promises.stat(executablePath);
    return `${s.mtimeMs}|${s.size}`;
  } catch {
    return null;
  }
}

async function probeRuntimeVersionAsync(
  executablePath,
  definition,
  { env, argsPrefix, spawnCaptureImpl, statAsyncImpl },
) {
  const cacheable = (!env || env === process.env) && !spawnCaptureImpl && !statAsyncImpl;
  const fingerprint = cacheable ? await fingerprintFromStatAsync(executablePath, statAsyncImpl) : null;
  const key = fingerprint ? probeCacheKey(executablePath, definition, argsPrefix, fingerprint) : null;
  if (key) {
    const cached = timedCacheGet(versionProbeCache, key);
    if (cached.hit) return cached.value;
  }
  const args = [
    ...(Array.isArray(argsPrefix) ? argsPrefix : []),
    ...(definition.versionProbe?.args || ["--version"]),
  ];
  const run = spawnCaptureImpl || spawnCaptureAsync;
  const result = await run(executablePath, args, {
    env,
    timeoutMs: VERSION_PROBE_TIMEOUT_MS,
  });
  const probe = evaluateVersionProbeOutput(result, definition);
  if (key) timedCacheSet(versionProbeCache, key, probe);
  return probe;
}

function detectionResultForVersion(backendKind, definition, executablePath, version) {
  if (!version.ok && version.code === "IDENTITY_MISMATCH") {
    return {
      backendKind,
      runtimeVendor: definition.runtimeVendor,
      state: "NOT_INSTALLED",
      installed: false,
    };
  }
  if (!version.ok) {
    return {
      backendKind,
      runtimeVendor: definition.runtimeVendor,
      state: "BROKEN",
      installed: true,
      executablePath,
    };
  }
  return {
    backendKind,
    runtimeVendor: definition.runtimeVendor,
    state: "READY",
    installed: true,
    executablePath,
    version: version.version,
  };
}

function detectMacRuntime(definition, deps, asyncProbe) {
  const { backendKind, runtimeVendor } = definition;
  const probe = require("./mac").macVersionProbe(backendKind, deps.env || process.env);
  if (!probe) return { backendKind, runtimeVendor, installed: false, state: "NOT_INSTALLED" };
  const { executablePath, env, dispose } = probe;
  const result = version => detectionResultForVersion(backendKind, definition, executablePath, version);
  if (asyncProbe) {
    return probeRuntimeVersionAsync(executablePath, definition, {
      env, spawnCaptureImpl: deps.spawnCaptureImpl,
    }).then(result).finally(dispose);
  }
  try {
    return result(probeRuntimeVersion(executablePath, definition, {
      env, spawnSyncImpl: deps.spawnSyncImpl || spawnSync,
    }));
  } finally { dispose(); }
}

function detectRuntimeUncached(definition, backendKind, deps) {
  if ((deps.platform || process.platform) === "darwin") return detectMacRuntime(definition, deps, false);
  const platform = deps.platform || process.platform;
  const env = deps.env || process.env;
  const spawnSyncImpl = deps.spawnSyncImpl || spawnSync;
  const existsSyncImpl = deps.existsSyncImpl || fs.existsSync;

  let executablePath = null;
  let argsPrefix;
  if (definition.bundle) {
    // The bundle's versions dir is the authoritative install location;
    // PATH/knownLocation hits are launcher shims that are not spawnable
    // (shell:false) and may belong to a different product entirely.
    const bundle = resolveRuntimeBundle(definition, env, {
      existsSyncImpl,
      readdirSyncImpl: deps.readdirSyncImpl,
    });
    if (!bundle) {
      return {
        backendKind,
        runtimeVendor: definition.runtimeVendor,
        state: "NOT_INSTALLED",
        installed: false,
      };
    }
    executablePath = bundle.executable;
    argsPrefix = [bundle.entrypoint];
  } else if (backendKind === "CODEX_RUNTIME") {
    // Several Codex CLIs can coexist; the newest verified one is selected.
    const found = resolveCodexInstalls(definition, deps);
    const selected = found.selected;
    const listing = { installs: found.installs, verifiedVersions: found.verifiedVersions };
    if (!selected) {
      return { backendKind, runtimeVendor: definition.runtimeVendor, state: "NOT_INSTALLED", installed: false, ...listing };
    }
    if (!selected.ok) {
      return { backendKind, runtimeVendor: definition.runtimeVendor, state: "BROKEN", installed: true, executablePath: selected.path, ...listing };
    }
    return { backendKind, runtimeVendor: definition.runtimeVendor, state: "READY", installed: true, executablePath: selected.path, version: selected.version, ...listing };
  } else {
    executablePath = findRuntimeExecutable(definition, {
      platform,
      env,
      spawnSyncImpl,
      existsSyncImpl,
    });
    if (!executablePath) {
      return {
        backendKind,
        runtimeVendor: definition.runtimeVendor,
        state: "NOT_INSTALLED",
        installed: false,
      };
    }
  }

  const version = probeRuntimeVersion(executablePath, definition, {
    env,
    spawnSyncImpl,
    argsPrefix,
    statSyncImpl: deps.statSyncImpl,
  });
  return detectionResultForVersion(backendKind, definition, executablePath, version);
}

// detectRuntime(backendKind, deps) →
//   { backendKind, runtimeVendor, state, installed, executablePath?, version? }
// state ∈ NOT_INSTALLED | READY | UPDATE_AVAILABLE | BROKEN
// The synchronous local probe never produces UPDATE_AVAILABLE — that
// verdict is computed by update-check.js's online comparison, which
// reports it as effectiveState on top of this local state.
function detectRuntime(backendKind, deps = {}) {
  const definition = getRuntimeDefinition(backendKind);
  if (!definition) {
    throw new Error(`Unknown runtime backendKind: ${backendKind}`);
  }
  const cacheable = productionSyncFsAndSpawn(deps);
  if (cacheable) {
    const cached = timedCacheGet(detectionCache, backendKind);
    if (cached.hit) return cached.value;
  }
  const result = detectRuntimeUncached(definition, backendKind, deps);
  if (cacheable) timedCacheSet(detectionCache, backendKind, result);
  return result;
}

async function detectRuntimeAsyncUncached(definition, backendKind, deps) {
  if ((deps.platform || process.platform) === "darwin") return detectMacRuntime(definition, deps, true);
  const platform = deps.platform || process.platform;
  const env = deps.env || process.env;

  let executablePath = null;
  let argsPrefix;
  if (definition.bundle) {
    const bundle = await resolveRuntimeBundleAsync(definition, env, {
      existsAsyncImpl: deps.existsAsyncImpl,
      readdirAsyncImpl: deps.readdirAsyncImpl,
    });
    if (!bundle) {
      return {
        backendKind,
        runtimeVendor: definition.runtimeVendor,
        state: "NOT_INSTALLED",
        installed: false,
      };
    }
    executablePath = bundle.executable;
    argsPrefix = [bundle.entrypoint];
  } else if (backendKind === "CODEX_RUNTIME") {
    const found = await resolveCodexInstallsAsync(definition, deps);
    const selected = found.selected;
    const listing = { installs: found.installs, verifiedVersions: found.verifiedVersions };
    if (!selected) {
      return { backendKind, runtimeVendor: definition.runtimeVendor, state: "NOT_INSTALLED", installed: false, ...listing };
    }
    if (!selected.ok) {
      return { backendKind, runtimeVendor: definition.runtimeVendor, state: "BROKEN", installed: true, executablePath: selected.path, ...listing };
    }
    return { backendKind, runtimeVendor: definition.runtimeVendor, state: "READY", installed: true, executablePath: selected.path, version: selected.version, ...listing };
  } else {
    executablePath = await findRuntimeExecutableAsync(definition, {
      platform,
      env,
      spawnCaptureImpl: deps.spawnCaptureImpl,
      existsAsyncImpl: deps.existsAsyncImpl,
    });
    if (!executablePath) {
      return {
        backendKind,
        runtimeVendor: definition.runtimeVendor,
        state: "NOT_INSTALLED",
        installed: false,
      };
    }
  }

  const version = await probeRuntimeVersionAsync(executablePath, definition, {
    env,
    argsPrefix,
    spawnCaptureImpl: deps.spawnCaptureImpl,
    statAsyncImpl: deps.statAsyncImpl,
  });
  return detectionResultForVersion(backendKind, definition, executablePath, version);
}

// Async production probe used by the Electron IPC service. Concurrent callers
// for one runtime share the same in-flight child processes; test doubles that
// explicitly inject spawnSyncImpl keep the old synchronous behaviour wrapped
// in a Promise so existing tests do not need a second fake process API.
async function detectRuntimeAsync(backendKind, deps = {}) {
  const definition = getRuntimeDefinition(backendKind);
  if (!definition) {
    throw new Error(`Unknown runtime backendKind: ${backendKind}`);
  }
  if (deps.spawnSyncImpl && deps.spawnSyncImpl !== spawnSync) {
    return detectRuntime(backendKind, deps);
  }
  const cacheable = productionAsyncDeps(deps);
  if (cacheable) {
    const cached = timedCacheGet(detectionCache, backendKind);
    if (cached.hit) return cached.value;
    const pending = detectionInFlight.get(backendKind);
    if (pending && pending.epoch === detectionEpoch) return pending.promise;
  }

  const epoch = detectionEpoch;
  const promise = detectRuntimeAsyncUncached(definition, backendKind, deps);
  if (cacheable) detectionInFlight.set(backendKind, { epoch, promise });
  try {
    const result = await promise;
    if (cacheable && epoch === detectionEpoch) {
      timedCacheSet(detectionCache, backendKind, result);
    }
    return result;
  } finally {
    if (cacheable) {
      const current = detectionInFlight.get(backendKind);
      if (current?.promise === promise) detectionInFlight.delete(backendKind);
    }
  }
}

module.exports = {
  bundleEntrypointArgs,
  detectRuntime,
  detectRuntimeAsync,
  expandKnownLocation,
  findRuntimeExecutable,
  invalidateRuntimeDetection,
  parseVersionFromOutput,
  probeRuntimeVersion,
  probeRuntimeVersionAsync,
  resolveRuntimeBundle,
  spawnCaptureAsync,
};
