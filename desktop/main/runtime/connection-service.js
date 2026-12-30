// Phase D/E AIConnection orchestrator — the only place account-login
// operations are coordinated.
//
// Boundaries this module enforces:
// - The renderer supplies ONLY {backendKind|connectionId, ticket, model?}.
//   Tickets are single-use proofs minted by an authenticated backend action;
//   they bind the userId (and for connection ops, the connectionId) so the
//   renderer can never drive operations on someone else's connection.
// - The provider runtime owns authentication. We spawn the vendor's
//   documented login/logout/status/print commands inside the managed
//   profile env and never read credential files.
// - AIConnection rows are mutated ONLY by the backend through the internal
//   loopback client, after the runtime verified the outcome.
// - One-shot processes go through runRuntimeCommand: shell:false,
//   capped output, timeout/abort support, sanitized capture.
// - Foreground Codex streaming may reuse a persistent app-server child.
//   That child uses the same invocation builder and is still shell:false.
//   Abort, timeout, and fatal protocol errors retire it.
//
// Phase E refactor: provider specifics live behind a small adapter
// contract (codex.js / claude.js). This module coordinates tickets,
// guards, pending profiles, and outcome reporting — it contains no
// provider-specific command knowledge.
const fs = require("node:fs");
const { createHash } = require("node:crypto");
const { resolveCodexInstalls } = require("./codex-install");
const { NATIVE_MIN_VERSION, NATIVE_VERSION, NATIVE_VERIFIED_VERSIONS, NATIVE_MODELS, NATIVE_CONFIG_HASH, isNativeVersionSupported, nativeSessionReady, runNativeSession } = require("./native-session");
const {
  sanitizeBusinessMcpDescriptor,
  sanitizeBusinessTurnContext,
} = require("./business-mcp-stream");
const { writeGitDiscoveryBoundary } = require("./git-boundary");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { getRuntimeDefinition } = require("./registry");
const {
  bundleEntrypointArgs,
  detectRuntime,
  findRuntimeExecutable,
  probeRuntimeVersion,
} = require("./detector");
const { runRuntimeCommand } = require("./runner");
const { RuntimeProfileManager } = require("./profiles");
const { AUTH_PROBE_TIMEOUT_MS } = require("./auth-probe");
const {
  getAccountRuntimeCapabilities,
  streamingRuntimeVersionMatches,
  LOGIN_INTERACTIONS,
} = require("./capabilities");
const { getCapabilityCache } = require("./runtime-capability-cache");
const { runRuntimeCapabilityProbe } = require("./runtime-capability-probe");
const { sanitizeMediaAttachments } = require("./media-input");
const { CODEX_BACKEND_KIND, codexAdapter } = require("./codex");
const {
  createCodexPersistentRuntimeManager,
} = require("./codex-persistent-runtime");
const { CLAUDE_BACKEND_KIND, claudeAdapter } = require("./claude");
const { CURSOR_BACKEND_KIND, cursorAdapter } = require("./cursor");
const { GROK_BACKEND_KIND, grokAdapter } = require("./grok");
const { OPENCODE_BACKEND_KIND, opencodeAdapter } = require("./opencode");
const { DEVIN_BACKEND_KIND, devinAdapter } = require("./devin");
const { ANTIGRAVITY_BACKEND_KIND, antigravityAdapter } = require("./antigravity");

const LOGIN_TIMEOUT_MS = 10 * 60 * 1000; // browser auth is user-paced
const LOGOUT_TIMEOUT_MS = 30 * 1000;
const MODELS_TIMEOUT_MS = 20 * 1000;
const SMOKE_TIMEOUT_MS = 120 * 1000;
const EXEC_TIMEOUT_MS = 120 * 1000;
const EXEC_MAX_TIMEOUT_MS = 300 * 1000;

// Implemented account-login runtimes. Each adapter owns its login guard
// key (`<vendor>:login`) so a login process per runtime can run in
// parallel while same-runtime logins stay serialized — the CLIs bind
// fixed local callback resources that would otherwise collide.
// Multi-provider runtimes (OpenCode) expose forAccountProvider() so the
// account provider is bound only after the minted ticket / connection row
// has been resolved — never from raw renderer input.
const PROVIDER_ADAPTERS = Object.freeze({
  [CODEX_BACKEND_KIND]: codexAdapter,
  [CLAUDE_BACKEND_KIND]: claudeAdapter,
  [CURSOR_BACKEND_KIND]: cursorAdapter,
  [GROK_BACKEND_KIND]: grokAdapter,
  [OPENCODE_BACKEND_KIND]: opencodeAdapter,
  [DEVIN_BACKEND_KIND]: devinAdapter,
  [ANTIGRAVITY_BACKEND_KIND]: antigravityAdapter,
});

// The consolidated ACCOUNT_LOGIN error taxonomy — kept in exact parity
// with AI_CONNECTION_OP_ERROR_CODES in src/lib/ai/connections.ts (pinned
// by the consolidation tests). Provider-specific detail travels in diag
// metadata, never as new per-provider codes.
const CONNECTION_OP_CODES = Object.freeze({
  RUNTIME_NOT_INSTALLED: "RUNTIME_NOT_INSTALLED",
  RUNTIME_BROKEN: "RUNTIME_BROKEN",
  RUNTIME_UPDATE_REQUIRED: "RUNTIME_UPDATE_REQUIRED",
  LOGIN_ALREADY_IN_PROGRESS: "LOGIN_ALREADY_IN_PROGRESS",
  CONNECTION_BUSY: "CONNECTION_BUSY",
  LOGIN_CANCELLED: "LOGIN_CANCELLED",
  LOGIN_TIMEOUT: "LOGIN_TIMEOUT",
  LOGIN_FAILED: "LOGIN_FAILED",
  AUTH_NOT_CONFIRMED: "AUTH_NOT_CONFIRMED",
  AUTH_METHOD_UNVERIFIED: "AUTH_METHOD_UNVERIFIED",
  UNSUPPORTED_AUTH_METHOD: "UNSUPPORTED_AUTH_METHOD",
  PROVIDER_POLICY_RESTRICTED: "PROVIDER_POLICY_RESTRICTED",
  REAUTH_REQUIRED: "REAUTH_REQUIRED",
  ACCOUNT_IDENTITY_CONFLICT: "ACCOUNT_IDENTITY_CONFLICT",
  UNSUPPORTED_PROVIDER_RUNTIME_COMBINATION:
    "UNSUPPORTED_PROVIDER_RUNTIME_COMBINATION",
  CONNECTION_NOT_FOUND: "CONNECTION_NOT_FOUND",
  CONNECTION_ARCHIVED: "CONNECTION_ARCHIVED",
  MODEL_DISCOVERY_UNAVAILABLE: "MODEL_DISCOVERY_UNAVAILABLE",
  MODEL_UNAVAILABLE: "MODEL_UNAVAILABLE",
  PERMISSION_BOUNDARY_NOT_READY: "PERMISSION_BOUNDARY_NOT_READY",
  TOOL_BRIDGE_UNAVAILABLE: "TOOL_BRIDGE_UNAVAILABLE",
  TOOLS_NOT_SUPPORTED: "TOOLS_NOT_SUPPORTED",
  INFERENCE_FAILED: "INFERENCE_FAILED",
  UNSUPPORTED_BACKEND: "UNSUPPORTED_BACKEND",
  INVALID_TICKET: "INVALID_TICKET",
  BACKEND_UNAVAILABLE: "BACKEND_UNAVAILABLE",
  // TEXT_ONLY execution gates — kept in parity with the backend
  // AI_CONNECTION_OP_ERROR_CODES.
  CONNECTION_DISCONNECTED: "CONNECTION_DISCONNECTED",
  CONNECTION_ERROR: "CONNECTION_ERROR",
  AI_EXECUTION_TIMEOUT: "AI_EXECUTION_TIMEOUT",
  // The structuredOutput payload could not be carried by this runtime's
  // invocation (e.g. inline schema exceeds the command-line budget).
  STRUCTURED_OUTPUT_UNSUPPORTED: "STRUCTURED_OUTPUT_UNSUPPORTED",
  // The runtime's structured-output mechanism has not completed real
  // managed verification (or the verified version no longer matches the
  // installed one). Business structured consumers fail closed here —
  // capability metadata decides, never a caller-supplied backend kind.
  STRUCTURED_OUTPUT_NOT_VERIFIED: "STRUCTURED_OUTPUT_NOT_VERIFIED",
});

function summarizeSanitizedStderr(rawStderr, maxChars = 500) {
  if (typeof rawStderr !== "string" || rawStderr.trim().length === 0) return null;
  const trimmed = rawStderr.trim();
  if (trimmed.length <= maxChars) return trimmed;
  const half = Math.floor(maxChars / 2) - 3;
  return `${trimmed.slice(0, half)}...${trimmed.slice(-half)}`;
}

// Runtime versions are vendor-specific (`1.0.106`, `1.5.27`, or Cursor's
// `2026.12.04-3564be9`). For the business bridge we compare only the first
// numeric triple; suffixes are build metadata, never a semantic downgrade.
function compareRuntimeVersionTriple(actual, minimum) {
  const parse = (value) => {
    const match = typeof value === "string" ? value.match(/(\d+)\.(\d+)\.(\d+)/) : null;
    return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
  };
  const a = parse(actual);
  const b = parse(minimum);
  if (!a || !b) return null;
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index] - b[index];
  }
  return 0;
}

const TOOLS_UNSUPPORTED_OUTPUT_RE =
  /does not support tools?(?: use| calling)?|tool (use|calling) (is )?not supported|no endpoints found that support tool use|function calling (is )?not supported|tools are not supported/i;
const BUSINESS_BRIDGE_OUTPUT_RE =
  /vocatrya_business|mcp (server|client|handshake)|streamable http|401 unauthorized|403 forbidden|invalid bearer|bearer token|econnrefused|socket hang up/i;

// The CLI owns tool/protocol support once a business turn starts. Classify
// only explicit vendor evidence; raw stderr/stdout still never crosses the
// boundary. Absence of a match remains generic INFERENCE_FAILED.
function classifyBusinessProcessFailure(result) {
  const output = `${result?.stderr || ""}\n${result?.stdout || ""}`.slice(0, 32 * 1024);
  if (TOOLS_UNSUPPORTED_OUTPUT_RE.test(output)) return "TOOLS_NOT_SUPPORTED";
  if (BUSINESS_BRIDGE_OUTPUT_RE.test(output)) return "TOOL_BRIDGE_UNAVAILABLE";
  return null;
}

function passthroughBusinessTerminalCode(code) {
  return [
    "STREAM_COMPLETION_INCONSISTENT",
    "ACP_MCP_HTTP_UNSUPPORTED",
    "CLI_BUSINESS_UNEXPECTED_TOOL",
    "CLI_BUSINESS_PROTOCOL_VIOLATION",
    "TOOL_BRIDGE_UNAVAILABLE",
    "TOOLS_NOT_SUPPORTED",
  ].includes(code);
}

function createConnectionService({
  profilesRoot,
  smokeWorkRoot,
  execWorkRoot,
  backend,
  deps = {},
  loginTimeoutMs = LOGIN_TIMEOUT_MS,
  statusTimeoutMs = AUTH_PROBE_TIMEOUT_MS,
  logoutTimeoutMs = LOGOUT_TIMEOUT_MS,
  modelsTimeoutMs = MODELS_TIMEOUT_MS,
  smokeTimeoutMs = SMOKE_TIMEOUT_MS,
  execTimeoutMs = EXEC_TIMEOUT_MS,
  diag = () => {},
} = {}) {
  if (!backend || typeof backend.resolveTicket !== "function") {
    throw new Error("A backend client with resolveTicket is required");
  }
  const profileManager = new RuntimeProfileManager({ profilesRoot });
  const runner = deps.runner || runRuntimeCommand;
  // Per-version capability snapshots (see runtime-capability-cache.js). For
  // cache-managed runtimes (Devin) this — not a version string — decides
  // whether streaming / structured output may run.
  const capabilityCache =
    deps.capabilityCache || getCapabilityCache(profilesRoot);
  const persistentCwdRoot = execWorkRoot || smokeWorkRoot;
  const codexPersistentRuntime =
    deps.persistentCodexRuntime === false
      ? null
      : deps.persistentCodexRuntime ||
        (persistentCwdRoot
          ? createCodexPersistentRuntimeManager({
              spawnImpl: deps.spawnImpl,
              terminateImpl: deps.terminateImpl,
              now: deps.now,
              diag,
              stableCwd: path.join(persistentCwdRoot, "codex-persistent"),
              buildInvocation: (input) =>
                codexAdapter.buildStreamingInvocation(input),
            })
          : null);
  const activeOps = new Map(); // guard key -> AbortController
  const nativeRuns = new Set();
  let nativeDisposed = false;
  // In-flight TEXT_ONLY execs per connection. Execs may run concurrently
  // on the same connection, but lifecycle ops (disconnect/reconnect/
  // verify/listModels/smoke) must not mutate the shared runtime profile
  // underneath them — a `conn:` guard key is therefore also considered
  // busy while any exec count is non-zero.
  const execCounts = new Map(); // connectionId -> in-flight count

  const fail = (code, extra) => ({ ok: false, code, ...(extra || {}) });

  // Renderer-visible operation state is owned here, not in the component
  // tree. Several guard keys can point at one logical operation (notably
  // reconnect: conn:<id> + ticket:<t> + <runtime>:login), so the map still
  // stores controllers while this registry carries the shared metadata,
  // key ownership, and a completion promise used by login preemption.
  const PUBLIC_OPERATION_TYPES = new Set([
    "login",
    "reconnect",
    "disconnect",
    "verify",
    "listModels",
    "smoke",
  ]);
  const operationRecords = new Map(); // operation id -> record
  const operationByController = new Map(); // AbortController -> record
  let nextOperationId = 1;

  function isPublicOperation(record) {
    return Boolean(record && PUBLIC_OPERATION_TYPES.has(record.operation));
  }

  function snapshotOperation(record) {
    return {
      backendKind: record.backendKind ?? null,
      accountProvider: record.accountProvider ?? null,
      connectionId: record.connectionId ?? null,
      operation: record.operation,
      phase: record.phase,
      startedAt: record.startedAt,
      oauthUrl: record.oauthUrl ?? null,
      browserOpened: record.browserOpened === true,
    };
  }

  function listOperations() {
    return [...operationRecords.values()]
      .filter(isPublicOperation)
      .map(snapshotOperation);
  }

  function emitOperationState() {
    if (typeof deps.notifyOperationState !== "function") return;
    try {
      deps.notifyOperationState(listOperations());
    } catch {
      // State notification is observability only; it must never break the op.
    }
  }

  function updateOperation(controller, patch) {
    const record = operationByController.get(controller);
    if (!record) return;
    Object.assign(record, patch);
    if (isPublicOperation(record)) emitOperationState();
  }

  function finishOperationRecord(record) {
    if (!record || record.finished) return;
    record.finished = true;
    operationRecords.delete(record.id);
    operationByController.delete(record.controller);
    record.finish();
    if (isPublicOperation(record)) emitOperationState();
  }

  function acquire(keys, meta = {}, existingController = null) {
    const controller = existingController || new AbortController();
    for (const key of keys) {
      const active = activeOps.get(key);
      if (active && active !== controller) return null;
      if (
        active !== controller &&
        key.startsWith("conn:") &&
        (execCounts.get(key.slice(5)) ?? 0) > 0
      ) {
        return null;
      }
    }
    let record = operationByController.get(controller);
    if (!record) {
      record = {
        id: nextOperationId++,
        controller,
        keys: new Set(),
        operation: meta.operation || "internal",
        backendKind: meta.backendKind ?? null,
        accountProvider: meta.accountProvider ?? null,
        connectionId: meta.connectionId ?? null,
        phase: meta.phase || "starting",
        startedAt: new Date().toISOString(),
        oauthUrl: null,
        browserOpened: false,
        finished: false,
      };
      record.done = new Promise((resolve) => {
        record.finish = resolve;
      });
      operationRecords.set(record.id, record);
      operationByController.set(controller, record);
    } else {
      if (meta.backendKind !== undefined) record.backendKind = meta.backendKind;
      if (meta.accountProvider !== undefined) {
        record.accountProvider = meta.accountProvider;
      }
      if (meta.connectionId !== undefined) record.connectionId = meta.connectionId;
      if (meta.operation && record.operation === "internal") {
        record.operation = meta.operation;
      }
    }
    for (const key of keys) {
      activeOps.set(key, controller);
      record.keys.add(key);
    }
    if (isPublicOperation(record)) emitOperationState();
    return controller;
  }

  function execAcquire(connectionId) {
    execCounts.set(connectionId, (execCounts.get(connectionId) ?? 0) + 1);
  }

  function execRelease(connectionId) {
    const next = (execCounts.get(connectionId) ?? 1) - 1;
    if (next <= 0) execCounts.delete(connectionId);
    else execCounts.set(connectionId, next);
  }

  function release(keys) {
    const controllers = new Set();
    for (const key of keys) {
      const controller = activeOps.get(key);
      if (controller) controllers.add(controller);
      activeOps.delete(key);
    }
    for (const controller of controllers) {
      const record = operationByController.get(controller);
      if (!record) continue;
      for (const key of keys) record.keys.delete(key);
      if (record.keys.size === 0) finishOperationRecord(record);
    }
  }

  function inspectOperationConflicts(keys, ignoreController = null) {
    const recordsByController = new Map();
    let execBusy = false;
    for (const key of keys) {
      const controller = activeOps.get(key);
      if (controller && controller !== ignoreController) {
        const record = operationByController.get(controller);
        if (record) recordsByController.set(controller, record);
      }
      if (key.startsWith("conn:") && (execCounts.get(key.slice(5)) ?? 0) > 0) {
        execBusy = true;
      }
    }
    return { records: [...recordsByController.values()], execBusy };
  }

  function isLoginLikeOperation(record) {
    return record?.operation === "login" || record?.operation === "reconnect";
  }

  // Once the vendor process has exited the flow is in the bounded
  // verification/completion tail; preempting there buys nothing and can
  // discard an otherwise successful auth. Waiting-user phases are the
  // deadlock-prone part and are always preemptible by a fresh ticketed login.
  function isPreemptibleLoginOperation(record) {
    return isLoginLikeOperation(record) && record.phase !== "verifying";
  }

  async function preemptOperations(records) {
    const unique = [...new Set(records)].filter(
      (record) => record && !record.finished,
    );
    for (const record of unique) record.controller.abort();
    await Promise.allSettled(unique.map((record) => record.done));
  }

  // Preemption is only entered after the new ticket has already resolved.
  // A fresh login therefore never sacrifices an older flow for an invalid
  // or mistargeted request, while a valid retry can always clear a dead
  // browser/console wait instead of being locked out for ten minutes.
  async function acquireWithLoginPreemption(keys, meta = {}, existingController = null) {
    for (;;) {
      const controller = acquire(keys, meta, existingController);
      if (controller) return { controller };
      const conflicts = inspectOperationConflicts(keys, existingController);
      const nonLogin = conflicts.records.filter(
        (record) => !isLoginLikeOperation(record),
      );
      if (conflicts.execBusy || nonLogin.length > 0) {
        return { error: fail(CONNECTION_OP_CODES.CONNECTION_BUSY) };
      }
      const settledTail = conflicts.records.filter(
        (record) => !isPreemptibleLoginOperation(record),
      );
      if (settledTail.length > 0 || conflicts.records.length === 0) {
        return { error: fail(CONNECTION_OP_CODES.LOGIN_ALREADY_IN_PROGRESS) };
      }
      await preemptOperations(conflicts.records);
    }
  }

  function adapterFor(backendKind) {
    return PROVIDER_ADAPTERS[backendKind] || null;
  }

  // Binds the backend adapter to the account provider proven by the
  // minted ticket (login) or the persisted connection row (connection
  // ops). A pairing the runtime cannot authenticate binds to null —
  // never to a guessed provider.
  function bindAdapter(backendKind, accountProvider) {
    const adapter = adapterFor(backendKind);
    if (!adapter) return null;
    return typeof adapter.forAccountProvider === "function"
      ? adapter.forAccountProvider(accountProvider)
      : adapter;
  }

  // Runtime resolution that survives shim installs: findRuntimeExecutable
  // may return an extensionless/.cmd shim which cannot be spawned with
  // shell:false, so the adapter unwraps it to the real vendored binary
  // before the version probe decides READY vs BROKEN.
  // purpose: "default" (login/verify/models/smoke), "native", or "exec"
  // (streaming + structured exec, pinned to the capability-verified version).
  function resolveRuntime(adapter, purpose = "default") {
    const definition = getRuntimeDefinition(adapter.backendKind);
    if ((deps.platform || process.platform) === "darwin") {
      const status = detectRuntime(adapter.backendKind, deps);
      if (!status.installed) return { error: fail(CONNECTION_OP_CODES.RUNTIME_NOT_INSTALLED) };
      if (status.state !== "READY") return { error: fail(CONNECTION_OP_CODES.RUNTIME_BROKEN) };
      return { executable: status.executablePath, version: status.version };
    }
    let executable = null;
    if (definition.bundle) {
      // Bundle runtimes (cursor-agent) resolve authoritatively from the
      // versions dir — a PATH hit may be a launcher shim or an unrelated
      // product reusing the command name, so it is never trusted.
      executable = adapter.resolveExecutable(null, deps);
      if (!executable) {
        return { error: fail(CONNECTION_OP_CODES.RUNTIME_NOT_INSTALLED) };
      }
    } else if (adapter.backendKind === CODEX_BACKEND_KIND) {
      // The spawned binary IS the selected install: newest verified wins,
      // shims are already unwrapped to the vendored codex.exe.
      const found = resolveCodexInstalls(definition, deps);
      const listing = { installs: found.installs, verifiedVersions: found.verifiedVersions };
      const chosen = found.selections[purpose] || found.selected;
      if (!chosen) return { error: fail(CONNECTION_OP_CODES.RUNTIME_NOT_INSTALLED), ...listing };
      if (!chosen.ok) return { error: fail(CONNECTION_OP_CODES.RUNTIME_BROKEN), ...listing };
      return { executable: chosen.path, version: chosen.version, ...listing, selections: found.selections };
    } else {
      const rawPath = findRuntimeExecutable(definition, {
        platform: deps.platform || process.platform,
        env: deps.env || process.env,
        spawnSyncImpl: deps.spawnSyncImpl || spawnSync,
        existsSyncImpl: deps.existsSyncImpl || fs.existsSync,
      });
      if (!rawPath) {
        return { error: fail(CONNECTION_OP_CODES.RUNTIME_NOT_INSTALLED) };
      }
      executable = adapter.resolveExecutable(rawPath, deps);
      if (!executable) {
        return { error: fail(CONNECTION_OP_CODES.RUNTIME_BROKEN) };
      }
    }
    const version = probeRuntimeVersion(executable, definition, {
      env: deps.env || process.env,
      spawnSyncImpl: deps.spawnSyncImpl || spawnSync,
      argsPrefix: bundleEntrypointArgs(definition, executable),
    });
    if (!version.ok) {
      return {
        error: fail(
          version.code === "IDENTITY_MISMATCH"
            ? CONNECTION_OP_CODES.RUNTIME_NOT_INSTALLED
            : CONNECTION_OP_CODES.RUNTIME_BROKEN,
        ),
      };
    }
    return { executable, version: version.version };
  }


  // Cache-driven capability gate. Returns null when the capability is
  // verified for exactly this installed build, else the failure code.
  // PASS -> allow (fast path, no spawn). FAIL/UNVERIFIED -> refuse
  // ("runtime self-check failed"). Never judged -> run the one-time probe
  // through the adapter's production streaming/structured invocation, cache
  // the verdict, then decide. Runtimes outside the cache keep static gates.
  async function capabilityGate({
    adapter,
    runtime,
    profileDir,
    model,
    dimension,
    notVerifiedCode,
    signal,
  }) {
    if (!capabilityCache.manages(adapter.backendKind)) return null;
    const canProbeStreaming =
      typeof adapter.buildStreamingInvocation === "function" &&
      typeof adapter.createStreamParser === "function";
    const canProbeStructured =
      typeof adapter.buildStructuredInvocation === "function"
        ? typeof adapter.extractText === "function"
        : canProbeStreaming;
    if (
      (dimension === "streaming" && !canProbeStreaming) ||
      (dimension === "structured" && !canProbeStructured)
    ) {
      return notVerifiedCode;
    }
    const verdict = await capabilityCache.ensure(
      adapter.backendKind,
      runtime.version,
      dimension,
      async () => {
        const probeRoot = execWorkRoot || smokeWorkRoot;
        fs.mkdirSync(probeRoot, { recursive: true });
        const probeDir = fs.mkdtempSync(
          path.join(probeRoot, `${adapter.backendKind.toLowerCase()}-probe-`),
        );
        writeGitDiscoveryBoundary(probeDir);
        try {
          const verdicts = await runRuntimeCapabilityProbe({
            adapter,
            dimension,
            runner,
            executablePath: runtime.executable,
            profileDir,
            baseEnv: deps.env,
            workingDirectory: probeDir,
            model,
            signal,
            timeoutMs: deps.capabilityProbeTimeoutMs,
          });
          diag({
            operation: "capabilityProbe",
            backendKind: adapter.backendKind,
            version: runtime.version,
            dimension,
            streaming: verdicts?.streaming ?? (verdicts === null ? "ABORTED" : "UNPROBED"),
            structured: verdicts?.structured ?? (verdicts === null ? "ABORTED" : "UNPROBED"),
          });
          return verdicts;
        } finally {
          try {
            fs.rmSync(probeDir, { recursive: true, force: true });
          } catch {
            // Temp cleanup is best-effort.
          }
        }
      },
    );
    return verdict === "PASS" ? null : notVerifiedCode;
  }

  async function resolveOperation(ticket, expectedOperation, connectionId) {
    if (typeof ticket !== "string" || ticket.length === 0) {
      return { error: fail(CONNECTION_OP_CODES.INVALID_TICKET) };
    }
    let resolved;
    try {
      resolved = await backend.resolveTicket(ticket);
    } catch {
      return { error: fail(CONNECTION_OP_CODES.BACKEND_UNAVAILABLE) };
    }
    if (!resolved || resolved.ok !== true) {
      return {
        error: fail(resolved?.code || CONNECTION_OP_CODES.INVALID_TICKET),
      };
    }
    if (resolved.operation !== expectedOperation) {
      return { error: fail(CONNECTION_OP_CODES.INVALID_TICKET) };
    }
    if (!adapterFor(resolved.backendKind)) {
      return { error: fail(CONNECTION_OP_CODES.UNSUPPORTED_BACKEND) };
    }
    if (expectedOperation === "login") {
      // The minted ticket pins the account provider (server-validated);
      // the adapter binds it or the combination is refused.
      const adapter = bindAdapter(
        resolved.backendKind,
        resolved.accountProvider,
      );
      if (!adapter) {
        return {
          error: fail(
            CONNECTION_OP_CODES.UNSUPPORTED_PROVIDER_RUNTIME_COMBINATION,
          ),
        };
      }
      return { resolved, adapter };
    }
    const connection = resolved.connection;
    if (!connection || connection.id !== connectionId) {
      return { error: fail(CONNECTION_OP_CODES.CONNECTION_NOT_FOUND) };
    }
    // Defense in depth: the ticket's runtime must be the connection's
    // runtime — profile/provider bind to the row, never to the caller.
    if (resolved.backendKind !== connection.backendKind) {
      return { error: fail(CONNECTION_OP_CODES.INVALID_TICKET) };
    }
    // The persisted row is the provider source of truth for connection
    // ops — the renderer never re-states it.
    const adapter = bindAdapter(resolved.backendKind, connection.provider);
    if (!adapter) {
      return {
        error: fail(
          CONNECTION_OP_CODES.UNSUPPORTED_PROVIDER_RUNTIME_COMBINATION,
        ),
      };
    }
    return { resolved, connection, adapter };
  }

  async function probeAccountStatus(adapter, executable, profileDir, signal, allowInteractiveAuth = false) {
    // Adapters whose runtime has no one-shot status command (Grok: auth is
    // only observable through the ACP stdio handshake) expose probeAuth,
    // which drives the exchange itself under the same managed env.
    if (typeof adapter.probeAuth === "function") {
      return adapter.probeAuth({
        executablePath: executable,
        profileDir,
        baseEnv: deps.env,
        timeoutMs: statusTimeoutMs,
        signal,
        allowInteractiveAuth,
        spawnImpl: deps.spawnImpl,
        terminateImpl: deps.terminateImpl,
      });
    }
    const invocation = adapter.buildStatusInvocation({
      executablePath: executable,
      profileDir,
      baseEnv: deps.env,
    });
    const result = await runner({ ...invocation, timeoutMs: statusTimeoutMs });
    if (result.error || result.timedOut) {
      return { authState: "UNKNOWN", authMethod: null, accountIdentity: null };
    }
    return adapter.parseAuthStatus(result);
  }

  // Spawns the provider login command and waits. The CLI owns the auth
  // flow entirely (browser, console TUI, or device flow). When the
  // runtime cannot open a browser itself (e.g. grok login), the adapter's
  // extractLoginUrl pulls the vendor's authorize URL out of the raw
  // output stream and it is forwarded to the renderer via
  // deps.notifyOAuthUrl — the URL is the official authorization entry
  // point, not credential material, and it is never written to diag/logs.
  async function runLoginProcess(adapter, executable, profileDir, controller) {
    const invocation = adapter.buildLoginInvocation({
      executablePath: executable,
      profileDir,
      baseEnv: deps.env,
    });
    const interaction = getAccountRuntimeCapabilities(adapter.backendKind)?.login?.interaction;
    updateOperation(controller, {
      phase:
        interaction === LOGIN_INTERACTIONS.VISIBLE_CONSOLE
          ? "waiting_console"
          : "waiting_browser",
    });
    if (invocation.terminal && !deps.runner) {
      return require("./mac-terminal").runTerminalLogin(invocation, {
        signal: controller.signal, timeoutMs: loginTimeoutMs,
      });
    }
    let loginOutputBuffer = "";
    let urlSent = false;
    // Some CLIs print the authorize URL on stdout, others on stderr
    // (`grok login`); both streams feed the same bounded buffer.
    const observeChunk =
      typeof adapter.extractLoginUrl === "function"
        ? (chunk) => {
            if (urlSent || loginOutputBuffer.length > 64 * 1024) return;
            loginOutputBuffer += chunk;
            const url = adapter.extractLoginUrl(loginOutputBuffer);
            if (url) {
              urlSent = true;
              let browserOpened = false;
              if (typeof deps.openOAuthUrl === "function") {
                try {
                  browserOpened =
                    deps.openOAuthUrl({
                      backendKind: adapter.backendKind,
                      accountProvider: adapter.accountProvider,
                      url,
                    }) === true;
                } catch {
                  browserOpened = false;
                }
              }
              updateOperation(controller, {
                phase: "waiting_browser",
                oauthUrl: url,
                browserOpened,
              });
              if (typeof deps.notifyOAuthUrl === "function") {
                deps.notifyOAuthUrl({
                  backendKind: adapter.backendKind,
                  accountProvider: adapter.accountProvider,
                  url,
                });
              }
            }
          }
        : undefined;
    return runner({
      ...invocation,
      timeoutMs: loginTimeoutMs,
      signal: controller.signal,
      sanitize: true,
      onStdout: observeChunk,
      onStderr: observeChunk,
    });
  }

  function classifyLoginOutcome(adapter, loginResult, status, signal) {
    if (loginResult.aborted || signal.aborted) {
      return CONNECTION_OP_CODES.LOGIN_CANCELLED;
    }
    if (loginResult.timedOut) {
      return CONNECTION_OP_CODES.LOGIN_TIMEOUT;
    }
    if (loginResult.error || loginResult.exitCode !== 0) {
      return CONNECTION_OP_CODES.LOGIN_FAILED;
    }
    // The process finished — the adapter decides whether the verified auth
    // state is a real account login for this provider.
    return adapter.loginFailureCode(status);
  }

  async function startLogin({ backendKind, ticket } = {}) {
    const baseAdapter = adapterFor(backendKind);
    if (!baseAdapter) {
      return fail(CONNECTION_OP_CODES.UNSUPPORTED_BACKEND);
    }

    // The ticket is the authorization proof for preemption. Resolve and
    // validate it before touching any older browser wait: an unticketed or
    // mistargeted request can never kill a legitimate login, while a valid
    // retry is not locked out for ten minutes by a dead one.
    const resolved = await resolveOperation(ticket, "login");
    if (resolved.error) return resolved.error;
    if (resolved.resolved.backendKind !== baseAdapter.backendKind) {
      return fail(CONNECTION_OP_CODES.UNSUPPORTED_BACKEND);
    }
    // The provider-bound adapter — for multi-provider runtimes this is
    // the only object carrying provider-specific command knowledge.
    const adapter = resolved.adapter;

    // An org/device managed policy that forces a non-Claude.ai login
    // method is surfaced, never circumvented.
    const policy = adapter.checkLoginPolicy?.({
      platform: deps.platform || process.platform,
      env: deps.env || process.env,
      existsSyncImpl: deps.existsSyncImpl || fs.existsSync,
      readFileSyncImpl: deps.readFileSyncImpl || fs.readFileSync,
    });
    if (policy && policy.restricted) {
      diag({
        operation: "login",
        code: CONNECTION_OP_CODES.PROVIDER_POLICY_RESTRICTED,
        forcedLoginMethod: policy.forcedLoginMethod,
      });
      return fail(CONNECTION_OP_CODES.PROVIDER_POLICY_RESTRICTED);
    }

    const runtime = resolveRuntime(adapter);
    if (runtime.error) return runtime.error;

    const guardKeys = [baseAdapter.loginGuardKey, `ticket:${ticket}`];
    const acquired = await acquireWithLoginPreemption(guardKeys, {
      operation: "login",
      backendKind: adapter.backendKind,
      accountProvider: adapter.accountProvider ?? resolved.resolved.accountProvider ?? null,
      phase: "starting",
    });
    if (acquired.error) return acquired.error;
    const controller = acquired.controller;
    let pendingProfile = null;
    try {
      // The preemption await can yield before the older operation has even
      // spawned. If this controller was itself aborted in that race, never
      // launch a child whose abort listener would miss the already-fired
      // signal.
      if (controller.signal.aborted) {
        return fail(CONNECTION_OP_CODES.LOGIN_CANCELLED);
      }
      pendingProfile = profileManager.createProfile();
      const loginResult = await runLoginProcess(
        adapter,
        runtime.executable,
        pendingProfile.profileDir,
        controller,
      );
      updateOperation(controller, { phase: "verifying" });
      const status = await probeAccountStatus(
        adapter,
        runtime.executable,
        pendingProfile.profileDir,
        controller.signal,
        true,
      );
      const failure = classifyLoginOutcome(
        adapter,
        loginResult,
        status,
        controller.signal,
      );
      if (failure) {
        diag({
          operation: "login",
          code: failure,
          authState: status.authState,
          authMethod: status.authMethod,
        });
        return fail(failure);
      }

      // Provider-specific post-auth setup inside the managed profile
      // (Devin pins devin.org_id so `devin -p` never hits the interactive
      // organization picker). Best-effort — it never blocks the flow.
      if (typeof adapter.prepareSession === "function") {
        await adapter.prepareSession({
          executablePath: runtime.executable,
          profileDir: pendingProfile.profileDir,
          baseEnv: deps.env,
          runner,
          timeoutMs: statusTimeoutMs,
          signal: controller.signal,
        });
      }

      const complete = await backend.completeOperation(resolved.resolved.operationId, {
        outcome: "authenticated",
        // The adapter-verified provider — only a successful account-auth
        // classification reached this point, so this is proven, not
        // asserted. The backend re-validates it against the matrix.
        verifiedProvider: adapter.accountProvider,
        runtimeProfileRef: pendingProfile.runtimeProfileRef,
        accountIdentity: status.accountIdentity ?? null,
        ...(status.providerMetadata
          ? { providerMetadata: status.providerMetadata }
          : {}),
      });
      if (!complete || complete.ok !== true) {
        return fail(complete?.code || CONNECTION_OP_CODES.LOGIN_FAILED);
      }
      const profileRef = pendingProfile.runtimeProfileRef;
      pendingProfile = null; // ownership moved to the new AIConnection row
      diag({ operation: "login", code: "OK", runtimeProfileRef: profileRef });
      if (typeof deps.notifyAuthenticated === "function") {
        try {
          deps.notifyAuthenticated({
            operation: "login",
            backendKind: adapter.backendKind,
            accountProvider: adapter.accountProvider ?? null,
            connectionId: complete.connection?.id ?? null,
          });
        } catch {
          // Window restoration is a convenience, never part of auth correctness.
        }
      }
      return { ok: true, connection: complete.connection };
    } finally {
      release(guardKeys);
      if (pendingProfile) {
        // Failed/cancelled login leaves no zombie profile behind. A
        // just-terminated console login (`start /wait` detaches the TUI)
        // may still hold files inside the directory on Windows — deletion
        // is best-effort with short async retries rather than propagating
        // EPERM back to the renderer.
        const ref = pendingProfile.runtimeProfileRef;
        void (async () => {
          for (let attempt = 0; attempt < 3; attempt += 1) {
            try {
              profileManager.deleteProfile(ref);
              return;
            } catch {
              await new Promise((r) => setTimeout(r, 1000));
            }
          }
        })();
      }
    }
  }

  async function reconnect({ connectionId, ticket } = {}) {
    const guardKeys = [`conn:${connectionId}`, `ticket:${ticket}`];
    const initialConflicts = inspectOperationConflicts(guardKeys);
    const initialNonLogin = initialConflicts.records.filter(
      (record) => !isLoginLikeOperation(record),
    );
    if (initialConflicts.execBusy || initialNonLogin.length > 0) {
      return fail(CONNECTION_OP_CODES.CONNECTION_BUSY);
    }
    if (
      initialConflicts.records.some(
        (record) => !isPreemptibleLoginOperation(record),
      )
    ) {
      return fail(CONNECTION_OP_CODES.LOGIN_ALREADY_IN_PROGRESS);
    }

    // No conflict: keep the historical lock-before-resolve order so a busy
    // connection never consumes a ticket. Preemption path: resolve first,
    // because only a valid ticket may abort the abandoned browser wait.
    let controller = null;
    if (initialConflicts.records.length === 0) {
      controller = acquire(guardKeys, {
        operation: "reconnect",
        connectionId,
        phase: "starting",
      });
      if (!controller) return fail(CONNECTION_OP_CODES.CONNECTION_BUSY);
    }

    const loginGuardKeys = [];
    try {
      const resolved = await resolveOperation(ticket, "reconnect", connectionId);
      if (resolved.error) return resolved.error;
      const { adapter, connection } = resolved;
      const accountProvider = adapter.accountProvider ?? connection.provider ?? null;

      const runtime = resolveRuntime(adapter);
      if (runtime.error) return runtime.error;

      if (!controller) {
        const acquired = await acquireWithLoginPreemption(guardKeys, {
          operation: "reconnect",
          backendKind: adapter.backendKind,
          accountProvider,
          connectionId,
          phase: "starting",
        });
        if (acquired.error) return acquired.error;
        controller = acquired.controller;
      } else {
        updateOperation(controller, {
          backendKind: adapter.backendKind,
          accountProvider,
        });
      }

      const loginAcquired = await acquireWithLoginPreemption(
        [adapter.loginGuardKey],
        {
          operation: "reconnect",
          backendKind: adapter.backendKind,
          accountProvider,
          connectionId,
          phase: "starting",
        },
        controller,
      );
      if (loginAcquired.error) return loginAcquired.error;
      loginGuardKeys.push(adapter.loginGuardKey);
      if (controller.signal.aborted) {
        return fail(CONNECTION_OP_CODES.LOGIN_CANCELLED);
      }

      const profileDir = profileManager.ensureProfile(
        connection.runtimeProfileRef,
      );
      const loginResult = await runLoginProcess(
        adapter,
        runtime.executable,
        profileDir,
        controller,
      );
      updateOperation(controller, { phase: "verifying" });
      const status = await probeAccountStatus(
        adapter,
        runtime.executable,
        profileDir,
        controller.signal,
        true,
      );
      const failure = classifyLoginOutcome(
        adapter,
        loginResult,
        status,
        controller.signal,
      );

      if (
        !failure &&
        connection.accountIdentity &&
        status.accountIdentity &&
        connection.accountIdentity !== status.accountIdentity
      ) {
        // The re-auth landed on a different account. Never silently swap
        // identity — surface the conflict for explicit user action.
        await backend.completeOperation(resolved.resolved.operationId, {
          outcome: "identity_conflict",
          accountIdentity: status.accountIdentity,
        });
        return fail(CONNECTION_OP_CODES.ACCOUNT_IDENTITY_CONFLICT);
      }

      if (
        failure === CONNECTION_OP_CODES.LOGIN_CANCELLED ||
        failure === CONNECTION_OP_CODES.LOGIN_TIMEOUT
      ) {
        return fail(failure);
      }
      if (!failure) {
        if (typeof adapter.prepareSession === "function") {
          await adapter.prepareSession({
            executablePath: runtime.executable,
            profileDir,
            baseEnv: deps.env,
            runner,
            timeoutMs: statusTimeoutMs,
            signal: controller.signal,
          });
        }
        const complete = await backend.completeOperation(
          resolved.resolved.operationId,
          {
            outcome: "authenticated",
            accountIdentity:
              status.accountIdentity ?? connection.accountIdentity ?? null,
            ...(status.providerMetadata
              ? { providerMetadata: status.providerMetadata }
              : {}),
          },
        );
        if (!complete || complete.ok !== true) {
          return fail(complete?.code || CONNECTION_OP_CODES.LOGIN_FAILED);
        }
        if (typeof deps.notifyAuthenticated === "function") {
          try {
            deps.notifyAuthenticated({
              operation: "reconnect",
              backendKind: adapter.backendKind,
              accountProvider,
              connectionId,
            });
          } catch {
            // Window restoration is a convenience, never part of auth correctness.
          }
        }
        return { ok: true, connection: complete.connection };
      }
      // Process ran but no valid session materialized — report the
      // observed auth state so the row reflects reality
      // (REAUTH_REQUIRED / ERROR). A wrong-method session is reported as
      // UNKNOWN so it can never flip ACCOUNT_LOGIN to CONNECTED.
      const complete = await backend.completeOperation(
        resolved.resolved.operationId,
        {
          outcome: "auth_state",
          authState: adapter.reportableAuthState(status),
        },
      );
      const updated =
        complete && complete.ok === true ? complete.connection : null;
      return fail(
        status.authState === "AUTHENTICATED"
          ? failure
          : failure === CONNECTION_OP_CODES.AUTH_NOT_CONFIRMED
            ? CONNECTION_OP_CODES.REAUTH_REQUIRED
            : failure,
        updated ? { connection: updated } : undefined,
      );
    } finally {
      if (loginGuardKeys.length > 0) release(loginGuardKeys);
      release(guardKeys);
    }
  }

  async function disconnect({ connectionId, ticket } = {}) {
    const guardKeys = [`conn:${connectionId}`, `ticket:${ticket}`];
    const controller = acquire(guardKeys, {
      operation: "disconnect",
      connectionId,
      phase: "starting",
    });
    if (!controller) {
      return fail(CONNECTION_OP_CODES.CONNECTION_BUSY);
    }
    try {
      const resolved = await resolveOperation(ticket, "disconnect", connectionId);
      if (resolved.error) return resolved.error;
      const { adapter, connection } = resolved;

      // Best-effort official logout inside the connection's own profile.
      // If the runtime is gone the local disconnect still proceeds — the
      // connection row and profile ref are retained either way.
      const runtime = resolveRuntime(adapter);
      if (!runtime.error) {
        const profileDir = profileManager.ensureProfile(
          connection.runtimeProfileRef,
        );
        const invocation = adapter.buildLogoutInvocation({
          executablePath: runtime.executable,
          profileDir,
          baseEnv: deps.env,
        });
        const logout = await runner({
          ...invocation,
          timeoutMs: logoutTimeoutMs,
          signal: controller.signal,
        });
        diag({
          operation: "disconnect",
          logoutExitCode: logout.exitCode,
          timedOut: logout.timedOut,
        });
      }
      const complete = await backend.completeOperation(
        resolved.resolved.operationId,
        { outcome: "disconnected" },
      );
      if (!complete || complete.ok !== true) {
        return fail(complete?.code || CONNECTION_OP_CODES.BACKEND_UNAVAILABLE);
      }
      return { ok: true, connection: complete.connection };
    } finally {
      release(guardKeys);
    }
  }

  async function verify({ connectionId, ticket } = {}) {
    const guardKeys = [`conn:${connectionId}`, `ticket:${ticket}`];
    const controller = acquire(guardKeys, {
      operation: "verify",
      connectionId,
      phase: "starting",
    });
    if (!controller) {
      return fail(CONNECTION_OP_CODES.CONNECTION_BUSY);
    }
    try {
      const resolved = await resolveOperation(ticket, "verify", connectionId);
      if (resolved.error) return resolved.error;
      const { adapter, connection } = resolved;

      const runtime = resolveRuntime(adapter);
      if (runtime.error) return runtime.error; // runtime state stays separate

      const profileDir = profileManager.ensureProfile(
        connection.runtimeProfileRef,
      );
      // Explicit user-triggered verification is a post-login operation, so
      // adapters whose only auth evidence is an interactive-capable probe
      // (Antigravity ACP authenticate) may run it here. Passive/background
      // probes elsewhere still keep allowInteractiveAuth=false and never
      // launch a browser; the adapter bounds the exchange and teardown
      // kills the child tree on timeout/abort.
      const status = await probeAccountStatus(
        adapter,
        runtime.executable,
        profileDir,
        controller.signal,
        true,
      );
      const reported = adapter.reportableAuthState(status);
      const complete = await backend.completeOperation(
        resolved.resolved.operationId,
        { outcome: "auth_state", authState: reported },
      );
      if (!complete || complete.ok !== true) {
        return fail(complete?.code || CONNECTION_OP_CODES.BACKEND_UNAVAILABLE);
      }
      return { ok: true, connection: complete.connection, authState: reported };
    } finally {
      release(guardKeys);
    }
  }

  async function listModels({ connectionId, ticket } = {}) {
    const guardKeys = [`conn:${connectionId}`, `ticket:${ticket}`];
    const controller = acquire(guardKeys, {
      operation: "listModels",
      connectionId,
      phase: "starting",
    });
    if (!controller) {
      return fail(CONNECTION_OP_CODES.CONNECTION_BUSY);
    }
    try {
      const resolved = await resolveOperation(ticket, "listModels", connectionId);
      if (resolved.error) return resolved.error;
      const { adapter, connection } = resolved;

      const runtime = resolveRuntime(adapter, "models");
      if (runtime.error) return runtime.error;
      const profileDir = profileManager.ensureProfile(
        connection.runtimeProfileRef,
      );

      // The adapter decides between runtime discovery and a curated
      // fallback; either way the response is {id, displayName, source,
      // availability}[] — a catalog, never an entitlement claim.
      const catalog = await adapter.listModels({
        executablePath: runtime.executable,
        profileDir,
        baseEnv: deps.env,
        runner,
        timeoutMs: modelsTimeoutMs,
        signal: controller.signal,
      });
      if (catalog && catalog.ok === false) {
        return fail(
          catalog.code || CONNECTION_OP_CODES.MODEL_DISCOVERY_UNAVAILABLE,
        );
      }
      await backend.completeOperation(resolved.resolved.operationId, {
        outcome: "consumed",
      });
      return {
        ok: true,
        dynamicDiscoverySupported: catalog.dynamicDiscoverySupported === true,
        models: catalog.models,
      };
    } finally {
      release(guardKeys);
    }
  }

  async function runSmoke({ connectionId, ticket, model } = {}) {
    const guardKeys = [`conn:${connectionId}`, `ticket:${ticket}`];
    const controller = acquire(guardKeys, {
      operation: "smoke",
      connectionId,
      phase: "starting",
    });
    if (!controller) {
      return fail(CONNECTION_OP_CODES.CONNECTION_BUSY);
    }
    let workDir = null;
    try {
      const resolved = await resolveOperation(ticket, "smoke", connectionId);
      if (resolved.error) return resolved.error;
      const { adapter, connection } = resolved;

      const runtime = resolveRuntime(adapter);
      if (runtime.error) return runtime.error;
      const profileDir = profileManager.ensureProfile(
        connection.runtimeProfileRef,
      );

      // Provider-specific session prerequisites (Devin org pinning) —
      // best-effort, the smoke itself reports failure if they are unmet.
      if (typeof adapter.prepareSession === "function") {
        await adapter.prepareSession({
          executablePath: runtime.executable,
          profileDir,
          baseEnv: deps.env,
          runner,
          timeoutMs: statusTimeoutMs,
          signal: controller.signal,
        });
      }

      // Multi-provider runtimes must pin the smoke to the account
      // provider's route; adapters can normalize, refuse foreign routes,
      // or discover a model when none was supplied.
      let smokeModel = model;
      if (typeof adapter.resolveSmokeModel === "function") {
        const resolvedModel = await adapter.resolveSmokeModel({
          executablePath: runtime.executable,
          profileDir,
          baseEnv: deps.env,
          runner,
          timeoutMs: modelsTimeoutMs,
          signal: controller.signal,
          model,
        });
        if (resolvedModel.error) {
          return fail(resolvedModel.error);
        }
        smokeModel = resolvedModel.model;
      }

      fs.mkdirSync(smokeWorkRoot, { recursive: true });
      workDir = fs.mkdtempSync(
        path.join(smokeWorkRoot, `${adapter.backendKind.toLowerCase()}-smoke-`),
      );
      writeGitDiscoveryBoundary(workDir);
      const invocation = adapter.buildSmokeInvocation({
        executablePath: runtime.executable,
        profileDir,
        baseEnv: deps.env,
        workingDirectory: workDir,
        model: smokeModel,
      });
      const result = await runner({
        ...invocation,
        timeoutMs: smokeTimeoutMs,
        signal: controller.signal,
      });
      await backend.completeOperation(resolved.resolved.operationId, {
        outcome: "consumed",
      });
      if (result.aborted) return fail(CONNECTION_OP_CODES.LOGIN_CANCELLED);
      if (result.timedOut || result.error || result.exitCode !== 0) {
        diag({ operation: "smoke", exitCode: result.exitCode });
        return fail(CONNECTION_OP_CODES.INFERENCE_FAILED);
      }
      const { text, reportedError } = adapter.extractSmokeText({
        result,
        workDir,
      });
      if (reportedError) {
        diag({ operation: "smoke", exitCode: result.exitCode, reportedError });
        return fail(CONNECTION_OP_CODES.INFERENCE_FAILED);
      }
      return {
        ok: true,
        text,
        expected: adapter.smokeExpected,
        matched: text === adapter.smokeExpected,
      };
    } finally {
      release(guardKeys);
      if (workDir) {
        fs.rmSync(workDir, { recursive: true, force: true });
      }
    }
  }

  // Business TEXT_ONLY execution. Reached only through the authenticated
  // internal execution endpoint (backend → desktop), never through the
  // renderer IPC surface. The minted ticket is redeemed for the trusted
  // connection binding; the prompt is business data that rides the
  // adapter's locked-down one-shot invocation — piped stdin or a
  // --prompt-file inside the fresh Vocatrya-owned temp cwd, never an argv
  // element. No install, login, reconnect, file access, or
  // working-directory override is possible from here.
  // `verificationProbe` is an in-process-only flag for the structured-output
  // validation harness (scripts/structured-output-probe.mts) — it lets the
  // probe exercise runtimes whose structuredOutput.verification is still
  // PENDING. It is deliberately NOT part of the HTTP contract: execute-server
  // never forwards it, so backend business calls always run the gate.
  async function executeText({
    ticket,
    connectionId,
    model,
    prompt,
    attachments,
    structuredOutput,
    disableReasoning = false,
    maxOutputTokens,
    verificationProbe = false,
    timeoutMs,
    signal,
  } = {}) {
    const guardKeys = [`ticket:${ticket}`];
    const controller = acquire(guardKeys);
    if (!controller) {
      return fail(CONNECTION_OP_CODES.LOGIN_ALREADY_IN_PROGRESS);
    }
    // The caller's deadline also aborts the child process tree.
    const onExternalAbort = () => controller.abort();
    if (signal) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener("abort", onExternalAbort, { once: true });
    }
    if (typeof prompt !== "string" || prompt.length === 0) {
      return fail(CONNECTION_OP_CODES.INFERENCE_FAILED);
    }
    const sanitizedAttachments =
      attachments === undefined ? [] : sanitizeMediaAttachments(attachments);
    if (sanitizedAttachments === null) {
      return fail(CONNECTION_OP_CODES.INFERENCE_FAILED);
    }
    let workDir = null;
    const startedAt = Date.now();
    let execRegistered = false;
    // Once the ticket resolves, the operation is always reported complete —
    // the ticket is spent whether the invocation ran or a gate refused it.
    let completedOperationId = null;
    const completeResolved = async () => {
      if (!completedOperationId) return;
      try {
        await backend.completeOperation(completedOperationId, {
          outcome: "consumed",
        });
      } catch {
        // Completion is best-effort hygiene; the ticket TTL sweeps it.
      }
      completedOperationId = null;
    };
    try {
      const resolved = await resolveOperation(ticket, "executeText", connectionId);
      if (resolved.error) return resolved.error;
      const { adapter, connection } = resolved;
      completedOperationId = resolved.resolved.operationId;

      // Connection status is re-gated here even though the backend checked
      // it before minting — the row is the source of truth at run time.
      if (connection.status === "REAUTH_REQUIRED") {
        return fail(CONNECTION_OP_CODES.REAUTH_REQUIRED);
      }
      if (connection.status === "DISCONNECTED") {
        return fail(CONNECTION_OP_CODES.CONNECTION_DISCONNECTED);
      }
      if (connection.status !== "CONNECTED") {
        return fail(CONNECTION_OP_CODES.CONNECTION_ERROR);
      }

      // TEXT_ONLY readiness: the runtime must implement the lifecycle and
      // expose headless one-shot execution. This is the desktop-side
      // equivalent of checkTextOnlyExecutionReadiness — the descriptor is
      // resolved locally from the bound backendKind.
      const execCaps = getAccountRuntimeCapabilities(adapter.backendKind);
      if (!execCaps?.execution?.localOneShot) {
        return fail(CONNECTION_OP_CODES.PERMISSION_BOUNDARY_NOT_READY);
      }

      // Structured-output freeze: a business structured request may only
      // run on a runtime whose mechanism completed real managed
      // verification (verification === "PASS") for the version actually
      // installed. PENDING/FAIL/UNSUPPORTED runtimes — including ones
      // whose adapter mechanically supports a schema flag — are refused
      // here at the trusted boundary. Only the in-process verification
      // probe may bypass this.
      const structuredCaps = structuredOutput
        ? execCaps?.structuredOutput
        : null;
      const structuredByCache =
        Boolean(structuredOutput) &&
        capabilityCache.manages(adapter.backendKind);
      if (
        structuredOutput &&
        verificationProbe !== true &&
        (!structuredCaps ||
          structuredCaps.strategy === "UNSUPPORTED" ||
          (!structuredByCache && structuredCaps.verification !== "PASS"))
      ) {
        return fail(CONNECTION_OP_CODES.STRUCTURED_OUTPUT_NOT_VERIFIED);
      }

      execAcquire(connection.id);
      execRegistered = true;

      const runtime = resolveRuntime(adapter, "exec");
      if (runtime.error) return runtime.error;

      // The verified structured contract is bound to the probed version —
      // a different installed version is an unverified surface, never a
      // silent accept and never an automatic update.
      // Cache-managed runtimes are gated by the per-version capability
      // snapshot after the profile/model are ready (below); every other
      // runtime keeps the exact-version binding.
      if (
        structuredOutput &&
        !structuredByCache &&
        verificationProbe !== true &&
        runtime.version !== structuredCaps.verifiedRuntimeVersion
      ) {
        return fail(CONNECTION_OP_CODES.STRUCTURED_OUTPUT_NOT_VERIFIED);
      }
      const profileDir = profileManager.ensureProfile(
        connection.runtimeProfileRef,
      );

      if (typeof adapter.prepareSession === "function") {
        await adapter.prepareSession({
          executablePath: runtime.executable,
          profileDir,
          baseEnv: deps.env,
          runner,
          timeoutMs: statusTimeoutMs,
          signal: controller.signal,
        });
      }

      // Multi-provider runtimes validate/normalize the requested model
      // route; single-provider adapters pass the model through unchanged.
      let execModel = model;
      if (typeof adapter.resolveSmokeModel === "function") {
        const resolvedModel = await adapter.resolveSmokeModel({
          executablePath: runtime.executable,
          profileDir,
          baseEnv: deps.env,
          runner,
          timeoutMs: modelsTimeoutMs,
          signal: controller.signal,
          model,
        });
        if (resolvedModel.error) {
          return fail(resolvedModel.error);
        }
        execModel = resolvedModel.model;
      }

      if (structuredByCache && verificationProbe !== true) {
        const code = await capabilityGate({
          adapter,
          runtime,
          profileDir,
          model: execModel,
          dimension: "structured",
          notVerifiedCode: CONNECTION_OP_CODES.STRUCTURED_OUTPUT_NOT_VERIFIED,
          signal: controller.signal,
        });
        if (code) return fail(code);
      }

      const execRoot = execWorkRoot || smokeWorkRoot;
      fs.mkdirSync(execRoot, { recursive: true });
      workDir = fs.mkdtempSync(
        path.join(execRoot, `${adapter.backendKind.toLowerCase()}-exec-`),
      );
      writeGitDiscoveryBoundary(workDir);
      const invocationInput = {
        executablePath: runtime.executable,
        profileDir,
        baseEnv: deps.env,
        workingDirectory: workDir,
        model: execModel,
        prompt,
        ...(sanitizedAttachments.length > 0
          ? { attachments: sanitizedAttachments }
          : {}),
        ...(disableReasoning === true ? { disableReasoning: true } : {}),
        ...(typeof maxOutputTokens === "number" && Number.isSafeInteger(maxOutputTokens) && maxOutputTokens > 0
          ? { maxOutputTokens }
          : {}),
      };
      // Structured-output probe contract: when the request carries a
      // Vocatrya-owned schema and the adapter exposes a native schema
      // transport, the schema rides the invocation itself (e.g.
      // codex --output-schema <file inside the fresh workDir>). Prompt-only
      // runtimes ignore the payload — the schema is already inside the
      // prompt — and the result reports which strategy actually ran. Any
      // schema file the adapter materializes lives inside workDir and is
      // removed with it in the finally below.
      let structuredStrategy = null;
      let invocation;
      if (
        structuredOutput &&
        (!structuredOutput.schema ||
          typeof structuredOutput.schema !== "object" ||
          Array.isArray(structuredOutput.schema) ||
          typeof structuredOutput.schemaName !== "string" ||
          structuredOutput.schemaName.length === 0)
      ) {
        return fail(CONNECTION_OP_CODES.STRUCTURED_OUTPUT_UNSUPPORTED);
      }
      if (structuredOutput) {
        if (typeof adapter.buildStructuredInvocation === "function") {
          try {
            invocation = adapter.buildStructuredInvocation({
              ...invocationInput,
              schema: structuredOutput.schema,
              schemaName: structuredOutput.schemaName,
            });
          } catch {
            return fail(CONNECTION_OP_CODES.STRUCTURED_OUTPUT_UNSUPPORTED);
          }
          structuredStrategy = "NATIVE_JSON_SCHEMA";
        } else {
          invocation = adapter.buildTextInvocation(invocationInput);
          structuredStrategy = "PROMPT_AND_VALIDATE";
        }
      } else {
        invocation = adapter.buildTextInvocation(invocationInput);
      }
      const invocationParser = invocation.streamParser || null;
      if (invocationParser && structuredOutput) {
        // ACP-driven multimodal structured turns carry the schema in prompt.
        structuredStrategy = "PROMPT_AND_VALIDATE";
      }
      let acpDeltaText = "";
      let acpCompletedText = null;
      let acpError = false;
      const collectAcpEvents = (events) => {
        for (const event of events) {
          if (event.type === "text-delta" && typeof event.delta === "string") {
            acpDeltaText += event.delta;
          } else if (event.type === "completed") {
            if (typeof event.text === "string") acpCompletedText = event.text;
          } else if (event.type === "error") {
            acpError = true;
          }
        }
      };
      const result = invocationParser
        ? await runner({
            ...invocation,
            timeoutMs: Math.min(
              Math.max(timeoutMs ?? execTimeoutMs, 1_000),
              EXEC_MAX_TIMEOUT_MS,
            ),
            signal: controller.signal,
            binaryStdout: true,
            ...(typeof invocationParser.attachStdin === "function"
              ? { onStdinReady: (stdin) => invocationParser.attachStdin(stdin) }
              : {}),
            onStdout: (chunk) => {
              if (controller.signal.aborted) return;
              collectAcpEvents(invocationParser.push(chunk));
            },
          })
        : await runner({
            ...invocation,
            timeoutMs: Math.min(
              Math.max(timeoutMs ?? execTimeoutMs, 1_000),
              EXEC_MAX_TIMEOUT_MS,
            ),
            signal: controller.signal,
          });
      if (invocationParser && !result.aborted && !controller.signal.aborted) {
        collectAcpEvents(invocationParser.finish());
      }
      await completeResolved();
      if (result.timedOut) {
        diag({
          operation: "executeText",
          stage: "runtime_process",
          upstreamCode: CONNECTION_OP_CODES.AI_EXECUTION_TIMEOUT,
          httpStatus: null,
          elapsedMs: Date.now() - startedAt,
          backendKind: adapter.backendKind,
          provider: connection.provider,
          version: runtime.version,
          model: execModel,
          timedOut: true,
          aborted: result.aborted === true,
          stdoutLength: (result.stdout || "").length,
          stderrLength: (result.stderr || "").length,
          stderrSummary: summarizeSanitizedStderr(result.stderr),
          hasStructuredOutput: Boolean(structuredOutput),
          schemaName: structuredOutput?.schemaName || null,
        });
        return fail(CONNECTION_OP_CODES.AI_EXECUTION_TIMEOUT);
      }
      if (result.error || result.exitCode !== 0 || result.aborted) {
        diag({
          operation: "executeText",
          backendKind: adapter.backendKind,
          provider: connection.provider,
          executable: runtime.executable,
          version: runtime.version,
          model: execModel,
          cwd: workDir,
          exitCode: result.exitCode,
          signal: result.signal ?? null,
          timedOut: result.timedOut === true,
          aborted: result.aborted === true,
          stdoutLength: (result.stdout || "").length,
          stderrLength: (result.stderr || "").length,
          stderrSummary: summarizeSanitizedStderr(result.stderr),
          hasStructuredOutput: Boolean(structuredOutput),
          schemaByteLength: structuredOutput
            ? Buffer.byteLength(JSON.stringify(structuredOutput.schema))
            : 0,
          schemaName: structuredOutput?.schemaName || null,
        });
        return fail(CONNECTION_OP_CODES.INFERENCE_FAILED);
      }
      const { text, reportedError, stopReason } = invocationParser
        ? {
            text: (acpCompletedText ?? acpDeltaText).trim(),
            reportedError: acpError,
            stopReason: null,
          }
        : adapter.extractText({
            result,
            workDir,
          });
      if (reportedError || !text) {
        diag({
          operation: "executeText",
          backendKind: adapter.backendKind,
          provider: connection.provider,
          executable: runtime.executable,
          version: runtime.version,
          model: execModel,
          cwd: workDir,
          reportedError: reportedError === true,
          stdoutLength: (result.stdout || "").length,
          stderrLength: (result.stderr || "").length,
          stderrSummary: summarizeSanitizedStderr(result.stderr),
          hasStructuredOutput: Boolean(structuredOutput),
          hasExtractedText: Boolean(text),
        });
        return fail(CONNECTION_OP_CODES.INFERENCE_FAILED);
      }
      return {
        ok: true,
        text,
        provider: connection.provider,
        backendKind: adapter.backendKind,
        model: execModel,
        connectionId: connection.id,
        durationMs: Date.now() - startedAt,
        structuredStrategy,
        stopReason: typeof stopReason === "string" ? stopReason : null,
      };
    } finally {
      if (signal) signal.removeEventListener("abort", onExternalAbort);
      if (execRegistered) execRelease(connectionId);
      release(guardKeys);
      await completeResolved();
      if (workDir) {
        fs.rmSync(workDir, { recursive: true, force: true });
      }
    }
  }

  // Streaming TEXT_ONLY execution — in-process diagnostic/validation seam
  // for VOCATRYA_ACCOUNT_RUNTIME_STREAMING_VALIDATION. Same security
  // boundary as executeText (ticket → connection binding → managed profile
  // → locked-down invocation in a fresh Vocatrya-owned cwd, shell:false),
  // plus two additions:
  //   - the adapter's streaming invocation is observed live through the
  //     runner's binary stdout observer; the vendor stream is normalized
  //     into {text-delta|completed|error} events with arrival offsets and
  //     forwarded to the optional onEvent callback
  //   - the delta concatenation is reconciled against the canonical final
  //     text (vendor terminal event or adapter.extractText), so a
  //     completed run can never silently disagree with its own stream
  // Business gating mirrors the structured-output freeze: without
  // verificationProbe (in-process only) the runtime must carry
  // execution.streaming + streamingVerification PASS bound to the
  // installed version, otherwise STREAMING_NOT_VERIFIED. Abort resolves to
  // the stable ABORTED code — never generic INFERENCE_FAILED — and no
  // events are delivered after the terminal abort.
  async function executeTextStream({
    ticket,
    connectionId,
    model,
    prompt,
    attachments,
    onEvent,
    nativeBusinessMcp,
    businessTurn,
    verificationProbe = false,
    timeoutMs,
    signal,
  } = {}) {
    const guardKeys = [`ticket:${ticket}`];
    const controller = acquire(guardKeys);
    if (!controller) {
      return fail(CONNECTION_OP_CODES.LOGIN_ALREADY_IN_PROGRESS);
    }
    const onExternalAbort = () => controller.abort();
    if (signal) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener("abort", onExternalAbort, { once: true });
    }
    const earlyFail = (code) => {
      if (signal) signal.removeEventListener("abort", onExternalAbort);
      release(guardKeys);
      return fail(code);
    };
    if (typeof prompt !== "string" || prompt.length === 0) {
      return earlyFail(CONNECTION_OP_CODES.INFERENCE_FAILED);
    }
    const sanitizedAttachments =
      attachments === undefined ? [] : sanitizeMediaAttachments(attachments);
    if (sanitizedAttachments === null) {
      return earlyFail(CONNECTION_OP_CODES.INFERENCE_FAILED);
    }
    const hasBusinessBridge = nativeBusinessMcp !== undefined && nativeBusinessMcp !== null;
    const hasBusinessTurn = businessTurn !== undefined && businessTurn !== null;
    const businessMcp = hasBusinessBridge
      ? sanitizeBusinessMcpDescriptor(nativeBusinessMcp)
      : null;
    const businessTurnContext = businessMcp
      ? sanitizeBusinessTurnContext(businessTurn)
      : null;
    if (
      hasBusinessBridge !== hasBusinessTurn ||
      (hasBusinessBridge && (!businessMcp || !businessTurnContext))
    ) {
      return earlyFail(CONNECTION_OP_CODES.PERMISSION_BOUNDARY_NOT_READY);
    }
    let workDir = null;
    let runtimeMeta = null;
    const startedAt = Date.now();
    let execRegistered = false;
    let completedOperationId = null;
    const completeResolved = async () => {
      if (!completedOperationId) return;
      try {
        await backend.completeOperation(completedOperationId, {
          outcome: "consumed",
        });
      } catch {
        // Completion is best-effort hygiene; the ticket TTL sweeps it.
      }
      completedOperationId = null;
    };

    // Ordered normalized events with arrival offsets — the probe's timing
    // evidence (firstTextDeltaAt < completedAt) comes from these.
    const streamEvents = [];
    let deltaCount = 0;
    let deltaChunkCount = 0;
    let totalDeltaChars = 0;
    let firstDeltaOffsetMs = null;
    let lastDeltaOffsetMs = null;
    let completedOffsetMs = null;
    let terminalErrorCode = null;

    const emit = (event) => {
      const offsetMs = Date.now() - startedAt;
      if (
        event.type === "text-delta" &&
        typeof event.delta === "string" &&
        event.delta.length > 0
      ) {
        deltaCount += 1;
        totalDeltaChars += event.delta.length;
        if (firstDeltaOffsetMs === null) firstDeltaOffsetMs = offsetMs;
        lastDeltaOffsetMs = offsetMs;
      } else if (event.type === "completed") {
        completedOffsetMs = offsetMs;
      } else if (event.type === "error") {
        terminalErrorCode = event.code;
      }
      streamEvents.push({ ...event, offsetMs });
      // Observers are never called after abort — a late delta must not be
      // presented as delivered content.
      if (typeof onEvent === "function" && !controller.signal.aborted) {
        try {
          onEvent(event);
        } catch {
          // An observer failure must never break the run.
        }
      }
    };

    const streamStats = (extra) => ({
      deltaCount,
      deltaChunkCount,
      totalDeltaChars,
      firstDeltaOffsetMs,
      lastDeltaOffsetMs,
      completedOffsetMs,
      eventCount: streamEvents.length,
      ...(extra || {}),
    });

    const withRuntime = (payload) => {
      if (!runtimeMeta) return payload;
      const safe = { ...runtimeMeta, threadReuseHit: false };
      return {
        ...payload,
        runtime: safe,
        stream: payload.stream ? { ...payload.stream, ...safe } : payload.stream,
      };
    };

    try {
      const resolved = await resolveOperation(
        ticket,
        "executeText",
        connectionId,
      );
      if (resolved.error) return resolved.error;
      const { adapter, connection } = resolved;
      completedOperationId = resolved.resolved.operationId;
      if (businessMcp && adapter.supportsNativeBusinessMcp !== true) {
        return fail(CONNECTION_OP_CODES.PERMISSION_BOUNDARY_NOT_READY);
      }

      if (
        codexPersistentRuntime &&
        adapter.backendKind === CODEX_BACKEND_KIND &&
        (connection.status !== "CONNECTED" || connection.archivedAt)
      ) {
        codexPersistentRuntime.retireConnection(connection.id, "status");
      }
      if (connection.status === "REAUTH_REQUIRED") {
        return fail(CONNECTION_OP_CODES.REAUTH_REQUIRED);
      }
      if (connection.status === "DISCONNECTED") {
        return fail(CONNECTION_OP_CODES.CONNECTION_DISCONNECTED);
      }
      if (connection.status !== "CONNECTED") {
        return fail(CONNECTION_OP_CODES.CONNECTION_ERROR);
      }

      const execCaps = getAccountRuntimeCapabilities(adapter.backendKind);
      if (!execCaps?.execution?.localOneShot) {
        return fail(CONNECTION_OP_CODES.PERMISSION_BOUNDARY_NOT_READY);
      }
      // The adapter must actually expose a streaming path — a missing hook
      // is a mechanism gap, not a verification gap.
      if (
        typeof adapter.buildStreamingInvocation !== "function" ||
        typeof adapter.createStreamParser !== "function"
      ) {
        return fail("STREAM_PROTOCOL_UNSUPPORTED");
      }
      // Business gate (verificationProbe bypasses — in-process only, same
      // contract as the structured-output probe): streaming must be a
      // verified capability of the runtime version actually installed.
      // Cache-managed runtimes are verified per installed version via
      // capabilityGate below rather than static matrix flags.
      const streamingByCache = capabilityCache.manages(adapter.backendKind);
      if (
        !businessMcp &&
        verificationProbe !== true &&
        !streamingByCache &&
        (execCaps.execution.streaming !== true ||
          execCaps.execution.streamingVerification !== "PASS")
      ) {
        return fail("STREAMING_NOT_VERIFIED");
      }

      execAcquire(connection.id);
      execRegistered = true;

      const runtime = resolveRuntime(adapter, "exec");
      if (runtime.error) return runtime.error;
      if (
        !businessMcp &&
        verificationProbe !== true &&
        !streamingByCache &&
        !streamingRuntimeVersionMatches(
          execCaps.execution.streamingVerifiedRuntimeVersion,
          runtime.version,
        )
      ) {
        if (
          codexPersistentRuntime &&
          adapter.backendKind === CODEX_BACKEND_KIND &&
          connection.userId
        ) {
          codexPersistentRuntime.retireVersionSkew({
            userId: connection.userId,
            connectionId: connection.id,
            runtimeVersion: runtime.version,
          });
        }
        return fail("STREAMING_NOT_VERIFIED");
      }
      if (businessMcp && typeof adapter.nativeBusinessMcpMinVersion === "string") {
        const versionComparison = compareRuntimeVersionTriple(
          runtime.version,
          adapter.nativeBusinessMcpMinVersion,
        );
        if (versionComparison === null || versionComparison < 0) {
          return fail(CONNECTION_OP_CODES.RUNTIME_UPDATE_REQUIRED);
        }
      }
      const profileDir = profileManager.ensureProfile(
        connection.runtimeProfileRef,
      );

      if (typeof adapter.prepareSession === "function") {
        await adapter.prepareSession({
          executablePath: runtime.executable,
          profileDir,
          baseEnv: deps.env,
          runner,
          timeoutMs: statusTimeoutMs,
          signal: controller.signal,
        });
      }

      let execModel = model;
      if (typeof adapter.resolveSmokeModel === "function") {
        const resolvedModel = await adapter.resolveSmokeModel({
          executablePath: runtime.executable,
          profileDir,
          baseEnv: deps.env,
          runner,
          timeoutMs: modelsTimeoutMs,
          signal: controller.signal,
          model,
        });
        if (resolvedModel.error) {
          return fail(resolvedModel.error);
        }
        execModel = resolvedModel.model;
      }

      if (!businessMcp && streamingByCache && verificationProbe !== true) {
        const code = await capabilityGate({
          adapter,
          runtime,
          profileDir,
          model: execModel,
          dimension: "streaming",
          notVerifiedCode: "STREAMING_NOT_VERIFIED",
          signal: controller.signal,
        });
        if (code) {
          if (
            codexPersistentRuntime &&
            adapter.backendKind === CODEX_BACKEND_KIND &&
            connection.userId
          ) {
            codexPersistentRuntime.retireVersionSkew({
              userId: connection.userId,
              connectionId: connection.id,
              runtimeVersion: runtime.version,
            });
          }
          return fail(code);
        }
      }

      const execRoot = execWorkRoot || smokeWorkRoot;
      fs.mkdirSync(execRoot, { recursive: true });
      workDir = fs.mkdtempSync(
        path.join(execRoot, `${adapter.backendKind.toLowerCase()}-stream-`),
      );
      writeGitDiscoveryBoundary(workDir);
      const boundedTimeout = Math.min(
        Math.max(timeoutMs ?? execTimeoutMs, 1_000),
        EXEC_MAX_TIMEOUT_MS,
      );
      let result = null;
      let parserStats = {};
      const deliverStdoutEvents = (events) => {
        if (controller.signal.aborted) return;
        let producedDelta = false;
        for (const event of events) {
          if (
            event.type === "text-delta" &&
            typeof event.delta === "string" &&
            event.delta.length > 0
          ) {
            producedDelta = true;
          }
          emit(event);
        }
        if (producedDelta) deltaChunkCount += 1;
      };
      // Foreground Codex streaming reuses one app-server per isolation
      // key. A busy key gets an isolated one-shot child so a second
      // conversation is not queued behind the first generation. Summary
      // and structured exec never enter this branch.
      const usePool =
        codexPersistentRuntime &&
        adapter.backendKind === CODEX_BACKEND_KIND &&
        typeof connection.userId === "string" &&
        connection.userId.length > 0;
      if (usePool) {
        const lease = await codexPersistentRuntime.acquire({
          userId: connection.userId,
          connectionId: connection.id,
          resolvedModel: execModel,
          runtimeVersion: runtime.version,
          runtimeProfileRef: connection.runtimeProfileRef,
          executablePath: runtime.executable,
          profileDir,
          baseEnv: deps.env,
          status: connection.status,
          archived: Boolean(connection.archivedAt),
          timeoutMs: boundedTimeout,
          signal: controller.signal,
        });
        runtimeMeta = lease.meta || null;
        if (lease.kind === "aborted") {
          result = { aborted: true, timedOut: false, exitCode: null, error: null };
        } else if (lease.kind === "failed") {
          result = {
            aborted: false,
            timedOut: lease.timedOut === true,
            exitCode: lease.timedOut ? null : 1,
            error: lease.timedOut ? null : "persistent-runtime-failed",
          };
        } else if (lease.kind === "fresh" || lease.kind === "reuse") {
          result = await codexPersistentRuntime.runTurn(lease.entry, {
            prompt,
            model: execModel,
            workingDirectory: workDir,
            ...(sanitizedAttachments.length > 0
              ? { attachments: sanitizedAttachments }
              : {}),
            timeoutMs: boundedTimeout,
            signal: controller.signal,
            onEvent: (event) => deliverStdoutEvents([event]),
          });
        }
      }
      if (!result) {
        const buildInvocation =
          businessMcp && typeof adapter.buildBusinessMcpInvocation === "function"
            ? adapter.buildBusinessMcpInvocation
            : adapter.buildStreamingInvocation;
        const invocation = buildInvocation({
          ...(businessMcp
            ? {
                nativeBusinessMcp: businessMcp,
                businessTurn: businessTurnContext,
              }
            : {}),
          executablePath: runtime.executable,
          profileDir,
          baseEnv: deps.env,
          workingDirectory: workDir,
          model: execModel,
          prompt,
          ...(sanitizedAttachments.length > 0
            ? { attachments: sanitizedAttachments }
            : {}),
        });
        // Protocol drivers (codex app-server / ACP) need the turn params to
        // write their JSON-RPC handshake; plain mappers ignore the context.
        const createParser =
          businessMcp && typeof adapter.createBusinessStreamParser === "function"
            ? adapter.createBusinessStreamParser
            : adapter.createStreamParser;
        const parser =
          invocation.streamParser ||
          createParser({
            prompt,
            model: execModel,
            workingDirectory: workDir,
            ...(businessMcp
              ? {
                  nativeBusinessMcp: businessMcp,
                  businessTurn: businessTurnContext,
                }
              : {}),
            ...(sanitizedAttachments.length > 0
              ? { attachments: sanitizedAttachments }
              : {}),
          });
        result = await runner({
          ...invocation,
          timeoutMs: boundedTimeout,
          signal: controller.signal,
          binaryStdout: true,
          // stdio-protocol adapters get the child's stdin the moment it
          // exists — the handshake cannot wait for first output.
          ...(typeof parser.attachStdin === "function"
            ? { onStdinReady: (stdin) => parser.attachStdin(stdin) }
            : {}),
          onStdout: (chunk) => {
            if (controller.signal.aborted) return;
            deliverStdoutEvents(parser.push(chunk));
          },
        });
        // Flush the parser only for a run that actually completed — abort and
        // timeout leave the stream terminal without a completed event.
        if (!result.aborted && !controller.signal.aborted) {
          for (const event of parser.finish()) emit(event);
        }
        parserStats =
          typeof parser.stats === "function" ? parser.stats() : {};
      }
      await completeResolved();

      if (result.aborted || controller.signal.aborted) {
        // Terminal abort event is recorded and delivered even though the
        // controller is aborted — deltas are suppressed, the terminal
        // state is not.
        const abortEvent = {
          type: "error",
          code: "ABORTED",
          offsetMs: Date.now() - startedAt,
        };
        streamEvents.push(abortEvent);
        if (typeof onEvent === "function") {
          try {
            onEvent(abortEvent);
          } catch {
            // An observer failure must never break the run.
          }
        }
        return withRuntime({
          ok: false,
          code: "ABORTED",
          stream: streamStats({ ...parserStats, aborted: true }),
        });
      }
      if (result.timedOut) {
        return withRuntime({
          ok: false,
          code: CONNECTION_OP_CODES.AI_EXECUTION_TIMEOUT,
          stream: streamStats(parserStats),
        });
      }
      if (result.error || result.exitCode !== 0) {
        diag({
          operation: "executeTextStream",
          exitCode: result.exitCode,
        });
        return withRuntime({
          ok: false,
          code:
            (businessMcp ? classifyBusinessProcessFailure(result) : null) ??
            CONNECTION_OP_CODES.INFERENCE_FAILED,
          stream: streamStats(parserStats),
        });
      }
      if (terminalErrorCode) {
        diag({
          operation: "executeTextStream",
          code: terminalErrorCode,
        });
        return withRuntime({
          ok: false,
          code: passthroughBusinessTerminalCode(terminalErrorCode)
            ? terminalErrorCode
            : CONNECTION_OP_CODES.INFERENCE_FAILED,
          stream: streamStats(parserStats),
        });
      }

      // Deterministic reconstruction: the delta concatenation must equal
      // the canonical final text — the vendor terminal text when the
      // protocol carries one, else the adapter's extracted text, else the
      // concatenation itself (the vendor emitted no separate envelope).
      const deltaText = streamEvents
        .filter((e) => e.type === "text-delta")
        .map((e) => e.delta)
        .join("");
      const completedEvent = [...streamEvents]
        .reverse()
        .find((e) => e.type === "completed");
      let canonical =
        typeof completedEvent?.text === "string" ? completedEvent.text : null;
      if (canonical === null) {
        // extractStreamText (when the adapter defines it) is the
        // streaming-run extractor — protocol channels like JSON-RPC must
        // never let generic output scraping pick up a framed line as the
        // canonical answer.
        const extractor =
          typeof adapter.extractStreamText === "function"
            ? adapter.extractStreamText
            : adapter.extractText;
        const extracted = extractor({ result, workDir });
        if (
          !extracted?.reportedError &&
          typeof extracted?.text === "string" &&
          extracted.text.length > 0
        ) {
          canonical = extracted.text;
        }
      }
      let reconstruction;
      if (canonical === null) {
        reconstruction = deltaText.length > 0 ? "DELTA_ONLY" : "NONE";
      } else if (deltaText === canonical) {
        reconstruction = "MATCH";
      } else if (deltaText.trim() === canonical.trim()) {
        // Whitespace-only difference — a canonicalization artifact of the
        // vendor envelope, not a reconstruction failure.
        reconstruction = "MATCH_TRIMMED";
      } else {
        reconstruction = "MISMATCH";
      }
      if (reconstruction === "MISMATCH") {
        diag({ operation: "executeTextStream", code: "RECONSTRUCTION_MISMATCH" });
        return withRuntime({
          ok: false,
          code: "STREAM_COMPLETION_INCONSISTENT",
          stream: streamStats({ ...parserStats, reconstruction }),
        });
      }
      const text = canonical !== null ? canonical : deltaText;
      if (!text) {
        return withRuntime({
          ok: false,
          code: CONNECTION_OP_CODES.INFERENCE_FAILED,
          stream: streamStats({ ...parserStats, reconstruction }),
        });
      }
      return withRuntime({
        ok: true,
        text,
        provider: connection.provider,
        backendKind: adapter.backendKind,
        model: execModel,
        connectionId: connection.id,
        runtimeVersion: runtime.version,
        durationMs: Date.now() - startedAt,
        stream: streamStats({
          ...parserStats,
          reconstruction,
          mechanism: adapter.streamMechanism ?? null,
          aborted: false,
        }),
      });
    } finally {
      if (runtimeMeta) {
        diag({
          operation: "executeTextStream",
          runtimeReuseHit: runtimeMeta.runtimeReuseHit === true,
          runtimeProcessAgeMs: runtimeMeta.runtimeProcessAgeMs ?? null,
          runtimeProcessId: runtimeMeta.runtimeProcessId ?? null,
          runtimeIdleMs: runtimeMeta.runtimeIdleMs ?? null,
          runtimeSpawnMs: runtimeMeta.runtimeSpawnMs ?? null,
          runtimeInitMs: runtimeMeta.runtimeInitMs ?? null,
          runtimeRestartReason: runtimeMeta.runtimeRestartReason ?? null,
          threadReuseHit: false,
        });
      }
      if (signal) signal.removeEventListener("abort", onExternalAbort);
      if (execRegistered) execRelease(connectionId);
      release(guardKeys);
      await completeResolved();
      if (workDir) {
        fs.rmSync(workDir, { recursive: true, force: true });
      }
    }
  }

  function cancelOperation({ ticket, connectionId, backendKind } = {}) {
    const keys = [];
    if (typeof ticket === "string" && ticket) keys.push(`ticket:${ticket}`);
    if (typeof connectionId === "string" && connectionId) {
      keys.push(`conn:${connectionId}`);
    }
    if (typeof backendKind === "string" && backendKind) {
      const adapter = adapterFor(backendKind);
      if (adapter) keys.push(adapter.loginGuardKey);
    }
    const records = new Map();
    for (const key of keys) {
      const controller = activeOps.get(key);
      const record = controller ? operationByController.get(controller) : null;
      if (record) records.set(record.id, record);
    }
    let cancelled = false;
    // A ticket is a precise ownership proof and keeps the historical broad
    // cancel semantics. Ticketless cancellation (used after the renderer was
    // remounted and lost its ticket) is deliberately narrower: it can only
    // stop a user-paced login/reconnect, never inference or a short probe.
    const ticketless = !(typeof ticket === "string" && ticket);
    for (const record of records.values()) {
      if (ticketless && !isLoginLikeOperation(record)) continue;
      record.controller.abort();
      cancelled = true;
    }
    return { ok: true, cancelled };
  }

  function getOperations() {
    return listOperations();
  }

  // Non-ticketed capability probe for the backend's readiness pre-flight:
  // reports the static capability descriptor plus the version actually
  // probed on the installed binary. No credential, profile path, or
  // connection state crosses this boundary — the internal bearer is the
  // same one guarding the execution endpoint, and the result is exactly
  // what the local gates would consult anyway.
  async function executeNativeSession({ ticket, connectionId, model, prompt, instructions, nativeSession, correlation, nativeBusinessMcp, images, onEvent, timeoutMs, signal } = {}) {
    if (nativeDisposed || !nativeSession || typeof nativeSession.conversationId !== "string") return fail("NATIVE_BOUNDARY_NOT_READY");
    const keys = [`ticket:${ticket}`, `native:${connectionId}:${nativeSession.conversationId}`];
    const controller = acquire(keys);
    if (!controller) return fail("NATIVE_BUSY");
    const abort = () => controller.abort();
    if (signal?.aborted) controller.abort();
    else signal?.addEventListener("abort", abort, { once: true });
    let operationId = null;
    let registered = false;
    try {
      const resolved = await resolveOperation(ticket, "executeText", connectionId);
      if (resolved.error) return resolved.error;
      operationId = resolved.resolved.operationId;
      const { adapter, connection } = resolved;
      if (adapter.backendKind !== CODEX_BACKEND_KIND) return fail("NATIVE_BOUNDARY_NOT_READY");
      if (connection.status !== "CONNECTED") return fail(connection.status === "REAUTH_REQUIRED" ? "REAUTH_REQUIRED" : "CONNECTION_DISCONNECTED");
      if (controller.signal.aborted) return fail("NATIVE_CANCELLED");
      const runtime = resolveRuntime(adapter, "native");
      if (runtime.error) return runtime.error;
      if (!nativeSessionReady(runtime.version, model)) return fail("NATIVE_BOUNDARY_NOT_READY");
      const identity = { runtimeVersion: runtime.version, runtimeProfileRef: connection.runtimeProfileRef, configHash: NATIVE_CONFIG_HASH };
      if (nativeSession.threadId && Object.entries(identity).some(([key, value]) => nativeSession[key] !== value)) return fail("NATIVE_IDENTITY_MISMATCH");
      // Managed profiles are established by login. Missing profiles cannot be
      // silently recreated and treated as resumable sessions.
      if (!profileManager.profileExists(connection.runtimeProfileRef)) return fail("REAUTH_REQUIRED");
      const profileDir = profileManager.resolveProfileDir(connection.runtimeProfileRef);
      const scope = createHash("sha256").update(`${connection.userId}:${nativeSession.conversationId}`).digest("hex");
      const cwd = path.join(execWorkRoot || smokeWorkRoot, "codex-native", scope);
      fs.mkdirSync(cwd, { recursive: true });
      if (activeOps.has(`conn:${connection.id}`)) return fail("NATIVE_BUSY");
      execAcquire(connection.id); registered = true;
      const invocation = adapter.buildStreamingInvocation({ executablePath: runtime.executable, profileDir, baseEnv: deps.env, workingDirectory: cwd });
      const execution = runNativeSession({ expectedVersion: runtime.version, invocation, model, prompt, instructions, threadId: nativeSession.threadId, profileDir, nativeMcp: nativeBusinessMcp, images, correlation,
        signal: controller.signal, timeoutMs: Math.min(timeoutMs || execTimeoutMs, EXEC_MAX_TIMEOUT_MS), runner,
        onEvent: event => { if (!controller.signal.aborted) onEvent?.(event.type === "native-session" ? { ...event, ...identity } : event); },
      });
      nativeRuns.add(execution);
      try { return await execution; } finally { nativeRuns.delete(execution); }
    } catch { return fail("NATIVE_PROTOCOL_ERROR"); }
    finally {
      if (registered) execRelease(connectionId);
      if (operationId) { try { await backend.completeOperation(operationId, { outcome: "consumed" }); } catch { /* ticket TTL */ } }
      signal?.removeEventListener("abort", abort);
      release(keys);
    }
  }

  function runtimeState({ backendKind, accountProvider } = {}) {
    const adapter = bindAdapter(backendKind, accountProvider);
    if (!adapter) {
      return { ok: false, code: CONNECTION_OP_CODES.UNSUPPORTED_BACKEND };
    }
    const baseCapabilities =
      getAccountRuntimeCapabilities(adapter.backendKind) || null;
    const runtime = resolveRuntime(adapter, "exec");
    // Cache-managed runtimes report the verdict for the installed build, so
    // every downstream version comparison (backend, UI) follows the cache.
    const capabilities = capabilityCache.overlayDescriptor(
      baseCapabilities,
      runtime.error ? null : runtime.version,
    );
    const businessMcpSupported = adapter.supportsNativeBusinessMcp === true;
    const nativeBusinessMcp = {
      supported: businessMcpSupported,
      minVersion:
        typeof adapter.nativeBusinessMcpMinVersion === "string"
          ? adapter.nativeBusinessMcpMinVersion
          : null,
      mechanism:
        (typeof adapter.nativeBusinessMcpMechanism === "string" && adapter.nativeBusinessMcpMechanism) ||
        (typeof adapter.businessMcpMechanism === "string" && adapter.businessMcpMechanism) ||
        (businessMcpSupported ? "acp" : null),
    };
    if (runtime.error) {
      return {
        ok: true,
        capabilities,
        nativeBusinessMcp,
        runtimeVersion: null,
        runtimeReady: false,
        runtimeCode: runtime.error.code,
        ...(runtime.installs ? { installs: runtime.installs, verifiedVersions: runtime.verifiedVersions } : {}),
      };
    }
    return {
      ok: true,
      capabilities,
      nativeBusinessMcp,
      runtimeVersion: runtime.version,
      runtimeReady: true,
      ...(runtime.installs ? { runtimePath: runtime.executable, installs: runtime.installs, verifiedVersions: runtime.verifiedVersions } : {}),
      // runtimeVersion/runtimePath = the streaming/exec binary; the native binary
      // is selected separately (nativeSession.runtimeVersion/runtimePath).
      nativeSession: adapter.backendKind === CODEX_BACKEND_KIND ? (() => {
        const native = resolveRuntime(adapter, "native");
        const nativeVersion = native.error ? null : native.version;
        return { version: NATIVE_VERSION, minVersion: NATIVE_MIN_VERSION, verifiedVersions: [...NATIVE_VERIFIED_VERSIONS], models: NATIVE_MODELS, configHash: NATIVE_CONFIG_HASH, webSearch: true, runtimeVersion: nativeVersion, runtimePath: native.error ? null : native.executable, ready: isNativeVersionSupported(nativeVersion) };
      })() : null,
    };
  }

  return {
    profileManager,
    startLogin,
    cancelOperation,
    getOperations,
    reconnect,
    disconnect,
    verify,
    listModels,
    runSmoke,
    executeText,
    executeTextStream,
    executeNativeSession,
    runtimeState,
    capabilityCache,
    // Explicit re-verify: forget this runtime's cached verdicts so the next
    // use probes again. TODO: expose as a Settings "Re-verify" button.
    resetRuntimeCapabilities(backendKind) {
      capabilityCache.clear(backendKind);
      return { ok: true };
    },
    async dispose() {
      nativeDisposed = true;
      for (const [key, controller] of activeOps) if (key.startsWith("native:")) controller.abort();
      await Promise.allSettled([...nativeRuns]);
      try {
        await codexPersistentRuntime?.disposeAll();
      } catch {
        // Process-tree cleanup on quit is best-effort.
      }
    },
  };
}

module.exports = {
  CONNECTION_OP_CODES,
  LOGIN_TIMEOUT_MS,
  PROVIDER_ADAPTERS,
  createConnectionService,
};
