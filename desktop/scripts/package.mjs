import { updateSigningKey, signedManifest, signBackend, notarize } from "./mac-signing.mjs";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { assembleDesktopBackend, prepareMacIcon } from "./assemble.mjs";
import { generateNotices } from "./generate-notices.mjs";
import { prepareBundledNode } from "./node-runtime.mjs";
import { verifyInstalledLayout } from "./verify-installer.mjs";
import { migrationNamesSha256 } from "./release-manifest.mjs";
import { scanManagedSecrets } from "./scan-managed-secrets.mjs";

const require = createRequire(import.meta.url);
const identity = require("../main/installer-identity.js");
const { scanInstallerForbiddenArtifacts: scanForbidden } = require("../main/artifacts.js");

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const isMac = process.platform === "darwin";
const { nativeRuntime } = require("../main/native-runtime.js");
const target = nativeRuntime();
const installerRoot = path.join(repoRoot, ".codex-tmp", isMac ? "mac-installer" : "windows-installer");
const stageRoot = path.join(installerRoot, "stage");
const distRoot = path.join(installerRoot, "dist");

function parseArgs(argv) {
  return {
    dirOnly: argv.includes("--dir"),
    skipNextBuild: argv.includes("--skip-next-build"),
  };
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: repoRoot,
    stdio: "inherit",
    windowsHide: true,
    env: options.env || process.env,
    shell: options.shell || false,
  });
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed with exit code ${result.status}`);
  }
  return result;
}

function gitCommit() {
  const result = spawnSync("git", ["rev-parse", "HEAD"], {
    cwd: repoRoot,
    encoding: "utf8",
    windowsHide: true,
  });
  if (result.status !== 0) return "unknown";
  return result.stdout.trim();
}

function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex");
}

function installedPackageVersion(name) {
  try {
    return require(path.join(repoRoot, "node_modules", name, "package.json")).version;
  } catch {
    return "unknown";
  }
}

function packageVersion() {
  return JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8")).version;
}

const args = parseArgs(process.argv.slice(2));
const developerId = isMac && process.env.VOCATRYA_MAC_IDENTITY;
const submitToApple = isMac && process.argv.includes("--notarize");
const profile = process.env.VOCATRYA_NOTARY_PROFILE;
if (submitToApple && (!profile || !developerId)) {
  throw new Error("--notarize requires VOCATRYA_MAC_IDENTITY and VOCATRYA_NOTARY_PROFILE");
}
if (developerId && !/^Developer ID Application: .+ \([A-Z0-9]{10}\)$/.test(developerId)) {
  throw new Error("Set VOCATRYA_MAC_IDENTITY to the full Developer ID Application certificate name");
}
const updateKey = isMac && updateSigningKey();
fs.rmSync(stageRoot, { recursive: true, force: true });
fs.rmSync(distRoot, { recursive: true, force: true });
fs.mkdirSync(stageRoot, { recursive: true });

const version = packageVersion();
// Release notes gate: every shipped install carries curated notes for its
// version, so fail before the expensive build when the file is absent or
// missing a locale section.
const releaseNotesPath = path.join(repoRoot, "release-notes", `${version}.md`);
if (!fs.existsSync(releaseNotesPath)) {
  throw new Error(`Release notes missing for ${version}: expected release-notes/${version}.md`);
}
{
  const notesSource = fs.readFileSync(releaseNotesPath, "utf8");
  for (const section of ["zh-CN", "en"]) {
    if (!new RegExp(`^## ${section}\\s*$`, "m").test(notesSource)) {
      throw new Error(`Release notes gate: release-notes/${version}.md is missing its '## ${section}' section`);
    }
  }
}

if (!args.skipNextBuild) {
  if (isMac) {
    run(process.execPath, [require.resolve("prisma/build/index.js"), "generate"]);
    run(process.execPath, [require.resolve("next/dist/bin/next"), "build"], {
      env: { ...process.env, NODE_OPTIONS: process.env.NODE_OPTIONS || "--max-old-space-size=8192" },
    });
  } else {
    run("npm", ["run", "build"], { shell: true });
  }
}

const assembly = assembleDesktopBackend({ repoRoot, outputRoot: stageRoot });
if (isMac) {
  // Resolve the pinned local Electron distribution before the builder runs.
  require("electron");
  const resources = path.join(stageRoot, "resources");
  await prepareMacIcon(resources);
  fs.writeFileSync(path.join(resources, "update-public.pem"),
    crypto.createPublicKey(updateKey).export({ type: "spki", format: "pem" }));
  fs.copyFileSync(path.join(repoRoot, "desktop/main/mac-apply.cjs"), path.join(resources, "mac-apply.cjs"));
  if (developerId) signBackend(path.join(resources, "backend"), developerId, run);
}
const nodeLicensePath = path.join(stageRoot, "resources", "licenses", "NODE-LICENSE.txt");
const nodeResult = prepareBundledNode({
  root: repoRoot,
  destinations: [path.join(stageRoot, "resources", target.node)],
  env: process.env,
  extractLicenseTo: nodeLicensePath,
});

generateNotices({
  root: repoRoot,
  outputDir: path.join(stageRoot, "resources", "licenses"),
  nodeLicensePath,
  backendNodeModules: path.join(stageRoot, "resources", "backend", "node_modules"),
});

const buildInfo = {
  appVersion: version,
  buildCommit: gitCommit(),
  builtAt: new Date().toISOString(),
  desktopAppId: identity.DESKTOP_APP_ID,
  productName: identity.PRODUCT_NAME,
  nodeVersion: nodeResult.nodeVersion,
  nodeExeSha256: nodeResult.nodeExeSha256,
  electronVersion: installedPackageVersion("electron"),
  prismaVersion: installedPackageVersion("prisma"),
  architecture: isMac ? process.arch : identity.TARGET_ARCH,
  migrationCount: assembly.prismaRuntime.migrationCount,
  migrationNamesSha256: migrationNamesSha256(assembly.prismaRuntime.migrationNames || []),
  codeSigning: developerId ? "DEVELOPER_ID" : isMac ? "AD_HOC" : "NOT_IMPLEMENTED",
  // Route A in-app update (desktop/main/app-update.js): whitelisted HTTPS
  // download + mandatory SHA256SUMS verification + NSIS /S handoff.
  // Installer binaries remain unsigned — the status names the mechanism,
  // not a signing guarantee.
  autoUpdate: isMac ? "ED25519_SHA256" : "SELF_UPDATE_SHA256_VERIFIED",
};
fs.writeFileSync(
  path.join(stageRoot, "resources", "build-info.json"),
  `${JSON.stringify(buildInfo, null, 2)}\n`,
  "utf8",
);

const stagedForbidden = scanForbidden(stageRoot);
if (stagedForbidden.length > 0) {
  throw new Error(`Forbidden artifacts in installer stage:\n${stagedForbidden.join("\n")}`);
}

const builderArgs = [
  path.join(repoRoot, "node_modules", "electron-builder", "cli.js"),
  "--config",
  isMac ? "desktop/electron-builder.mac.yml" : "desktop/electron-builder.yml",
  isMac ? "--mac" : "--win",
  isMac ? `--${process.arch}` : "--x64",
  "--publish",
  "never",
];
if (developerId) builderArgs.push(
  "--config.mac.identity=" + developerId.slice("Developer ID Application: ".length),
  "--config.mac.hardenedRuntime=true", "--config.forceCodeSigning=true",
);
if (isMac || args.dirOnly) builderArgs.push("--dir");

run(process.execPath, builderArgs, {
  env: {
    ...process.env,
    CSC_IDENTITY_AUTO_DISCOVERY: developerId ? "true" : "false",
  },
});

const unpackedDir = isMac
  ? path.join(distRoot, process.arch === "x64" ? "mac" : "mac-arm64", "Vocatrya.app")
  : path.join(distRoot, "win-unpacked");
if (isMac) run("/usr/bin/codesign", ["--verify", "--deep", "--strict", unpackedDir]);
if (developerId) run("/usr/bin/codesign", [
  "--verify", "--strict", "-R=anchor apple generic and certificate leaf[subject.OU] = " +
    JSON.stringify(developerId.slice(-11, -1)), unpackedDir,
]);
if (submitToApple) notarize(unpackedDir, profile, run);
const managedSecretFailures = scanManagedSecrets(unpackedDir);
if (managedSecretFailures.length) throw new Error(`Hosted secret isolation failed in package: ${managedSecretFailures.join(", ")}`);
const unpackedReport = verifyInstalledLayout(unpackedDir);
const artifactName = isMac ? `Vocatrya-${version}-mac-${process.arch}.zip` : `Vocatrya-Setup-${version}-x64.exe`;
const artifactPath = path.join(distRoot, artifactName);
let installerSha256 = null;
if (!args.dirOnly) {
  if (isMac) run("/usr/bin/ditto", ["-c", "-k", "--keepParent", unpackedDir, artifactPath]);
  if (!fs.existsSync(artifactPath)) {
    throw new Error(`Installer artifact missing: ${artifactPath}`);
  }
  installerSha256 = sha256File(artifactPath);
  if (isMac) fs.writeFileSync(artifactPath + ".sha256", signedManifest(updateKey, installerSha256, artifactName));
  fs.writeFileSync(path.join(distRoot, "SHA256SUMS.txt"), `${installerSha256}  ${artifactName}\n`, "utf8");
  for (const leftover of fs.readdirSync(distRoot)) {
    if (leftover.endsWith(".blockmap") || leftover === "latest.yml" || leftover === "builder-debug.yml") {
      fs.rmSync(path.join(distRoot, leftover), { force: true });
    }
  }
}

const summary = {
  version,
  buildInfo,
  assembly: {
    prismaQueryEngine: assembly.prismaQueryEngine,
    ...(isMac ? { sharpRuntime: assembly.sharpRuntime } : { sharpWindowsRuntime: assembly.sharpWindowsRuntime }),
    migrationCount: assembly.prismaRuntime.migrationCount,
  },
  node: nodeResult,
  unpacked: unpackedReport,
  installerArtifact: args.dirOnly ? null : artifactPath,
  installerSha256,
};
fs.writeFileSync(path.join(installerRoot, "package-summary.json"), `${JSON.stringify(summary, null, 2)}\n`, "utf8");
console.log(JSON.stringify(summary, null, 2));
