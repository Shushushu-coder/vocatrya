"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const { promisify } = require("node:util");
const { execFile } = require("node:child_process");
const { setTimeout: delay } = require("node:timers/promises");

// Only vendor-owned interactive logins need a real TTY. Keep account input
// and CLI output in Terminal. The only response is the command's exit code.
const terminalKeys = new Set([
  "PATH", "HOME", "LANG", "XDG_DATA_HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME",
  "XDG_STATE_HOME", "OPENCODE_CONFIG_DIR", "DISABLE_AUTOUPDATER",
  "OPENCODE_DISABLE_PROJECT_CONFIG", "OPENCODE_DISABLE_EXTERNAL_SKILLS",
]);
function quote(value) {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

function loginScript({ cwd, executable, args, env }, dir) {
  const vars = Object.entries(env).filter(([key]) => terminalKeys.has(key))
    .map(([key, value]) => key + "=" + value);
  const argv = [...vars, executable, ...args].map(quote).join(" ");
  return [
    "#!/bin/sh",
    "umask 077",
    "dir=" + quote(dir),
    'cd ' + quote(cwd) + ' || exit 1',
    // Remove the launcher once read. Cancelling the operation deletes the
    // directory, causing the watcher to stop just this CLI, never Terminal.
    '/bin/rm -f "$0"',
    'test -d "$dir" || exit 1',
    '/usr/bin/env -i TERM="$TERM" ' + argv + ' </dev/tty &',
    'cli=$!',
    '(while test -d "$dir"; do /bin/sleep 1; done; kill "$cli" 2>/dev/null) &',
    'watcher=$!',
    'wait "$cli"',
    'code=$?',
    'kill "$watcher" 2>/dev/null',
    'if test -d "$dir"; then echo "$code" > "$dir/tmp" && /bin/mv "$dir/tmp" "$dir/result"; fi',
    'exit "$code"',
    "",
  ].join("\n");
}

async function runTerminalLogin(invocation, { signal, timeoutMs, open = promisify(execFile) }) {
  const dir = await fs.mkdtemp(path.join(invocation.cwd, ".terminal-"));
  const launcher = path.join(dir, "Vocatrya.command");
  const end = Date.now() + timeoutMs;
  try {
    if (signal.aborted) return { aborted: true };
    await fs.writeFile(launcher, loginScript(invocation, dir), { mode: 0o700, flag: "wx" });
    await open("/usr/bin/open", ["-b", "com.apple.Terminal", launcher], { timeout: 10000 });
    while (!signal.aborted && Date.now() < end) {
      try {
        const code = await fs.readFile(path.join(dir, "result"), "utf8");
        return { exitCode: Number.parseInt(code, 10) };
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      await delay(200);
    }
    return signal.aborted ? { aborted: true } : { timedOut: true };
  } catch {
    return { error: "TERMINAL_UNAVAILABLE" };
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}


// Windows uses a versioned .exe (or cmd start /wait). macOS discovery
// returns only absolute POSIX paths to vendor launchers.
function isMacCli(executable) {
  return process.platform === "darwin" && path.posix.isAbsolute(executable);
}

function consoleInvocation(executable, args) {
  if (isMacCli(executable)) return { terminal: true, executable, args };
  return { executable: "cmd.exe", args: ["/d", "/c", "start", "", "/wait", executable, ...args] };
}

module.exports = { runTerminalLogin, loginScript, consoleInvocation, isMacCli };
