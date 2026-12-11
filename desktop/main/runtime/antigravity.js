// Antigravity adapter for ANTIGRAVITY_RUNTIME (Google account login).
//
// Command surface verified on agy 1.5.14 (`agy --help`, `agy acp --help`,
// live ACP handshakes, login output capture; first surveyed on 1.5.12):
// - Login is `agy acp --login`. On stdout it prints "Open this link in a
//   browser to log in with Google:" plus the accounts.google.com OAuth URL,
//   then reads the pasted authorization code (or full landing URL) from
//   stdin; an EOF stdin exits 1 with "login cancelled". There is still no
//   headless `auth status`/`auth logout`.
// - Credentials: the OAuth token lands in the Windows Credential Manager
//   keyring entry `gemini:antigravity` — per Windows user, NOT under
//   --gemini-dir. The `agy acp` backend chains it automatically at boot
//   ("ChainedAuth: authenticated via keyring") regardless of the redirected
//   USERPROFILE. The managed profile holds state only (logs, config,
//   cache/acp-auth-state.json {methodId}), so env redirection cannot
//   isolate the token — multiAccountIsolation stays false.
// - `--gemini-dir` accepts an absolute path, but `--app-data-dir` must be
//   a RELATIVE directory name (default "antigravity-cli", resolved under
//   --gemini-dir). An absolute value crashes the lazily-started language
//   server ("must not be absolute"), which takes down every ACP request
//   that boots it — including authenticate.
// - Auth probe: `agy acp` is an ACP stdio server. initialize advertises
//   fixed authMethods (oauth-personal "Log in with Google", oauth-business,
//   gemini-api-key, agent-platform). authenticate(oauth-personal) returns
//   {_meta.antigravity.tier} within seconds when a personal Google
//   credential already exists in the keyring; with none it launches an
//   interactive OAuth loopback browser and blocks — the probe bounds it
//   and fails closed.
// - `agy models` prints the model table regardless of sign-in state. It is
//   never an auth signal.
// - `agy --print` is a VALUE flag on 1.5.14 (`--print "prompt"`, aliases
//   -p/--prompt): a bare `--print` errors "flag needs an argument" and
//   swallows the next flag as its value. The stdin-driven form is
//   `--print=` + `--input-format stream-json`/`--output-format
//   stream-json`: stdin takes one NDJSON {"event":"user","message":
//   {role,content}} line per turn; stdout emits init/step_update/result
//   events and the terminal result carries result.response. Verified
//   live on 1.5.14.
// - `--mode plan` is a no-op while `--disable-slash-commands` is set
//   ("--mode plan has no effect while slash command expansion is
//   disabled") — it is dropped from the exec args; --sandbox + the
//   default request-review permission mode remain the gate.
//
// Streaming and structured output are not statically claimed: the
// per-version capability probe verifies the installed build on first use.
// The login-verify ACP probe and the --print exec surface are verified on
// 1.5.14; the `--json-schema` flag shape was re-checked through 1.5.20
// (`agy --help`, no managed inference trial).
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { getRuntimeDefinition } = require("./registry");
const {
  buildRuntimeInvocationArgs,
  buildRuntimeProcessEnvironment,
} = require("./environment");
const { terminateChildTree } = require("../runtime");
const { promptStdinWriter } = require("./prompt-input");
const { writeGitDiscoveryBoundary } = require("./git-boundary");
const { createAcpTurnStreamParser } = require("./acp-turn");
const { createAntigravityStreamParser } = require("./streaming");

const CLIENT_INFO_VERSION = require("../../../package.json").version;

const ANTIGRAVITY_BACKEND_KIND = "ANTIGRAVITY_RUNTIME";
const ANTIGRAVITY_ACCOUNT_PROVIDER = "ANTIGRAVITY";
const ANTIGRAVITY_ACCOUNT_KIND = "GOOGLE_ACCOUNT";

const ANTIGRAVITY_SMOKE_PROMPT = "Reply with exactly: VOCATRYA_ANTIGRAVITY_OK";
const ANTIGRAVITY_SMOKE_EXPECTED = "VOCATRYA_ANTIGRAVITY_OK";

// The ACP auth method `agy acp --login` provisions — a personal Google
// OAuth session. Verified on 1.5.14: its id is stable in the initialize
// authMethods list and authenticate() resolves it against the keyring.
const ANTIGRAVITY_ACP_METHOD = "oauth-personal";

function antigravityDefinition() {
  const definition = getRuntimeDefinition(ANTIGRAVITY_BACKEND_KIND);
  if (!definition) throw new Error("ANTIGRAVITY_RUNTIME is not registered");
  return definition;
}

function resolveAntigravityExecutable(
  executablePath,
  { existsSyncImpl = fs.existsSync } = {},
) {
  if (typeof executablePath !== "string" || executablePath.length === 0) {
    return null;
  }
  if (/\.exe$/i.test(executablePath)) {
    return existsSyncImpl(executablePath) ? executablePath : null;
  }
  const sibling = path.join(path.dirname(executablePath), "agy.exe");
  return existsSyncImpl(sibling) ? sibling : null;
}

function ensureAntigravityHome(profileDir, { mkdirSyncImpl = fs.mkdirSync } = {}) {
  mkdirSyncImpl(path.join(profileDir, "home"), { recursive: true });
}

// browserLogin — only for `acp --login`: if the CLI hands the OAuth URL
// to the system browser, the spawned browser resolves its user-data dir
// from %LOCALAPPDATA%/%APPDATA%; redirected roots would launch a fresh
// unsigned profile. The registry-declared passthrough restores those host
// roots for the login process; the credential boundary (USERPROFILE/HOME)
// stays managed and the OAuth token lands in the OS keyring regardless.
function antigravityEnv({ profileDir, baseEnv, browserLogin = false }) {
  return buildRuntimeProcessEnvironment({
    baseEnv: baseEnv || process.env,
    definition: antigravityDefinition(),
    profileDir,
    browserLogin,
  });
}

function antigravityArgs({ profileDir, commandArgs }) {
  return [
    ...buildRuntimeInvocationArgs({
      definition: antigravityDefinition(),
      profileDir,
    }),
    ...commandArgs,
  ];
}

// Interactive Google login. `start /wait` owns a real console because the
// flow prints the OAuth URL on stdout and reads the pasted authorization
// code from stdin (verified on 1.5.14). `--app-data-dir` must stay the
// relative directory name — an absolute path crashes the language server.
function buildAntigravityLoginInvocation({
  executablePath,
  profileDir,
  baseEnv,
}) {
  ensureAntigravityHome(profileDir);
  const geminiDir = path.join(profileDir, "home", ".gemini");
  return {
    executable: "cmd.exe",
    args: [
      "/d",
      "/c",
      "start",
      "",
      "/wait",
      executablePath,
      ...antigravityDefinition().commands.login,
      "--gemini-dir",
      geminiDir,
      "--app-data-dir",
      "antigravity-cli",
    ],
    cwd: profileDir,
    env: antigravityEnv({ profileDir, baseEnv, browserLogin: true }),
  };
}

// 1.5.12 has no headless logout. `--version` exits without opening a
// session and does not clear the OS keyring. Disconnect still drops the
// Vocatrya connection row; the keyring session is untouched.
function buildAntigravityLogoutInvocation({
  executablePath,
  profileDir,
  baseEnv,
}) {
  ensureAntigravityHome(profileDir);
  return {
    executable: executablePath,
    args: antigravityArgs({
      profileDir,
      commandArgs: antigravityDefinition().commands.logout,
    }),
    cwd: profileDir,
    env: antigravityEnv({ profileDir, baseEnv }),
  };
}

function antigravityAuthResult(authState, extra = {}) {
  return {
    authState,
    authKind: null,
    authMethod: null,
    accountIdentity: null,
    providerMetadata: null,
    ...extra,
  };
}

// ---------------------------------------------------------------------------
// ACP auth probe — `agy acp` initialize + authenticate(oauth-personal).
// Verified on agy 1.5.14: a cached personal Google credential (keyring
// `gemini:antigravity`) resolves authenticate() within seconds and returns
// {_meta.antigravity.tier}; without one the request launches an interactive
// OAuth loopback browser and blocks, so the probe bounds it and fails
// closed. No session/new, no session/prompt — never a model call.
// ---------------------------------------------------------------------------

const ACP_MAX_BUFFER_BYTES = 256 * 1024;

// Classify an authenticate() JSON-RPC error. Expired/revoked sessions map
// to REAUTH_REQUIRED so a reconnect can repair them; other auth failures
// mean no usable personal-Google credential.
function classifyAntigravityAuthError(error) {
  const text = `${error?.code ?? ""} ${error?.message ?? ""}`.toLowerCase();
  if (/expired|revoked|invalid_grant|reauth/.test(text)) {
    return "REAUTH_REQUIRED";
  }
  if (error?.code === -32000) return "NOT_AUTHENTICATED";
  if (/auth|sign.?in|login|credential|unauthori/.test(text)) {
    return "NOT_AUTHENTICATED";
  }
  return "UNKNOWN";
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// runAntigravityAcpAuthProbe({executablePath, profileDir, baseEnv, timeoutMs,
//   signal, spawnImpl, terminateImpl})
//   → { authState, authKind, authMethod, accountIdentity, providerMetadata }
//
// A successful authenticate() is method-pinned evidence of personal Google
// OAuth. The exchange can launch OAuth when no cached credential exists, so
// only the post-login path may request it. Passive queries return UNKNOWN.
// Timeouts and unexpected exits cannot prove a missing credential.
function runAntigravityAcpAuthProbe({
  executablePath,
  profileDir,
  baseEnv,
  timeoutMs = 15_000,
  allowInteractiveAuth = false,
  signal,
  spawnImpl = spawn,
  terminateImpl = terminateChildTree,
} = {}) {
  // authenticate may launch OAuth and mint tokens. Only explicit post-login
  // operations (login completion or user-triggered verify) may invoke it;
  // background status queries have no read-only account signal on this runtime.
  if (!allowInteractiveAuth) {
    return Promise.resolve(antigravityAuthResult("UNKNOWN"));
  }
  try {
    ensureAntigravityHome(profileDir);
  } catch {
    return Promise.resolve(antigravityAuthResult("UNKNOWN"));
  }
  const geminiDir = path.join(profileDir, "home", ".gemini");
  const args = antigravityArgs({
    profileDir,
    commandArgs: [
      ...antigravityDefinition().authProbe.args,
      "--gemini-dir",
      geminiDir,
      "--app-data-dir",
      "antigravity-cli",
    ],
  });
  const env = antigravityEnv({ profileDir, baseEnv });
  const executable =
    resolveAntigravityExecutable(executablePath) || executablePath;

  return new Promise((resolve) => {
    let buffer = "";
    let settled = false;
    let child;
    let authenticateSent = false;

    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      try {
        child?.stdin?.end?.();
      } catch {
        // already closed
      }
      // Resolve only after the child is actually down — an interactive
      // loopback browser is a descendant of this process tree.
      void Promise.resolve().then(() => terminateImpl(child)).then(
        () => resolve(outcome),
        () => resolve(antigravityAuthResult("UNKNOWN")),
      );
    };

    const onAbort = () => finish(antigravityAuthResult("UNKNOWN"));

    const timer = setTimeout(() => {
      // A timeout cannot distinguish absent credentials from a slow server.
      finish(antigravityAuthResult("UNKNOWN"));
    }, timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) {
      finish(antigravityAuthResult("UNKNOWN"));
      return;
    }

    try {
      child = spawnImpl(executable, args, {
        cwd: profileDir,
        env,
        shell: false,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch {
      finish(antigravityAuthResult("UNKNOWN"));
      return;
    }

    const send = (msg) => {
      try {
        child.stdin.write(`${JSON.stringify(msg)}\n`);
      } catch {
        finish(antigravityAuthResult("UNKNOWN"));
      }
    };

    const handleMessage = (msg) => {
      if (settled || !isPlainObject(msg)) return;
      // Only responses to requests we sent count — agent→client requests
      // and notifications never answer authenticate.
      if (typeof msg.method === "string") return;
      const isResponse = "result" in msg || "error" in msg;
      if (!isResponse) return;

      if (msg.id === 1 && !authenticateSent) {
        if (msg.error || !isPlainObject(msg.result)) {
          finish(antigravityAuthResult("UNKNOWN"));
          return;
        }
        authenticateSent = true;
        send({
          jsonrpc: "2.0",
          id: 2,
          method: "authenticate",
          params: { methodId: ANTIGRAVITY_ACP_METHOD },
        });
        return;
      }
      if (msg.id === 2 && authenticateSent) {
        if (msg.error) {
          finish(
            antigravityAuthResult(classifyAntigravityAuthError(msg.error)),
          );
          return;
        }
        if (!isPlainObject(msg.result)) {
          finish(antigravityAuthResult("UNKNOWN"));
          return;
        }
        const agy = isPlainObject(msg.result._meta?.antigravity)
          ? msg.result._meta.antigravity
          : {};
        const tier = isPlainObject(agy.tier) ? agy.tier : {};
        const providerMetadata = { authMethodId: ANTIGRAVITY_ACP_METHOD };
        if (typeof tier.name === "string" && tier.name) {
          providerMetadata.tierName = tier.name;
        }
        if (typeof tier.id === "string" && tier.id) {
          providerMetadata.tierId = tier.id;
        }
        finish(
          antigravityAuthResult("AUTHENTICATED", {
            authKind: ANTIGRAVITY_ACCOUNT_KIND,
            authMethod: "oauth",
            providerMetadata,
          }),
        );
      }
    };

    if (!child.stdout || !child.stdin) {
      finish(antigravityAuthResult("UNKNOWN"));
      return;
    }

    child.stdout.on("data", (chunk) => {
      if (settled) return;
      buffer += chunk.toString("utf8");
      if (buffer.length > ACP_MAX_BUFFER_BYTES) {
        finish(antigravityAuthResult("UNKNOWN"));
        return;
      }
      let index;
      while ((index = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          // A non-JSON line on the ACP stream means we are not speaking
          // the protocol — fail closed rather than parse leniently.
          finish(antigravityAuthResult("UNKNOWN"));
          return;
        }
        handleMessage(msg);
        if (settled) return;
      }
    });
    // stderr is drained but never parsed — it carries agy's own log lines.
    child.stderr?.on("data", () => {});
    child.once("error", () => finish(antigravityAuthResult("UNKNOWN")));
    child.once("close", () =>
      finish(antigravityAuthResult("UNKNOWN")),
    );

    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        clientInfo: {
          name: "vocatrya-auth-probe",
          version: CLIENT_INFO_VERSION,
        },
      },
    });
  });
}

// The prompt must not ride argv. `--print=` (empty attached value) +
// stream-json input moves it onto stdin as an NDJSON user event — the
// only stdin prompt channel 1.5.14 exposes.
function antigravityStreamUserMessage(prompt) {
  return `${JSON.stringify({
    event: "user",
    message: { role: "user", content: [{ type: "text", text: prompt }] },
  })}\n`;
}

function buildAntigravityAcpInvocation({
  executablePath,
  profileDir,
  baseEnv,
  workingDirectory,
  model,
  prompt,
  attachments,
  nativeBusinessMcp,
  businessTurn,
}) {
  ensureAntigravityHome(profileDir);
  writeGitDiscoveryBoundary(workingDirectory);
  // Business turns use a turn-local .gemini root so no profile-level
  // customization, MCP config, or cached session customization can widen
  // the tool surface. Authentication still comes from the OS keyring —
  // Vocatrya never reads or copies it. agy 1.5.26+ advertises HTTP MCP in
  // default single-process ACP mode; the shared parser verifies that exact
  // capability during initialize and fails with ACP_MCP_HTTP_UNSUPPORTED.
  const geminiDir = nativeBusinessMcp
    ? path.join(workingDirectory, ".gemini")
    : path.join(profileDir, "home", ".gemini");
  const commandArgs = [
    ...antigravityDefinition().authProbe.args,
    ...(nativeBusinessMcp
      ? ["--sandbox", "--include-default-customizations=false"]
      : []),
    "--gemini-dir",
    geminiDir,
    "--app-data-dir",
    "antigravity-cli",
  ];
  return {
    executable: executablePath,
    args: antigravityArgs({ profileDir, commandArgs }),
    cwd: workingDirectory,
    env: antigravityEnv({ profileDir, baseEnv }),
    stdinPipe: true,
    streamParser: createAcpTurnStreamParser({
      prompt,
      model,
      workingDirectory,
      attachments,
      nativeBusinessMcp,
      businessTurn,
      authMethodId: ANTIGRAVITY_ACP_METHOD,
      setModelViaAcp: true,
    }),
  };
}

function buildAntigravityPrintInvocation({
  executablePath,
  profileDir,
  baseEnv,
  workingDirectory,
  model,
  prompt,
  attachments,
}) {
  if (Array.isArray(attachments) && attachments.length > 0) {
    return buildAntigravityAcpInvocation({
      executablePath,
      profileDir,
      baseEnv,
      workingDirectory,
      model,
      prompt,
      attachments,
    });
  }
  ensureAntigravityHome(profileDir);
  writeGitDiscoveryBoundary(workingDirectory);
  const commandArgs = [
    "--print=",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--sandbox",
    "--disable-slash-commands",
  ];
  if (typeof model === "string" && model.length > 0) {
    commandArgs.push("--model", model);
  }
  return {
    executable: executablePath,
    args: antigravityArgs({ profileDir, commandArgs }),
    cwd: workingDirectory,
    env: antigravityEnv({ profileDir, baseEnv }),
    stdinPipe: true,
    onStdinReady: promptStdinWriter(antigravityStreamUserMessage(prompt)),
  };
}

// The plain print invocation already uses the vendor's incremental
// stream-json output; the streaming hook exists so the capability probe and
// execution gate can treat it as an explicit streaming mechanism. Multimodal
// attachments stay on the ACP turn transport, matching the text path.
function buildAntigravityStreamingInvocation(args) {
  return args?.nativeBusinessMcp ||
    (Array.isArray(args?.attachments) && args.attachments.length > 0)
    ? buildAntigravityAcpInvocation(args)
    : buildAntigravityPrintInvocation(args);
}

// agy accepts `--json-schema` as an inline schema or a file path. The schema
// is materialized inside the per-run workingDirectory instead of riding the
// Windows command line; the directory is Vocatrya-owned and removed with the
// run. Attachments use ACP, where the schema rides inside the prompt and the
// service classifies the strategy as PROMPT_AND_VALIDATE.
function buildAntigravityStructuredInvocation(args) {
  if (Array.isArray(args?.attachments) && args.attachments.length > 0) {
    return buildAntigravityAcpInvocation(args);
  }
  const serialized = JSON.stringify(args?.schema);
  if (typeof serialized !== "string" || serialized.length === 0) {
    throw new Error("Structured-output schema is not serializable");
  }
  const schemaPath = path.join(
    args.workingDirectory,
    "vocatrya-antigravity-schema.json",
  );
  fs.writeFileSync(schemaPath, serialized, "utf8");
  const invocation = buildAntigravityPrintInvocation(args);
  return {
    ...invocation,
    args: [...invocation.args, "--json-schema", schemaPath],
  };
}

function createAntigravityTurnStreamParser(ctx = {}) {
  if (
    ctx?.nativeBusinessMcp ||
    (Array.isArray(ctx.attachments) && ctx.attachments.length > 0)
  ) {
    return createAcpTurnStreamParser({
      prompt: ctx.prompt,
      model: ctx.model,
      workingDirectory: ctx.workingDirectory,
      attachments: ctx.attachments,
      nativeBusinessMcp: ctx.nativeBusinessMcp,
      businessTurn: ctx.businessTurn,
      authMethodId: ANTIGRAVITY_ACP_METHOD,
      setModelViaAcp: true,
    });
  }
  return createAntigravityStreamParser();
}

// stdout is an NDJSON event stream. The terminal `{"event":"result"}`
// event carries `result.response`; intermediate step_update text_delta
// events are ignored for extraction. Anything unparsable degrades to the
// last non-empty line so a hard CLI error is still surfaced.
function parseAntigravityPrintResult({ stdout, stderr, exitCode }) {
  const lines = `${stdout || ""}`
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  let response;
  for (const line of lines) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    if (msg?.event === "result" && msg?.result && typeof msg.result === "object") {
      const result = msg.result;
      if (
        result.structured_output !== undefined &&
        result.structured_output !== null
      ) {
        const serializedStructured = JSON.stringify(result.structured_output);
        if (typeof serializedStructured === "string") {
          response = serializedStructured;
        }
      } else if (typeof result.response === "string") {
        response = result.response;
      }
      if (result.status && result.status !== "SUCCESS") {
        return {
          text: (response ?? "").trim(),
          reportedError: true,
        };
      }
    }
  }
  if (response !== undefined) {
    return {
      text: response.trim(),
      reportedError:
        exitCode !== 0 && exitCode !== undefined && exitCode !== null,
    };
  }
  const fallbackLines = `${stdout || ""}\n${stderr || ""}`
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return {
    text: fallbackLines[fallbackLines.length - 1] ?? "",
    reportedError: exitCode !== 0 && exitCode !== undefined && exitCode !== null,
  };
}

// `agy models` first prints progress noise such as
// "Fetching available models..." and then one `<modelId>\t<displayName>`
// row per model. Only tabbed rows with an id-like first column count —
// diagnostics, blank lines and headers never become catalog entries.
function parseAntigravityModelList(stdout) {
  const models = [];
  const seen = new Set();
  for (const rawLine of `${stdout || ""}`.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    const tabIndex = line.indexOf("\t");
    if (tabIndex <= 0) continue;
    const id = line.slice(0, tabIndex).trim();
    const displayName = line.slice(tabIndex + 1).trim() || id;
    if (!id || /\s/.test(id) || /^id$/i.test(id) || seen.has(id)) continue;
    seen.add(id);
    models.push({ id, displayName });
  }
  return models;
}

// Runtime model discovery. The table is static across sign-in state and is
// therefore never an auth signal, but it is still the runtime-published
// catalog the user can choose from. Failure or zero usable rows closes the
// discovery surface rather than inventing a fallback catalog.
async function listAntigravityModels({
  executablePath,
  profileDir,
  baseEnv,
  runner,
  timeoutMs,
  signal,
}) {
  ensureAntigravityHome(profileDir);
  const result = await runner({
    executable: executablePath,
    args: antigravityArgs({
      profileDir,
      commandArgs: antigravityDefinition().commands.models,
    }),
    cwd: profileDir,
    env: antigravityEnv({ profileDir, baseEnv }),
    timeoutMs,
    signal,
  });
  if (result.error || result.timedOut || result.exitCode !== 0) {
    return { ok: false, code: "MODEL_DISCOVERY_UNAVAILABLE" };
  }
  const models = parseAntigravityModelList(result.stdout);
  if (models.length === 0) {
    return { ok: false, code: "MODEL_DISCOVERY_UNAVAILABLE" };
  }
  return {
    dynamicDiscoverySupported: true,
    models: models.map((model) => ({
      id: model.id,
      displayName: model.displayName,
      source: "RUNTIME",
      availability: "available",
    })),
  };
}

const antigravityAdapter = {
  backendKind: ANTIGRAVITY_BACKEND_KIND,
  accountProvider: ANTIGRAVITY_ACCOUNT_PROVIDER,
  forAccountProvider(provider) {
    return provider == null || provider === ANTIGRAVITY_ACCOUNT_PROVIDER
      ? antigravityAdapter
      : null;
  },
  loginGuardKey: "antigravity:login",
  smokePrompt: ANTIGRAVITY_SMOKE_PROMPT,
  smokeExpected: ANTIGRAVITY_SMOKE_EXPECTED,
  resolveExecutable: resolveAntigravityExecutable,
  buildLoginInvocation: buildAntigravityLoginInvocation,
  buildLogoutInvocation: buildAntigravityLogoutInvocation,
  // `agy models` prints its table signed-out too — auth state is only
  // observable through the ACP handshake, never a one-shot status command.
  probeAuth: runAntigravityAcpAuthProbe,
  prepareSession: null,
  checkLoginPolicy: null,

  loginFailureCode(status) {
    if (status.authState !== "AUTHENTICATED") return "AUTH_NOT_CONFIRMED";
    if (status.authKind === ANTIGRAVITY_ACCOUNT_KIND) return null;
    return status.authKind && status.authKind !== "UNKNOWN"
      ? "UNSUPPORTED_AUTH_METHOD"
      : "AUTH_METHOD_UNVERIFIED";
  },

  reportableAuthState(status) {
    if (
      status.authState === "AUTHENTICATED" &&
      status.authKind !== ANTIGRAVITY_ACCOUNT_KIND
    ) {
      return "UNKNOWN";
    }
    return status.authState;
  },

  // `agy models` is runtime-published catalog discovery only — because it
  // prints signed-out too, it is never consumed as auth evidence.
  listModels: listAntigravityModels,

  buildSmokeInvocation(args) {
    return buildAntigravityPrintInvocation({
      ...args,
      prompt: ANTIGRAVITY_SMOKE_PROMPT,
    });
  },

  buildTextInvocation(args) {
    return buildAntigravityPrintInvocation(args);
  },

  buildStreamingInvocation(args) {
    return buildAntigravityStreamingInvocation(args);
  },

  createStreamParser: createAntigravityTurnStreamParser,

  supportsNativeBusinessMcp: true,
  // The 1.5.26 changelog explicitly added HTTP MCP server support to
  // default single-process `agy acp`; earlier verified versions (1.5.14)
  // do not satisfy the business bridge and must fail before spawn.
  nativeBusinessMcpMinVersion: "1.5.26",

  streamMechanism:
    "agy --print= --input-format stream-json --output-format stream-json",

  buildStructuredInvocation(args) {
    return buildAntigravityStructuredInvocation(args);
  },

  extractText({ result }) {
    return parseAntigravityPrintResult(result);
  },

  extractSmokeText({ result }) {
    return parseAntigravityPrintResult(result);
  },
};

module.exports = {
  ANTIGRAVITY_ACCOUNT_KIND,
  ANTIGRAVITY_ACCOUNT_PROVIDER,
  ANTIGRAVITY_ACP_METHOD,
  ANTIGRAVITY_BACKEND_KIND,
  ANTIGRAVITY_SMOKE_EXPECTED,
  ANTIGRAVITY_SMOKE_PROMPT,
  antigravityAdapter,
  buildAntigravityLoginInvocation,
  buildAntigravityLogoutInvocation,
  buildAntigravityPrintInvocation,
  buildAntigravityStreamingInvocation,
  buildAntigravityStructuredInvocation,
  classifyAntigravityAuthError,
  listAntigravityModels,
  parseAntigravityModelList,
  parseAntigravityPrintResult,
  resolveAntigravityExecutable,
  runAntigravityAcpAuthProbe,
};
