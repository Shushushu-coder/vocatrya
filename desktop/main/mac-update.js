"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { execFile, spawn } = require("node:child_process");
const { promisify } = require("node:util");
const { nativeRuntime } = require("./native-runtime");
const run = promisify(execFile);

function verifyManifest(text, name, hash, publicKey) {
  const line = hash + "  " + name + "\n";
  if (!text.startsWith(line)) return false;
  const signature = /^# ed25519 ([A-Za-z0-9+/]{86}==)\n?$/.exec(text.slice(line.length));
  if (!signature) return false;
  try {
    const key = crypto.createPublicKey(publicKey);
    return key.asymmetricKeyType === "ed25519" &&
      crypto.verify(null, Buffer.from(line), key, Buffer.from(signature[1], "base64"));
  } catch { return false; }
}

async function validateApp(app, version, arch, resources) {
  const contents = path.join(app, "Contents");
  const plist = path.join(contents, "Info.plist");
  const read = key => run("/usr/bin/plutil", ["-extract", key, "raw", plist]).then(r => r.stdout.trim());
  if (!(await fs.promises.lstat(app)).isDirectory() ||
      await read("CFBundleIdentifier") !== "com.vocatrya.desktop" ||
      await read("CFBundleShortVersionString") !== version ||
      await read("CFBundleExecutable") !== "Vocatrya") throw new Error("Unexpected update bundle");
  const incoming = path.join(contents, "Resources");
  const info = JSON.parse(await fs.promises.readFile(path.join(incoming, "build-info.json"), "utf8"));
  const readKey = dir => fs.promises.readFile(path.join(dir, "update-public.pem"), "utf8");
  if (info.architecture !== arch || info.appVersion !== version || await readKey(incoming) !== await readKey(resources)) {
    throw new Error("Wrong update architecture, version or signing key");
  }
  await fs.promises.access(path.join(incoming, nativeRuntime("darwin", arch).node), fs.constants.X_OK);
  const args = ["--verify", "--deep", "--strict"];
  // A Developer ID build may only transition to another signed build from
  // its own team. Ad hoc previews are authenticated by the update key.
  const currentApp = path.resolve(resources, "../..");
  const { stderr } = await run("/usr/bin/codesign", ["-dv", "--verbose=4", currentApp]);
  const team = /^TeamIdentifier=([A-Z0-9]{10})$/m.exec(stderr)?.[1];
  if (team) args.push("-R=anchor apple generic and certificate leaf[subject.OU] = " + JSON.stringify(team));
  await run("/usr/bin/codesign", [...args, app], { timeout: 120000 });
}

async function prepareMacUpdate({ filePath, expectedHex, version, arch, execPath, pid, resultPath }) {
  const target = path.resolve(execPath, "../../..");
  const resources = path.join(target, "Contents", "Resources");
  if (!target.endsWith(".app") || path.join(target, "Contents/MacOS/Vocatrya") !== execPath ||
      target.includes("/AppTranslocation/") || (await fs.promises.lstat(target)).isSymbolicLink()) {
    throw new Error("Install Vocatrya in a writable Applications folder first");
  }
  // A sibling staging directory keeps both renames on the same filesystem.
  const stage = await fs.promises.mkdtemp(path.join(path.dirname(target), ".vocatrya-update-"));
  try {
    const snapshot = path.join(stage, "release.zip");
    await fs.promises.copyFile(filePath, snapshot, fs.constants.COPYFILE_EXCL);
    const hash = crypto.createHash("sha256");
    for await (const chunk of fs.createReadStream(snapshot)) hash.update(chunk);
    if (hash.digest("hex") !== expectedHex) throw new Error("Update changed during staging");
    await run("/usr/bin/ditto", ["-x", "-k", snapshot, stage], { timeout: 180000 });
    await fs.promises.unlink(snapshot);
    await validateApp(path.join(stage, "Vocatrya.app"), version, arch, resources);
    const node = path.join(resources, nativeRuntime("darwin", arch).node);
    await new Promise((resolve, reject) => {
      const helper = spawn(node, [path.join(resources, "mac-apply.cjs"), target, stage, resultPath, String(pid)], {
        detached: true, cwd: "/", stdio: ["ignore", "pipe", "ignore"],
        env: { PATH: "/usr/bin:/bin", HOME: process.env.HOME },
      });
      const fail = () => {
        clearTimeout(timer);
        helper.kill();
        reject(new Error("Mac update helper failed to start"));
      };
      const timer = setTimeout(fail, 15000);
      helper.once("error", fail);
      helper.once("exit", fail);
      helper.stdout.once("data", data => {
        if (data.toString().trim() !== "ready") return fail();
        clearTimeout(timer);
        helper.removeListener("exit", fail);
        helper.stdout.destroy();
        helper.unref();
        resolve();
      });
    });
  } catch (error) {
    await fs.promises.rm(stage, { recursive: true, force: true });
    throw error;
  }
}

module.exports = { verifyManifest, validateApp, prepareMacUpdate };
