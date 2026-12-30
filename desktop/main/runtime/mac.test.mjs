import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const { createRuntimeStatusService } = require("./service");
const { runTerminalLogin } = require("./mac-terminal");
const { detectRuntime, detectRuntimeAsync } = require("./detector");

describe.runIf(process.platform === "darwin")("macOS managed CLI login", () => {
  let home;
  let profileDir;
  let baseEnv;
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "vocatrya 中文 'test-"));
    fs.mkdirSync(path.join(home, ".local/bin"), { recursive: true });
    profileDir = path.join(home, "isolated");
    fs.mkdirSync(path.join(profileDir, "home"), { recursive: true });
    baseEnv = { HOME: home, PATH: "/usr/bin:/bin", OPENAI_API_KEY: "host-secret", GH_TOKEN: "host-secret" };
  });
  afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

  it.each([
    ["codex", "codex", ["login"], false],
    ["claude", "claude", ["auth", "login", "--claudeai"], false],
    ["grok", "grok", ["login", "--oauth"], false],
    ["opencode", "opencode", ["auth", "login", "--pure", "-p", "opencode-go"], true],
    ["cursor", "cursor-agent", ["login"], false],
    ["devin", "devin", ["auth", "login"], true],
    ["antigravity", "agy", ["acp", "--login"], true],
  ])("detects %s and builds a vendor-owned login", async (vendor, name, args, terminal) => {
    const kind = vendor.toUpperCase() + "_RUNTIME";
    const executablePath = path.join(home, ".local/bin", name);
    const version = vendor === "cursor" ? "2026.09.18-9a7762b" : "1.2.3";
    fs.writeFileSync(executablePath, [
      "#!/bin/sh", "set -eu", vendor === "grok" ? 'test "$1" = version' : 'test "$1" = "--version"',
      'test -z "$' + '{OPENAI_API_KEY:-}"', 'test -z "$' + '{GH_TOKEN:-}"',
      'test "$HOME" != "' + home + '"', 'echo "' + version + '"',
    ].join("\n"), { mode: 0o700 });
    const deps = { env: baseEnv, platform: "darwin" };
    const sync = detectRuntime(kind, deps);
    expect(sync).toMatchObject({ state: "READY", installed: true, executablePath });
    expect(await detectRuntimeAsync(kind, deps)).toEqual(sync);
    const adapter = require("./" + vendor)[vendor + "Adapter"];
    const bound = vendor === "opencode" ? adapter.forAccountProvider("OPENCODE_GO") : adapter;
    const inv = bound.buildLoginInvocation({ profileDir, executablePath, baseEnv });
    expect(inv.executable).toBe(executablePath);
    expect(inv.args.slice(0, args.length)).toEqual(args);
    expect(Boolean(inv.terminal)).toBe(terminal);
    expect(inv.env.HOME).toBe(path.join(profileDir, "home"));
    expect(inv.env.PATH.split(":")).toContain(path.join(home, ".local/bin"));
    expect(JSON.stringify(inv.env)).not.toContain("host-secret");
    for (const value of Object.values(inv.env)) expect(value).not.toContain("\\");
    if (vendor === "codex") expect(fs.readFileSync(path.join(profileDir, "config.toml"), "utf8")).toContain('cli_auth_credentials_store = "file"');
    const service = createRuntimeStatusService({ profilesRoot: profileDir, deps });
    expect(JSON.stringify(service.getInstallInfo(kind))).not.toMatch(/powershell|winget|\.exe/i);
    expect(await service.applyRuntimeUpdate(kind, { target: "latest" })).toMatchObject({ ok: false });
  });

  it("runs the generated Terminal command in a disposable PTY and cleans up", async () => {
    const executable = path.join(home, ".local/bin/devin");
    fs.writeFileSync(executable, [
      "#!/bin/sh", "set -eu", "test -t 0", 'test "$1" = auth', 'test "$2" = login',
      'test "$HOME" -ef "$PWD/home"', 'touch "$PWD/seen"',
    ].join("\n"), { mode: 0o700 });
    const invocation = require("./devin").buildDevinLoginInvocation({ executablePath: executable, profileDir, baseEnv });
    const result = await runTerminalLogin(invocation, {
      signal: new AbortController().signal, timeoutMs: 12000,
      open(cmd, args) {
        expect(cmd).toBe("/usr/bin/open");
        expect(args[1]).toBe("com.apple.Terminal");
        expect(fs.readFileSync(args[2], "utf8")).not.toContain("host-secret");
        // macOS script(1) needs an existing TTY. Allocate one in the
        // harness so this also exercises the command in headless CI.
        execFileSync("/usr/bin/python3", ["-c",
          [
            "import os, pty, sys",
            "pid, fd = pty.fork()",
            "if pid == 0: os.execl('/bin/sh', '/bin/sh', sys.argv[1])",
            "while True:",
            "    try: data = os.read(fd, 1024)",
            "    except OSError: break",
            "    if not data: break",
            "sys.exit(os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]))",
          ].join("\n"), args[2],
        ], { timeout: 10000, stdio: "ignore" });
      },
    });
    expect(result).toEqual({ exitCode: 0 });
    expect(fs.existsSync(path.join(profileDir, "seen"))).toBe(true);
    expect(fs.readdirSync(profileDir).some(file => file.startsWith(".terminal-"))).toBe(false);
  }, 15000);
});
