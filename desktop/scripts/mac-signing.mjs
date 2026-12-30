import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";

// The update signing key is independent of Apple Developer ID. Never copy
// the private file into the source tree, installer stage or release assets.
export function updateSigningKey() {
  const configured = process.env.VOCATRYA_UPDATE_KEY_FILE;
  const keyFile = configured || path.join(os.homedir(), "Library", "Application Support",
    "Vocatrya Build", "update-signing.pem");
  if (!configured && !fs.existsSync(keyFile)) {
    fs.mkdirSync(path.dirname(keyFile), { recursive: true, mode: 0o700 });
    const { privateKey } = crypto.generateKeyPairSync("ed25519");
    fs.writeFileSync(keyFile, privateKey.export({ format: "pem", type: "pkcs8" }), { mode: 0o600, flag: "wx" });
  }
  const stat = fs.lstatSync(keyFile);
  if (!stat.isFile() || (stat.mode & 0o077)) throw new Error("Use a private, owner-only update signing key file");
  const key = crypto.createPrivateKey(fs.readFileSync(keyFile));
  if (key.asymmetricKeyType !== "ed25519") throw new Error("Expected an Ed25519 update key");
  return key;
}

export function signedManifest(key, sha, name) {
  const line = sha + "  " + name + "\n";
  return line + "# ed25519 " + crypto.sign(null, Buffer.from(line), key).toString("base64") + "\n";
}

export function signBackend(root, identity, run) {
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const file = path.join(root, entry.name);
    if (entry.isDirectory()) signBackend(file, identity, run);
    if (entry.isFile() && /(?:\.(node|dylib)$|^schema-engine-darwin)/.test(entry.name)) {
      run("/usr/bin/codesign", ["--force", "--timestamp", "--options", "runtime", "--sign", identity, file]);
    }
  }
}

// Submit only on an explicit --notarize build. A successful upload alone
// is not approval. Staple and verify the ticket before creating the final ZIP.
export function notarize(app, profile, run) {
  const upload = app + ".submission.zip";
  try {
    run("/usr/bin/ditto", ["-c", "-k", "--keepParent", app, upload]);
    const status = JSON.parse(execFileSync("/usr/bin/xcrun", [
      "notarytool", "submit", upload, "--keychain-profile", profile, "--wait", "--output-format", "json",
    ], { encoding: "utf8" }));
    if (status.status !== "Accepted") throw new Error("Apple notarization failed, submission " + status.id);
    run("/usr/bin/xcrun", ["stapler", "staple", app]);
    run("/usr/bin/xcrun", ["stapler", "validate", app]);
    run("/usr/sbin/spctl", ["--assess", "--type", "execute", "--verbose", app]);
  } finally {
    fs.rmSync(upload, { force: true });
  }
}
