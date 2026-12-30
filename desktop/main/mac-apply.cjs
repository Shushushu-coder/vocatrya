"use strict";

// This helper runs under the vendor-signed Node outside app.asar. Load all
// dependencies before notifying the app that it is safe to quit.
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { setTimeout: delay } = require("node:timers/promises");

function openApp(target) {
  execFileSync("/usr/bin/open", ["-n", target], { timeout: 20000, stdio: "ignore" });
}

function replaceBundle({ target, stage, resultPath }, open = openApp) {
  const next = path.join(stage, "Vocatrya.app");
  const backup = path.join(stage, "previous.app");
  fs.renameSync(target, backup);
  try {
    fs.renameSync(next, target);
    open(target);
  } catch (error) {
    if (fs.existsSync(target)) fs.renameSync(target, next);
    fs.renameSync(backup, target);
    fs.writeFileSync(resultPath, "1\n");
    open(target);
    throw error;
  }
  fs.writeFileSync(resultPath, "0\n");
  fs.rmSync(stage, { force: true, recursive: true });
}

async function main() {
  const [, , target, stage, resultPath, rawPid] = process.argv;
  const pid = Number(rawPid);
  if (!Number.isSafeInteger(pid) || pid < 2 || path.dirname(target) !== path.dirname(stage)
    || !target.endsWith(".app") || !path.basename(stage).startsWith(".vocatrya-update-")) {
    throw new Error("Invalid update target");
  }
  process.stdout.write("ready\n");
  try {
    for (let i = 0; i < 600; ++i) {
      try { process.kill(pid, 0); }
      catch (error) {
        if (error.code !== "ESRCH") throw error;
        replaceBundle({ target, stage, resultPath });
        return;
      }
      await delay(100);
    }
    throw new Error("Timed out waiting for app exit");
  } catch (error) {
    // Never remove a stranded backup, even if rollback itself failed.
    if (!fs.existsSync(path.join(stage, "previous.app"))) fs.rmSync(stage, { recursive: true, force: true });
    fs.writeFileSync(resultPath, "1\n");
    throw error;
  }
}

if (require.main === module) main().catch(() => { process.exitCode = 1; });
module.exports = { replaceBundle };
