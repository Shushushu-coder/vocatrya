import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { sha256FileSync, nodeIdentity } from "./node-runtime.mjs";

const require = createRequire(import.meta.url);
const {
  findMissingPackagedResources,
  findMissingPrismaRuntimeArtifacts,
  scanInstallerForbiddenArtifacts,
} = require("../main/artifacts.js");
const { nativeRuntime, packagedResources } = require("../main/native-runtime.js");
const { scanExcludedPrismaRuntimeArtifacts } = require("./prisma-runtime-filter.cjs");
const { scanExcludedBackendNodeModuleArtifacts } = require("./backend-runtime-filter.cjs");

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

const FOREIGN_BINARY = /(schema-engine-(darwin|linux|debian|rhel|freebsd)|query_engine-(darwin|linux|debian)|sharp-(linux|darwin|wasm|arm)|libvips.*(?:linux|darwin)|node\.exe)/i;

function walkFiles(root) {
  const files = [];
  if (!fs.existsSync(root)) return files;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const absolute = path.join(root, entry.name);
    if (entry.isDirectory()) files.push(...walkFiles(absolute));
    else files.push(absolute);
  }
  return files;
}

function scanForeignPlatformPayloads(appDir, isMac) {
  const hits = [];
  for (const filePath of walkFiles(appDir)) {
    const relative = path.relative(appDir, filePath);
    const name = path.basename(filePath);
    const lower = relative.replaceAll("\\", "/").toLowerCase();
    if (isMac) {
      if (/\.(exe|dll|so)$|(?:query_engine|schema-engine|sharp)-(?:windows|win32|linux|debian)/i.test(name)) hits.push(relative);
      continue;
    }
    if (lower.endsWith("/runtime/win32-x64/node.exe")) continue;
    if (name === "node.exe" && !lower.includes("/win32-x64/")) {
      hits.push(relative);
      continue;
    }
    if (/\.(node|dll|exe|so|dylib)$/i.test(name) && FOREIGN_BINARY.test(name) && !/windows|win32-x64/i.test(name)) {
      hits.push(relative);
    }
    if (/\.(so|dylib)$/i.test(name)) hits.push(relative);
    if (/query_engine-(darwin|linux)/i.test(name)) hits.push(relative);
    if (/schema-engine-(darwin|linux|debian|rhel)/i.test(name)) hits.push(relative);
  }
  return [...new Set(hits)];
}

function asarContainsRootNodeModules(resources) {
  const asarPath = path.join(resources, "app.asar");
  if (!fs.existsSync(asarPath)) return false;
  try {
    const asar = require("@electron/asar");
    const entries = asar.listPackage(asarPath, { isPack: false });
    return entries.some((entry) => String(entry).replaceAll("\\", "/").includes("/node_modules/") || String(entry).replaceAll("\\", "/").endsWith("/node_modules") || String(entry).replaceAll("\\", "/") === "node_modules");
  } catch {
    return false;
  }
}

function countMigrations(backend) {
  const dir = path.join(backend, "prisma-runtime", "migrations");
  if (!fs.existsSync(dir)) return 0;
  return fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).length;
}

function directorySizeBytes(root) {
  let total = 0;
  for (const filePath of walkFiles(root)) {
    try {
      total += fs.statSync(filePath).size;
    } catch {
      // Skip unreadable entries during size review.
    }
  }
  return total;
}

export function inspectInstalledLayout(appDir) {
  const isMac = process.platform === "darwin";
  const platform = isMac ? "darwin" : "win32";
  const resources = packagedResources(appDir, platform);
  const backend = path.join(resources, "backend");
  const missing = findMissingPackagedResources(appDir, { platform });
  const prismaMissing = findMissingPrismaRuntimeArtifacts(backend, { platform });
  const forbidden = scanInstallerForbiddenArtifacts(appDir);
  forbidden.push(...scanExcludedPrismaRuntimeArtifacts(path.join(backend, "prisma-runtime")));
  forbidden.push(...scanExcludedBackendNodeModuleArtifacts(backend));
  const foreign = scanForeignPlatformPayloads(appDir, isMac);
  const nodeExe = path.join(resources, nativeRuntime(platform).node);
  if (isMac) {
    for (const file of ["update-public.pem", "mac-apply.cjs"]) {
      if (!fs.existsSync(path.join(resources, file))) missing.push(file);
    }
  }
  const nodeSha = fs.existsSync(nodeExe) ? sha256FileSync(nodeExe) : null;
  const exePath = isMac ? path.join(appDir, "Contents", "MacOS", "Vocatrya") : path.join(appDir, "Vocatrya.exe");
  return {
    appDir,
    exePath: fs.existsSync(exePath) ? exePath : null,
    missingResources: missing,
    missingPrismaRuntime: prismaMissing,
    forbiddenArtifacts: forbidden,
    foreignPlatformBinaries: foreign,
    migrationCount: countMigrations(backend),
    bundledNodeSha256: nodeSha,
    bundledNodeSha256Matches: nodeSha ? nodeSha.toLowerCase() === nodeIdentity.NODE_EXE_SHA256.toLowerCase() : false,
    asarHasRootNodeModules: asarContainsRootNodeModules(resources),
    installedSizeBytes: directorySizeBytes(appDir),
  };
}

export function verifyInstalledLayout(appDir) {
  const report = inspectInstalledLayout(appDir);
  const errors = [];
  if (report.missingResources.length) errors.push(`Missing resources:\n${report.missingResources.join("\n")}`);
  if (report.missingPrismaRuntime.length) {
    errors.push(`Missing Prisma runtime:\n${report.missingPrismaRuntime.join("\n")}`);
  }
  if (report.forbiddenArtifacts.length) {
    errors.push(`Forbidden artifacts:\n${report.forbiddenArtifacts.join("\n")}`);
  }
  if (report.foreignPlatformBinaries.length) {
    errors.push(`Foreign platform binaries:\n${report.foreignPlatformBinaries.join("\n")}`);
  }
  if (!report.bundledNodeSha256Matches) {
    errors.push(`Bundled Node SHA-256 mismatch: ${report.bundledNodeSha256}`);
  }
  if (report.asarHasRootNodeModules) {
    errors.push("app.asar unexpectedly contains repository node_modules");
  }
  if (report.migrationCount < 1) errors.push("No Prisma migrations packaged");
  if (errors.length) {
    const failure = new Error(errors.join("\n\n"));
    failure.report = report;
    throw failure;
  }
  return report;
}

const isMainModule = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMainModule) {
  const defaultDir = process.platform === "darwin"
    ? path.join(repoRoot, ".codex-tmp", "mac-installer", "dist", process.arch === "x64" ? "mac" : "mac-arm64", "Vocatrya.app")
    : path.join(repoRoot, ".codex-tmp", "windows-installer", "dist", "win-unpacked");
  const appDir = path.resolve(process.argv[2] || defaultDir);
  const report = verifyInstalledLayout(appDir);
  console.log(JSON.stringify(report, null, 2));
}
