const fs = require("node:fs");
const { nativeRuntime } = require("./native-runtime");
const http = require("node:http");
const net = require("node:net");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");

const DEFAULT_READINESS_TIMEOUT_MS = 25_000;
const DEFAULT_PORT_ATTEMPTS = 3;
const SENSITIVE_ENV_KEYS = new Set([
  "AUTH_SECRET",
  "ENCRYPTION_KEY",
  "DATABASE_URL",
  "OPENAI_API_KEY",
  "DEEPSEEK_API_KEY",
  "GEMINI_API_KEY",
  "OPENROUTER_API_KEY",
  "VOCATRYA_DESKTOP_INTERNAL_TOKEN",
  // Not a credential, but equally explicit — the desktop execution channel
  // exists only when Electron main creates it; an inherited host value must
  // never impersonate it.
  "VOCATRYA_DESKTOP_EXEC_URL",
  // Same rule for the BYOK credential-envelope broker URL — the backend
  // reads its presence as "desktop runtime" and must never be tricked into
  // that by an inherited environment value.
  "VOCATRYA_CREDENTIAL_URL",
]);

function assertLoopbackHost(hostname) {
  if (hostname !== "127.0.0.1") {
    throw new Error(`Desktop backend must bind to 127.0.0.1, received ${hostname}`);
  }
}

function allocateLoopbackPort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen({ host: "127.0.0.1", port: 0 }, () => {
      const address = probe.address();
      probe.close((closeError) => {
        if (closeError) {
          reject(closeError);
        } else if (!address || typeof address === "string") {
          reject(new Error("Unable to determine an ephemeral loopback port"));
        } else {
          resolve(address.port);
        }
      });
    });
  });
}

function createPocSecret() {
  return require("node:crypto").randomBytes(32).toString("base64url");
}

function toPrismaFileUrl(filePath) {
  return `file:${path.resolve(filePath).replaceAll("\\", "/")}`;
}

function buildBackendEnvironment({ port, dataDir, baseEnv = process.env, secret = createPocSecret(), encryptionKey, uploadsDir, databaseUrl, appVersion, buildCommit, builtAt, internalToken, desktopExecUrl, credentialUrl }) {
  assertLoopbackHost("127.0.0.1");
  const env = {
    NODE_ENV: "production",
    PORT: String(port),
    HOSTNAME: "127.0.0.1",
    NEXTAUTH_URL: `http://127.0.0.1:${port}`,
    AUTH_TRUST_HOST: "true",
    AUTH_SECRET: secret,
    DATABASE_URL: databaseUrl || toPrismaFileUrl(path.join(dataDir, "desktop-poc.db")),
    TZ: baseEnv.TZ || "UTC",
    NEXT_TELEMETRY_DISABLED: "1",
    MCP_ENABLED: "false",
  };

  // Pass AB flags only when the parent actually set them. Absence must stay
  // absence so the backend can apply a fresh-native default. Explicit values,
  // including "false", "none", and blank strings, pass through unchanged.
  // Truthiness is wrong here: "" is an explicit fail-closed value.
  for (const key of ["VOCATRYA_AB_RUNTIME_ENABLED", "VOCATRYA_AB_ROLLOUT_SCOPE"]) {
    if (Object.prototype.hasOwnProperty.call(baseEnv, key) && baseEnv[key] !== undefined) {
      env[key] = baseEnv[key];
    }
  }

  // Preserve non-secret configuration knobs without copying credentials into the child environment.
  // VOCATRYA_HOSTED_ENDPOINT is the operator beta channel: a loopback URL the
  // backend reads as "local Hosted broker" — it lifts the Managed release
  // gate only when loopback, so an inherited remote value degrades safely.
  for (const key of ["OLLAMA_BASE_URL", "OTEL_SERVICE_NAME", "VOCATRYA_HOSTED_ENDPOINT", "VOCATRYA_INTERVIEW_PRACTICE_URL"]) {
    if (baseEnv[key]) env[key] = baseEnv[key];
  }
  for (const key of ["PATH", "Path", "SystemRoot", "WINDIR", "TEMP", "TMP", "TMPDIR", "USERPROFILE", "LOCALAPPDATA"]) {
    if (baseEnv[key]) env[key] = baseEnv[key];
  }
  // Desktop foundation injection: stable uploads root + persistent encryption
  // key. Both are explicit parameters only; inherited host values are never
  // trusted here so Docker/web defaults stay untouched.
  for (const key of ["UPLOADS_DIR", "VOCATRYA_UPLOADS_DIR"]) delete env[key];
  if (uploadsDir) env.UPLOADS_DIR = uploadsDir;
  for (const key of SENSITIVE_ENV_KEYS) {
    if (key !== "AUTH_SECRET" && key !== "DATABASE_URL" && key !== "ENCRYPTION_KEY") delete env[key];
  }
  if (encryptionKey) {
    env.ENCRYPTION_KEY = encryptionKey;
  } else {
    delete env.ENCRYPTION_KEY;
  }
  // Installed-app version the About/Support dialog reports. The packaged app
  // supplies its Electron app.getVersion() so a stale web bundle cannot show
  // an older inlined package.json version; unset means "use package.json".
  if (typeof appVersion === "string" && appVersion.trim()) {
    env.VOCATRYA_APP_VERSION = appVersion.trim();
  } else {
    delete env.VOCATRYA_APP_VERSION;
  }
  // Installer build facts from resources/build-info.json, injected by the
  // packaged main process alongside the app version. Absent outside packaged
  // installs so no surface reports fabricated commit/date facts.
  if (typeof buildCommit === "string" && buildCommit.trim()) {
    env.VOCATRYA_BUILD_COMMIT = buildCommit.trim();
  } else {
    delete env.VOCATRYA_BUILD_COMMIT;
  }
  if (typeof builtAt === "string" && builtAt.trim()) {
    env.VOCATRYA_BUILT_AT = builtAt.trim();
  } else {
    delete env.VOCATRYA_BUILT_AT;
  }
  // Per-launch bearer token the Electron main process uses on the backend's
  // internal AI-connection endpoints. Generated here, never inherited, never
  // exposed to the renderer.
  if (typeof internalToken === "string" && internalToken.trim()) {
    env.VOCATRYA_DESKTOP_INTERNAL_TOKEN = internalToken.trim();
  } else {
    delete env.VOCATRYA_DESKTOP_INTERNAL_TOKEN;
  }
  // Backend → desktop execution channel (TEXT_ONLY business AI). Loopback
  // URL the backend POSTs execution requests to; unset means no desktop
  // runtime channel exists (plain web/dev mode → RUNTIME_NOT_AVAILABLE).
  if (typeof desktopExecUrl === "string" && desktopExecUrl.trim()) {
    env.VOCATRYA_DESKTOP_EXEC_URL = desktopExecUrl.trim();
  } else {
    delete env.VOCATRYA_DESKTOP_EXEC_URL;
  }
  // Backend → main BYOK credential broker (safeStorage seal/unseal oracle).
  // Presence alone marks the desktop backend: when injected-but-unreachable
  // the store fails closed there, never degrading to plaintext or the
  // application cipher on a Windows build.
  if (typeof credentialUrl === "string" && credentialUrl.trim()) {
    env.VOCATRYA_CREDENTIAL_URL = credentialUrl.trim();
  } else {
    delete env.VOCATRYA_CREDENTIAL_URL;
  }
  return env;
}

function resolveNodeExecutable({ isPackaged, appPath, env = process.env, platform = process.platform, arch = process.arch }) {
  if (isPackaged) {
    const packaged = path.join(appPath, nativeRuntime(platform, arch).node);
    if (!fs.existsSync(packaged)) throw new Error(`Bundled Node runtime is missing: ${packaged}`);
    return packaged;
  }
  const explicit = env.DESKTOP_NODE_RUNTIME || env.NODE_EXECUTABLE;
  if (explicit) {
    const resolved = path.resolve(explicit);
    if (!fs.existsSync(resolved)) throw new Error(`Configured Node runtime does not exist: ${resolved}`);
    return resolved;
  }
  if (platform === "win32" || platform === "darwin") {
    const prepared = path.join(appPath, ".codex-tmp", "desktop-poc", nativeRuntime(platform, arch).node);
    if (fs.existsSync(prepared)) return prepared;
  }
  if (env.npm_node_execpath && fs.existsSync(env.npm_node_execpath)) return env.npm_node_execpath;
  const command = platform === "win32" ? "where.exe" : "which";
  const result = spawnSync(command, ["node"], { encoding: "utf8", windowsHide: true });
  const candidate = result.status === 0 ? result.stdout.trim().split(/\r?\n/)[0] : "";
  if (candidate) return candidate;
  throw new Error("No development Node executable found; set DESKTOP_NODE_RUNTIME explicitly");
}

function waitForChildExit(child, timeoutMs) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    let timer;
    const done = () => {
      clearTimeout(timer);
      child.removeListener("exit", done);
      resolve();
    };
    child.once("exit", done);
    timer = setTimeout(done, timeoutMs);
  });
}

const WINDOWS_TREE_KILL_TIMEOUT_MS = 5_000;

// Best-effort tree kill for grandchildren the direct child may have left.
// This must never run as a synchronous spawn on the Electron main event
// loop: process creation or taskkill enumeration stalling there freezes
// every IPC channel and the quit chain itself for the whole duration.
// The result reports what was confirmed — callers must not mistake a
// resolved promise for a verified cleanup.
function killWindowsProcessTree(pid, timeoutMs = WINDOWS_TREE_KILL_TIMEOUT_MS) {
  if (process.platform !== "win32" || !pid) return Promise.resolve({ ok: true, detail: "not-applicable" });
  return new Promise((resolve) => {
    let killer;
    try {
      killer = spawn("taskkill.exe", ["/pid", String(pid), "/t", "/f"], {
        windowsHide: true,
        stdio: "ignore",
      });
    } catch (error) {
      resolve({ ok: false, detail: `spawn-failed:${error?.code || "unknown"}` });
      return;
    }
    let settled = false;
    let timer;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    timer = setTimeout(() => {
      // The killer itself is disposable — an owned child must never be
      // kept waiting on it.
      try { killer.kill(); } catch { /* best-effort */ }
      finish({ ok: false, detail: `timeout:${timeoutMs}` });
    }, timeoutMs);
    killer.once("error", (error) => finish({ ok: false, detail: `spawn-error:${error?.code || "unknown"}` }));
    // "Not found" does not confirm that descendants were terminated.
    killer.once("exit", (code) => finish({ ok: code === 0, detail: `exit:${code}` }));
  });
}

async function terminateChildTree(child, timeoutMs = 3_000) {
  if (!child) return Promise.resolve();
  const pid = child.pid;
  const hasExited = () => child.exitCode !== null || child.signalCode !== null;
  if (hasExited()) return { exited: true, ok: true, detail: "already-exited" };
  // On Windows child.kill() only terminates the root. Kill the owned tree
  // while its root is still alive so descendants remain discoverable.
  if (process.platform === "win32" && pid) {
    const tree = await killWindowsProcessTree(pid);
    await waitForChildExit(child, timeoutMs);
    return { exited: hasExited(), ...tree };
  }
  if (!hasExited()) {
    try {
      child.kill();
    } catch {
      // The process may have exited between the state check and kill().
    }
  }
  await waitForChildExit(child, timeoutMs);
  const exited = hasExited();
  return { exited, ok: exited, detail: exited ? "child-exited" : "child-exit-timeout" };
}

function requestHttp(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    const request = http.get(url, (response) => {
      response.resume();
      response.once("end", () => resolve(response.statusCode || 0));
    });
    request.setTimeout(timeoutMs, () => request.destroy(new Error("readiness request timed out")));
    request.once("error", reject);
  });
}

async function waitForReadiness(url, { child, timeoutMs = DEFAULT_READINESS_TIMEOUT_MS, intervalMs = 250 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    if (child && child.spawnError) {
      throw new Error(`Backend process could not start: ${child.spawnError.message}`);
    }
    if (child && child.exitCode !== null) {
      throw new Error(`Backend exited before readiness (code ${child.exitCode})`);
    }
    try {
      const status = await requestHttp(url, Math.min(intervalMs * 2, 1_000));
      if (status >= 200 && status < 500) return status;
      lastError = new Error(`Backend readiness returned HTTP ${status}`);
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Backend readiness timed out after ${timeoutMs}ms: ${lastError?.message || "no response"}`);
}

function buildBackendCommand({ nodeExecutable, serverPath }) {
  if (!nodeExecutable || !serverPath) throw new Error("nodeExecutable and serverPath are required");
  return { executable: nodeExecutable, args: [serverPath] };
}

async function startBackendWithRetry({
  attempts = DEFAULT_PORT_ATTEMPTS,
  allocatePort = allocateLoopbackPort,
  spawnChild,
  waitReady,
  terminate = terminateChildTree,
} = {}) {
  if (typeof spawnChild !== "function") throw new Error("spawnChild is required");
  if (typeof waitReady !== "function") throw new Error("waitReady is required");
  const attemptedPorts = [];
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const port = await allocatePort();
    attemptedPorts.push(port);
    const child = await spawnChild(port);
    try {
      await waitReady(port, child);
      return { port, child, attemptedPorts };
    } catch (error) {
      lastError = error;
      await terminate(child);
    }
  }
  const failure = lastError || new Error("Backend failed to start");
  failure.attemptedPorts = attemptedPorts;
  throw failure;
}

function spawnBackend({ nodeExecutable, serverPath, cwd, env, logDirectory }) {
  fs.mkdirSync(logDirectory, { recursive: true });
  const stdout = fs.createWriteStream(path.join(logDirectory, "backend-stdout.log"), { flags: "a" });
  const stderr = fs.createWriteStream(path.join(logDirectory, "backend-stderr.log"), { flags: "a" });
  const command = buildBackendCommand({ nodeExecutable, serverPath });
  const child = spawn(command.executable, command.args, {
    cwd,
    env,
    windowsHide: true,
    detached: false,
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.once("error", (error) => {
    child.spawnError = error;
  });
  child.stdout.pipe(stdout);
  child.stderr.pipe(stderr);
  child.once("close", () => {
    stdout.end();
    stderr.end();
  });
  return child;
}

function isAllowedNavigation(url, origin) {
  try {
    const candidate = new URL(url);
    const allowed = new URL(origin);
    return candidate.protocol === "http:" && candidate.hostname === "127.0.0.1" && candidate.port === allowed.port;
  } catch {
    return false;
  }
}

function isExternalHttpUrl(url) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

module.exports = {
  DEFAULT_PORT_ATTEMPTS,
  DEFAULT_READINESS_TIMEOUT_MS,
  allocateLoopbackPort,
  assertLoopbackHost,
  buildBackendCommand,
  buildBackendEnvironment,
  createPocSecret,
  toPrismaFileUrl,
  isAllowedNavigation,
  isExternalHttpUrl,
  killWindowsProcessTree,
  resolveNodeExecutable,
  spawnBackend,
  startBackendWithRetry,
  terminateChildTree,
  waitForReadiness,
};


