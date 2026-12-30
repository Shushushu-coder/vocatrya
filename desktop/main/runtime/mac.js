"use strict";

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { nativeRuntime } = require("../native-runtime");

// Finder launches with a minimal PATH. Only fixed CLI names are eligible.
// In particular, never use a generic "agent" from another product.
const commands = Object.freeze({
  CODEX_RUNTIME: "codex",
  CLAUDE_RUNTIME: "claude",
  GROK_RUNTIME: "grok",
  OPENCODE_RUNTIME: "opencode",
  CURSOR_RUNTIME: "cursor-agent",
  DEVIN_RUNTIME: "devin",
  ANTIGRAVITY_RUNTIME: "agy",
});

function macPath(baseEnv) {
  const home = baseEnv.HOME;
  const dirs = [
    process.resourcesPath && path.dirname(path.join(process.resourcesPath, nativeRuntime("darwin").node)),
    home && path.join(home, ".local/bin"),
    home && path.join(home, ".npm-global/bin"),
    "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin",
    ...(baseEnv.PATH || "").split(":"),
  ];
  return [...new Set(dirs.filter(dir => dir && path.isAbsolute(dir) && !dir.includes(":")))].join(":");
}

function macExecutable(kind, env) {
  const name = commands[kind];
  if (!name) return null;
  const dirs = macPath(env).split(":");
  if (env.HOME && path.isAbsolute(env.HOME)) {
    if (kind === "GROK_RUNTIME") dirs.unshift(path.join(env.HOME, ".grok/bin"));
    if (kind === "OPENCODE_RUNTIME") dirs.unshift(path.join(env.HOME, ".opencode/bin"));
    if (kind === "ANTIGRAVITY_RUNTIME") dirs.unshift(path.join(env.HOME, ".antigravity/antigravity-cli/bin"));
  }
  for (const dir of dirs) {
    const file = path.join(dir, name);
    try {
      fs.accessSync(file, fs.constants.X_OK);
      if (fs.statSync(file).isFile()) return file;
    } catch { /* Continue to the next supported location. */ }
  }
  return null;
}

// Version checks happen before a connection exists. Do not pass account
// overrides, the user's home or the Electron/desktop process environment.
function macVersionProbe(kind, env) {
  const executablePath = macExecutable(kind, env);
  if (!executablePath) return null;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "vocatrya-version-"));
  return {
    executablePath,
    env: {
      HOME: home, CODEX_HOME: home, CLAUDE_CONFIG_DIR: home, GROK_HOME: home,
      CURSOR_CONFIG_DIR: home, PATH: macPath(env), LANG: "en_US.UTF-8",
      DISABLE_AUTOUPDATER: "1", NO_COLOR: "1",
    },
    dispose: () => fs.rmSync(home, { force: true, recursive: true, maxRetries: 2 }),
  };
}

function macMethods(definition) {
  const doc = definition.install.methods.find(method => method.documentationUrl);
  const executable = commands[definition.backendKind];
  return doc && executable ? [{
    kind: "documentation", executable, args: [],
    summary: definition.displayName + " (macOS)", documentationUrl: doc.documentationUrl,
  }] : [];
}

module.exports = { macPath, macVersionProbe, macMethods };
