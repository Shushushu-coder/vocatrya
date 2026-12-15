// Codex binary discovery + selection. A machine can hold several Codex CLIs
// (standalone installer, npm global vendor binary, stale npm staging dirs); the
// native-session gate is exact-version, so the binary the app uses must be the
// newest VERIFIED one, not merely the first on a fixed precedence list. Reads
// are existence checks + bounded `--version` probes only: no disk scans, no
// deletes. Today's precedence (registry knownLocations, then PATH order) stays
// as the tiebreaker and as the fallback when nothing is verified.
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { NATIVE_VERIFIED_VERSIONS, compareSemver, isNativeVersionSupported } = require("./native-session");

const MAX_CANDIDATES = 8;
const DISCOVERY_TTL_MS = 15_000;
const NPM_VENDOR_REL = path.win32.join("node_modules", "@openai", "codex-win32-x64", "vendor", "x86_64-pc-windows-msvc", "bin", "codex.exe");

const probeCache = new Map(); // path|mtime|size -> successful probe version
let discoveryCache = null; // production only: { at, result }
let discoveryInFlight = null;
let discoveryEpoch = 0;

function invalidateCodexDiscovery() {
  discoveryCache = null;
  probeCache.clear();
  discoveryEpoch += 1;
}

const keyOf = (p) => path.resolve(p).toLowerCase();
const isNpmPath = (p) => /[\\/]npm[\\/]/i.test(p);
function sourceKind(p) {
  if (/[\\/]Programs[\\/]OpenAI[\\/]Codex[\\/]/i.test(p)) return "standalone";
  if (isNpmPath(p)) return "npm";
  return "path";
}

function productionDeps(deps = {}) {
  return (!deps.platform || deps.platform === process.platform) &&
    (!deps.env || deps.env === process.env) &&
    (!deps.spawnSyncImpl || deps.spawnSyncImpl === spawnSync) &&
    !deps.spawnCaptureImpl &&
    !deps.existsSyncImpl &&
    !deps.readdirSyncImpl &&
    !deps.statSyncImpl &&
    !deps.existsAsyncImpl &&
    !deps.readdirAsyncImpl &&
    !deps.statAsyncImpl;
}

function lookupAllOnPath(command, { platform, env, spawnSyncImpl }) {
  try {
    const result = spawnSyncImpl(platform === "win32" ? "where.exe" : "which", [command], { encoding: "utf8", windowsHide: true, timeout: 5_000, env });
    if (result.status !== 0 || !result.stdout) return [];
    return result.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  } catch { return []; }
}

function probeCached(executable, definition, { env, spawnSyncImpl, statSyncImpl }) {
  const { probeRuntimeVersion } = require("./detector");
  let key = null;
  try { const s = statSyncImpl(executable); key = `${keyOf(executable)}|${s.mtimeMs}|${s.size}`; } catch { /* uncacheable */ }
  if (key && probeCache.has(key)) return { version: probeCache.get(key), ok: true };
  const probe = probeRuntimeVersion(executable, definition, { env, spawnSyncImpl });
  if (key && probe.ok && probe.version) probeCache.set(key, probe.version);
  return probe;
}

function addInstall(installs, seen, executable, stale = false, source = null) {
  if (!executable || installs.length >= MAX_CANDIDATES) return;
  const key = keyOf(executable);
  if (seen.has(key)) return;
  seen.add(key);
  installs.push({ path: executable, source: source || sourceKind(executable), stale, order: installs.length });
}

function npmRootFromExecutable(executable) {
  const match = executable.match(/^(.*[\\/]npm)[\\/]node_modules[\\/]/i);
  return match ? match[1] : null;
}

function buildResolution(all, verifiedVersions, target) {
  const selections = {};
  for (const purpose of PURPOSES) selections[purpose] = selectCodexInstall(all, verifiedVersions, purpose, target);
  selections.models = selectCodexInstall(all, verifiedVersions, "models", target);
  return {
    selected: selections.default,
    selections,
    verifiedVersions,
    installs: all.map((i) => {
      // A purpose tag marks a qualified pick, not the fail-closed `def`
      // fallback: native requires a listed version, exec the exact
      // streaming target. Fallback rows keep only `default`, so the UI
      // never brands a binary the gate itself would refuse.
      const selectedFor = PURPOSES.filter((p) => {
        if (selections[p] !== i) return false;
        if (p === "native") return isNativeVersionSupported(i.version);
        if (p === "exec") return target !== null && i.version === target;
        return true;
      });
      return { path: i.path, source: i.source, version: i.version, verified: i.verified, stale: i.stale, selected: selectedFor.includes("default"), selectedFor };
    }),
  };
}

// Every distinct, spawnable Codex binary this machine exposes, in precedence
// order, each probed once (cached by path+mtime+size). Stale = an npm staging
// dir (`@openai\.codex-*`, an interrupted/leftover install): shown, never used.
function discoverCodexInstalls(definition, deps = {}) {
  const platform = deps.platform || process.platform;
  const env = deps.env || process.env;
  const spawnSyncImpl = deps.spawnSyncImpl || spawnSync;
  const existsSyncImpl = deps.existsSyncImpl || fs.existsSync;
  const readdirSyncImpl = deps.readdirSyncImpl || fs.readdirSync;
  const statSyncImpl = deps.statSyncImpl || fs.statSync;
  const { expandKnownLocation } = require("./detector");
  const { resolveCodexExecutable } = require("./codex");

  const raw = [];
  for (const candidate of definition.binaries || []) {
    for (const known of candidate.knownLocations || []) {
      const expanded = expandKnownLocation(known, env);
      if (!expanded.includes("{") && existsSyncImpl(expanded)) raw.push(path.resolve(expanded));
    }
    for (const command of candidate.commands || []) raw.push(...lookupAllOnPath(command, { platform, env, spawnSyncImpl }));
  }
  const seen = new Set();
  const installs = [];
  const npmRoots = new Set();
  for (const hit of raw) {
    // npm PATH shims (codex / codex.cmd) are not spawnable with shell:false:
    // unwrap them to the vendored codex.exe next to them.
    if (!/\.exe$/i.test(hit) && isNpmPath(hit)) npmRoots.add(path.dirname(hit));
    const executable = /\.exe$/i.test(hit) ? hit : resolveCodexExecutable(hit, { existsSyncImpl, readdirSyncImpl }) || hit; // unresolved shim stays a (non-working) candidate
    if (executable) {
      addInstall(installs, seen, executable);
      if (isNpmPath(executable)) {
        const root = npmRootFromExecutable(executable);
        if (root) npmRoots.add(root);
      }
    }
  }
  for (const root of npmRoots) {
    const scope = path.join(root, "node_modules", "@openai");
    let entries = [];
    try { entries = readdirSyncImpl(scope, { withFileTypes: true }); } catch { /* no npm scope */ }
    for (const entry of entries) {
      if (!entry.isDirectory?.() || !entry.name.startsWith(".codex-")) continue;
      const staged = path.join(scope, entry.name, NPM_VENDOR_REL);
      if (existsSyncImpl(staged)) addInstall(installs, seen, staged, true, "npm-staging");
    }
  }
  const verified = deps.verifiedVersions || NATIVE_VERIFIED_VERSIONS;
  for (const install of installs) {
    const probe = probeCached(install.path, definition, { env, spawnSyncImpl, statSyncImpl });
    install.ok = probe.ok === true;
    install.version = probe.ok ? probe.version ?? null : null;
    install.verified = install.version !== null && verified.includes(install.version);
  }
  return installs;
}

// Per-purpose selection over one discovered list (stale is never chosen).
//   default  today's precedence: first working non-stale install (else the first
//            non-stale one, which reports BROKEN). Login, auth probe, update
//            check/apply: login state lives in CODEX_HOME so any binary will do,
//            and update flows describe the install the user actually runs.
//   native   newest VERIFIED version (list order = oldest to newest), precedence
//            as tiebreaker; nothing verified -> default, so the gate fails closed.
//   exec     streaming/structured exec is pinned to one capability-verified
//            version: the working install at exactly `version`; none -> default,
//            so the existing gate still decides.
function selectCodexInstall(installs, verifiedVersions = NATIVE_VERIFIED_VERSIONS, purpose = "default", version = null) {
  const live = installs.filter((i) => !i.stale);
  const def = live.find((i) => i.ok) || live[0] || null;
  if (purpose === "native") {
    const rank = (i) => verifiedVersions.indexOf(i.version);
    const verifiedPick = live.filter((i) => i.ok && i.version && verifiedVersions.includes(i.version))
      .sort((a, b) => rank(b) - rank(a) || a.order - b.order)[0];
    if (verifiedPick) return verifiedPick;
    const supportedPick = live.filter((i) => i.ok && isNativeVersionSupported(i.version))
      .sort((a, b) => (compareSemver(b.version, a.version) || 0) || a.order - b.order)[0];
    return supportedPick || def;
  }
  if (purpose === "models") {
    const newest = live
      .filter((i) => i.ok && i.version)
      .sort((a, b) => (compareSemver(b.version, a.version) || 0) || a.order - b.order)[0];
    return newest || def;
  }
  if (purpose === "exec") return (version && live.find((i) => i.ok && i.version === version)) || def;
  return def;
}

const PURPOSES = ["default", "native", "exec"];
function streamingTarget() {
  try { return require("./capabilities").getAccountRuntimeCapabilities("CODEX_RUNTIME")?.execution?.streamingVerifiedRuntimeVersion ?? null; } catch { return null; }
}

// -> { installs: [{path, source, version, verified, stale, selected, selectedFor}],
//      selections: {default, native, exec}, selected (= default), verifiedVersions }
// `selected` = the default (login/update) choice; selectedFor lists every purpose
// an install was chosen for.
function resolveCodexInstalls(definition, deps = {}) {
  const production = productionDeps(deps);
  if (production && discoveryCache && Date.now() - discoveryCache.at < DISCOVERY_TTL_MS) return discoveryCache.result;
  const verifiedVersions = [...(deps.verifiedVersions || NATIVE_VERIFIED_VERSIONS)];
  const target = deps.streamingVersion !== undefined ? deps.streamingVersion : streamingTarget();
  const all = discoverCodexInstalls(definition, deps);
  const result = buildResolution(all, verifiedVersions, target);
  if (production) discoveryCache = { at: Date.now(), result };
  return result;
}

async function existsAsync(target, deps) {
  try {
    if (deps.existsAsyncImpl) return Boolean(await deps.existsAsyncImpl(target));
    if (deps.existsSyncImpl) return Boolean(deps.existsSyncImpl(target));
    await fs.promises.access(target);
    return true;
  } catch {
    return false;
  }
}

async function readdirAsync(target, deps) {
  if (deps.readdirAsyncImpl) return deps.readdirAsyncImpl(target, { withFileTypes: true });
  if (deps.readdirSyncImpl) return deps.readdirSyncImpl(target, { withFileTypes: true });
  return fs.promises.readdir(target, { withFileTypes: true });
}


async function lookupAllOnPathAsync(command, { platform, env, deps }) {
  try {
    const { spawnCaptureAsync } = require("./detector");
    const run = deps.spawnCaptureImpl || spawnCaptureAsync;
    const result = await run(platform === "win32" ? "where.exe" : "which", [command], { env, timeoutMs: 5_000 });
    if (result.status !== 0 || !result.stdout) return [];
    return result.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  } catch { return []; }
}

// Async equivalent of codex.js's bounded npm-vendor unwrap. Duplicated here
// because the async discovery path must not drop back to synchronous readdir
// scans on the Electron main thread.
async function resolveCodexExecutableAsync(executablePath, deps) {
  if (typeof executablePath !== "string" || executablePath.length === 0) return null;
  if (/\.exe$/i.test(executablePath)) {
    return (await existsAsync(executablePath, deps)) ? executablePath : null;
  }
  const npmRoot = path.dirname(executablePath);
  const openaiRoot = path.join(npmRoot, "node_modules", "@openai");
  const candidates = [];
  const stack = [{ dir: openaiRoot, depth: 0 }];
  while (stack.length > 0) {
    const { dir, depth } = stack.pop();
    if (depth > 8) continue;
    let entries;
    try {
      entries = await readdirAsync(dir, deps);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push({ dir: full, depth: depth + 1 });
      } else if (/^codex\.exe$/i.test(entry.name) && /codex-win32/i.test(dir)) {
        candidates.push(full);
      }
    }
  }
  candidates.sort();
  const preferred = candidates.find((candidate) => /codex-win32-x64/i.test(candidate)) || candidates[0];
  return preferred && (await existsAsync(preferred, deps)) ? preferred : null;
}

async function probeCachedAsync(executable, definition, { env, deps }) {
  const { probeRuntimeVersionAsync } = require("./detector");
  return probeRuntimeVersionAsync(executable, definition, {
    env,
    spawnCaptureImpl: deps.spawnCaptureImpl,
    statAsyncImpl: deps.statAsyncImpl,
  });
}

async function discoverCodexInstallsAsync(definition, deps = {}) {
  const platform = deps.platform || process.platform;
  const env = deps.env || process.env;
  const { expandKnownLocation } = require("./detector");

  const raw = [];
  for (const candidate of definition.binaries || []) {
    for (const known of candidate.knownLocations || []) {
      const expanded = expandKnownLocation(known, env);
      if (!expanded.includes("{") && await existsAsync(expanded, deps)) raw.push(path.resolve(expanded));
    }
    const commands = candidate.commands || [];
    const groups = await Promise.all(
      commands.map((command) => lookupAllOnPathAsync(command, { platform, env, deps })),
    );
    for (const hits of groups) raw.push(...hits);
  }

  const seen = new Set();
  const installs = [];
  const npmRoots = new Set();
  for (const hit of raw) {
    if (!/\.exe$/i.test(hit) && isNpmPath(hit)) npmRoots.add(path.dirname(hit));
    const executable = /\.exe$/i.test(hit) ? hit : (await resolveCodexExecutableAsync(hit, deps)) || hit;
    if (executable) {
      addInstall(installs, seen, executable);
      if (isNpmPath(executable)) {
        const root = npmRootFromExecutable(executable);
        if (root) npmRoots.add(root);
      }
    }
  }
  for (const root of npmRoots) {
    const scope = path.join(root, "node_modules", "@openai");
    let entries = [];
    try { entries = await readdirAsync(scope, deps); } catch { /* no npm scope */ }
    for (const entry of entries) {
      if (!entry.isDirectory?.() || !entry.name.startsWith(".codex-")) continue;
      const staged = path.join(scope, entry.name, NPM_VENDOR_REL);
      if (await existsAsync(staged, deps)) addInstall(installs, seen, staged, true, "npm-staging");
    }
  }

  const verified = deps.verifiedVersions || NATIVE_VERIFIED_VERSIONS;
  await Promise.all(installs.map(async (install) => {
    const probe = await probeCachedAsync(install.path, definition, { env, deps });
    install.ok = probe.ok === true;
    install.version = probe.ok ? probe.version ?? null : null;
    install.verified = install.version !== null && verified.includes(install.version);
  }));
  return installs;
}

async function resolveCodexInstallsAsync(definition, deps = {}) {
  // Existing tests and legacy injected call sites only model spawnSync. Keep
  // that compatibility here; production never takes this branch.
  if (deps.spawnSyncImpl && deps.spawnSyncImpl !== spawnSync) {
    return resolveCodexInstalls(definition, deps);
  }
  const production = productionDeps(deps);
  if (production && discoveryCache && Date.now() - discoveryCache.at < DISCOVERY_TTL_MS) return discoveryCache.result;
  if (production && discoveryInFlight && discoveryInFlight.epoch === discoveryEpoch) return discoveryInFlight.promise;

  const epoch = discoveryEpoch;
  const promise = (async () => {
    const verifiedVersions = [...(deps.verifiedVersions || NATIVE_VERIFIED_VERSIONS)];
    const target = deps.streamingVersion !== undefined ? deps.streamingVersion : streamingTarget();
    const all = await discoverCodexInstallsAsync(definition, deps);
    return buildResolution(all, verifiedVersions, target);
  })();
  if (production) discoveryInFlight = { epoch, promise };
  try {
    const result = await promise;
    if (production && epoch === discoveryEpoch) discoveryCache = { at: Date.now(), result };
    return result;
  } finally {
    if (production && discoveryInFlight?.promise === promise) discoveryInFlight = null;
  }
}

module.exports = {
  discoverCodexInstalls,
  discoverCodexInstallsAsync,
  selectCodexInstall,
  resolveCodexInstalls,
  resolveCodexInstallsAsync,
  invalidateCodexDiscovery,
};
