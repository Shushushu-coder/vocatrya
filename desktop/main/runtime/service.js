// Phase C RuntimeStatusService — thin facade over the registry, detector,
// profile manager, and auth probe. This is the object the Electron IPC
// boundary talks to; it exposes ONLY registry-driven operations, never a
// generic "run this command" surface.
const {
  getRuntimeDefinition,
  isRegisteredBackendKind,
  listRuntimeDefinitions,
} = require("./registry");
const { detectRuntimeAsync } = require("./detector");
const { probeRuntimeAuthState } = require("./auth-probe");
const { RuntimeProfileManager } = require("./profiles");
const { createRuntimeUpdateChecker } = require("./update-check");
const {
  applySupportFor,
  createRuntimeUpdateApplier,
  requiredVersionFor,
} = require("./update-apply");
const {
  getAccountRuntimeCapabilities,
} = require("./capabilities");
const { getCapabilityCache } = require("./runtime-capability-cache");

// Cache-managed runtimes (Devin) report the capability verdict of the
// INSTALLED build (runtime-capability-cache.js), so the UI sees the same
// verified-version binding the desktop gates enforce. Others are static.
async function overlayCapabilities(backendKind, capabilityCache, detect) {
  const base = getAccountRuntimeCapabilities(backendKind);
  if (!base || !capabilityCache || !capabilityCache.manages(backendKind)) {
    return base;
  }
  let version = null;
  try {
    version = (await detect(backendKind))?.version ?? null;
  } catch {
    version = null;
  }
  return capabilityCache.overlayDescriptor(base, version);
}

async function summarizeDefinition(definition, capabilityCache, detect) {
  return {
    backendKind: definition.backendKind,
    runtimeVendor: definition.runtimeVendor,
    supportedAccountProviders: definition.supportedAccountProviders.slice(),
    displayName: definition.displayName,
    profileStrategy: definition.profile.strategy,
    // The consolidated capability descriptor — the UI and any future
    // execution surface read capabilities ONLY from here, never by
    // branching on backendKind.
    capabilities: await overlayCapabilities(definition.backendKind, capabilityCache, detect),
  };
}

// createRuntimeStatusService({ profilesRoot, deps })
// deps are injected for tests: { platform, env, spawnSyncImpl, existsSyncImpl, runner }
function createRuntimeStatusService({ profilesRoot, deps = {} } = {}) {
  const mac = (deps.platform || process.platform) === "darwin";
  const { macMethods } = require("./mac");
  const profileManager = new RuntimeProfileManager({ profilesRoot });
  // One checker per service instance: its upstream cache lives as long as
  // the main process's service (created once at startup).
  const updateChecker = createRuntimeUpdateChecker(deps);
  const updateApplier = createRuntimeUpdateApplier(deps);
  const capabilityCache =
    deps.capabilityCache || getCapabilityCache(profilesRoot);

  function assertKnown(backendKind) {
    if (!isRegisteredBackendKind(backendKind)) {
      const error = new Error(`Unknown runtime backendKind: ${backendKind}`);
      error.code = "UNKNOWN_BACKEND_KIND";
      throw error;
    }
  }

  return {
    profileManager,

    async listRuntimes() {
      return Promise.all(
        listRuntimeDefinitions().map((definition) =>
          summarizeDefinition(definition, capabilityCache, (kind) =>
            this.detectRuntime(kind),
          ),
        ),
      );
    },

    async detectRuntime(backendKind) {
      assertKnown(backendKind);
      return detectRuntimeAsync(backendKind, deps);
    },

    async getRuntimeVersion(backendKind) {
      const detected = await this.detectRuntime(backendKind);
      return {
        backendKind,
        installed: detected.installed,
        version: detected.version ?? null,
        state: detected.state,
      };
    },

    // Composite status: install state + optional auth probe when a managed
    // profile is supplied. Runtime state and AIConnection.status stay
    // separate by design — this service reports runtime truth only.
    async getRuntimeStatus(backendKind, { runtimeProfileRef } = {}) {
      // Validate the ref before anything else — a malformed or traversal-
      // shaped ref is a bad request even when the runtime is not installed.
      const profileDir = runtimeProfileRef
        ? profileManager.resolveProfileDir(runtimeProfileRef)
        : null;
      const detected = await this.detectRuntime(backendKind);
      const status = { ...detected, authState: null };
      if (!detected.installed || !profileDir) return status;
      if (!profileManager.profileExists(runtimeProfileRef)) {
        status.authState = "UNKNOWN";
        return status;
      }
      const probe = await probeRuntimeAuthState({
        backendKind,
        executablePath: detected.executablePath,
        profileDir,
        baseEnv: deps.env,
        runner: deps.runner,
        spawnImpl: deps.spawnImpl,
        terminateImpl: deps.terminateImpl,
      });
      status.authState = probe.authState;
      return status;
    },

    // The consolidated capability descriptor for one runtime — the unified
    // query entry for Settings and future execution surfaces.
    async getRuntimeCapabilities(backendKind) {
      assertKnown(backendKind);
      return overlayCapabilities(backendKind, capabilityCache, (kind) =>
        this.detectRuntime(kind),
      );
    },

    // Structured install/update metadata only. Phase C does not execute
    // installers — executionEnabled stays false until a dedicated, audited
    // installer service lands.
    getInstallInfo(backendKind) {
      assertKnown(backendKind);
      const definition = getRuntimeDefinition(backendKind);
      return {
        backendKind,
        executionEnabled: false,
        methods: mac ? macMethods(definition) : definition.install.methods,
      };
    },

    getUpdateInfo(backendKind) {
      assertKnown(backendKind);
      const definition = getRuntimeDefinition(backendKind);
      return {
        backendKind,
        executionEnabled: false,
        methods: mac ? macMethods(definition) : definition.update.methods,
      };
    },

    // Real online update check — the single service behind both the
    // automatic mount-time check and the manual recheck. Never executes
    // an update; reports current/available versions, the check verdict
    // with its timestamp, and the exact-version compatibility axis.
    async checkRuntimeUpdate(backendKind, { force } = {}) {
      assertKnown(backendKind);
      // Warm (or reuse) the asynchronous detector cache first. update-check's
      // existing synchronous facade then reads the fresh memory entry instead
      // of creating child processes on the Electron main thread.
      const detected = await this.detectRuntime(backendKind);
      const result = await updateChecker.checkRuntimeUpdate(backendKind, {
        force,
      });
      // Compose the execution surface: the strict capability-required
      // version (e.g. Codex native-session 0.169.0) and which targets this
      // install flavor can actually run — the renderer renders buttons
      // from this, never guesses commands itself.
      const definition = getRuntimeDefinition(backendKind);
      return {
        ...result,
        requiredVersion: requiredVersionFor(backendKind),
        ...(mac
          ? { methods: macMethods(definition), recovery: null, apply: { canLatest: false, canRequired: false } }
          : { apply: applySupportFor(definition, detected) }),
      };
    },

    // Audited one-click update execution. The renderer chooses only
    // backendKind + a target enum ("latest" | "required"); the package,
    // command, and pinned version all resolve from registry/certification
    // constants inside update-apply.js — never from renderer strings.
    async applyRuntimeUpdate(backendKind, { target } = {}) {
      assertKnown(backendKind);
      if (mac) return { ok: false, code: "UNSUPPORTED_PLATFORM" };
      return updateApplier.applyRuntimeUpdate(backendKind, { target });
    },
  };
}

module.exports = { createRuntimeStatusService };
