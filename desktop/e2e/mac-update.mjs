// Exercise the detached updater on two disposable app bundles. The incoming
// executable only writes a marker. Never replace or start the user's app.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import mac from "../main/mac-update.js";
import native from "../main/native-runtime.js";

assert.equal(process.platform, "darwin");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "Vocatrya 更新测试-"));
const target = path.join(root, "Vocatrya.app");
const resultPath = path.join(root, "result.txt");
const marker = path.join(root, "opened");
const arch = process.arch;
const { publicKey } = crypto.generateKeyPairSync("ed25519");

function fixture(bundle, version) {
  const contents = path.join(bundle, "Contents");
  const resources = path.join(contents, "Resources");
  const executable = path.join(contents, "MacOS/Vocatrya");
  fs.mkdirSync(path.dirname(executable), { recursive: true });
  const node = path.join(resources, native.nativeRuntime().node);
  fs.mkdirSync(path.dirname(node), { recursive: true });
  if (version === "1.0.0") fs.copyFileSync(process.execPath, node, fs.constants.COPYFILE_FICLONE);
  else fs.writeFileSync(node, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  fs.copyFileSync(new URL("../main/mac-apply.cjs", import.meta.url), path.join(resources, "mac-apply.cjs"));
  fs.writeFileSync(path.join(resources, "update-public.pem"), publicKey.export({ type: "spki", format: "pem" }));
  fs.writeFileSync(path.join(resources, "build-info.json"), JSON.stringify({ appVersion: version, architecture: arch }));
  // LaunchServices expects a native app executable.
  execFileSync("/usr/bin/clang", ["-x", "c", "-", "-o", executable], {
    input: [
      "#include <stdio.h>", "int main(void) {",
      'FILE *marker = fopen(' + JSON.stringify(marker) + ', "w");',
      'if (!marker) return 1;',
      'fputs(' + JSON.stringify(version) + ', marker);',
      'return fclose(marker); }',
    ].join("\n"),
  });
  fs.writeFileSync(path.join(contents, "Info.plist"), `<?xml version="1.0"?>
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>com.vocatrya.desktop</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleName</key><string>Vocatrya Update Test</string>
<key>CFBundleExecutable</key><string>Vocatrya</string>
<key>CFBundleShortVersionString</key><string>${version}</string>
<key>LSUIElement</key><true/>
</dict></plist>`);
  execFileSync("/usr/bin/codesign", ["--sign", "-", bundle]);
  return executable;
}

let oldProcess;
try {
  const execPath = fixture(target, "1.0.0");
  const incoming = path.join(root, "release", "Vocatrya.app");
  fixture(incoming, "1.1.0");
  const filePath = path.join(root, "release.zip");
  execFileSync("/usr/bin/ditto", ["-c", "-k", "--keepParent", incoming, filePath]);
  const expectedHex = crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
  oldProcess = spawn("/bin/sleep", ["120"]);
  const options = { pid: oldProcess.pid, filePath, execPath, expectedHex, version: "1.1.0", arch, resultPath };
  await assert.rejects(mac.prepareMacUpdate({ ...options, version: "2.0.0" }), /Unexpected update bundle/);
  await mac.prepareMacUpdate(options);
  assert.equal(fs.existsSync(resultPath), false);
  oldProcess.kill();
  for (let n = 0; n < 300 && !fs.existsSync(marker) && !fs.existsSync(resultPath); n++) await delay(100);
  assert.equal(fs.readFileSync(resultPath, "utf8").trim(), "0");
  for (let n = 0; n < 100 && !fs.existsSync(marker); n++) await delay(100);
  assert.equal(fs.readFileSync(marker, "utf8").trim(), "1.1.0");
  console.log("PASS macOS staged extraction, bundle validation, PID wait, replacement and relaunch");
} finally {
  if (oldProcess && !oldProcess.killed) oldProcess.kill();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
