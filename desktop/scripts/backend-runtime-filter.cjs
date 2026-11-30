"use strict";

const fs = require("node:fs");
const path = require("node:path");

// Packages that must never ship inside resources/backend/node_modules.
// Dev/build/test/Electron-packaging dependencies and duplicate Prisma CLI/engine
// packages (offline migrations live separately under resources/backend/prisma-runtime).
const EXCLUDED_TOP_LEVEL_PACKAGES = new Set([
  ".cache",
  // Desktop shell & packaging toolchains (Vocatrya.exe already is Electron).
  "electron",
  "electron-builder",
  "electron-publish",
  "electron-winstaller",
  "app-builder-lib",
  "app-builder-bin",
  "builder-util",
  "builder-util-runtime",
  "dmg-builder",
  "7zip-bin",
  "7zip-bin-win",
  "postject",
  "rcedit",
  "rosetta",
  "sumchecker",
  "temp-file",
  // Build, lint, typecheck, and test toolchains.
  "typescript",
  "ts-node",
  "tailwindcss",
  "lightningcss",
  "playwright",
  "playwright-core",
  "vitest",
  "vite",
  "jsdom",
  "eslint",
  "eslint-config-next",
  // Prisma CLI & engines (backend runtime uses @prisma/client + .prisma/client only).
  "prisma",
  "effect",
]);

const EXCLUDED_SCOPED_PACKAGES = new Set([
  "@prisma/engines",
  "@prisma/engines-version",
  "@prisma/config",
  "@prisma/fetch-engine",
  "@prisma/get-platform",
]);

const EXCLUDED_SCOPES = new Set([
  "@electron",
  "@electron-internal",
  "@rolldown",
  "@tailwindcss",
  "@vitest",
  "@vitejs",
  "@testing-library",
  "@eslint",
  "@typescript-eslint",
  "@types",
]);

const EXCLUDED_PACKAGE_PREFIXES = [
  "@next/swc-",
  "lightningcss-",
];

function topLevelPackageName(normalized) {
  const parts = normalized.split("/");
  if (parts[0].startsWith("@") && parts.length >= 2) {
    return `${parts[0]}/${parts[1]}`;
  }
  return parts[0];
}

// Input is relative to backend/node_modules, never an application path.
function isExcludedBackendNodeModuleArtifact(relativePath) {
  const normalized = relativePath.replaceAll("\\", "/");
  if (!normalized || normalized === ".") return false;

  const firstSegment = normalized.split("/")[0];
  if (EXCLUDED_SCOPES.has(firstSegment)) return true;
  if (EXCLUDED_TOP_LEVEL_PACKAGES.has(firstSegment)) return true;

  const pkgName = topLevelPackageName(normalized);
  if (EXCLUDED_SCOPED_PACKAGES.has(pkgName)) return true;
  if (EXCLUDED_PACKAGE_PREFIXES.some((prefix) => pkgName.startsWith(prefix))) {
    return true;
  }

  // Non-runtime artifacts (sourcemaps & TypeScript declarations).
  if (
    normalized.endsWith(".map") ||
    normalized.endsWith(".d.ts") ||
    normalized.endsWith(".d.mts") ||
    normalized.endsWith(".d.cts")
  ) {
    return true;
  }

  // Prisma Edge/Worker WASM bundles are never loaded by the Node.js desktop backend
  // (which uses @prisma/client/runtime/library.js + .prisma/client/query_engine-windows.dll.node).
  if (
    normalized.startsWith("@prisma/client/runtime/") &&
    normalized.includes(".wasm-base64.")
  ) {
    return true;
  }
  if (normalized === ".prisma/client/query_engine_bg.wasm") {
    return true;
  }

  return false;
}

function scanExcludedBackendNodeModuleArtifacts(backendDir) {
  const modulesDir = path.join(backendDir, "node_modules");
  const found = [];
  function walk(dir) {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const absolute = path.join(dir, entry.name);
      const relative = path.relative(modulesDir, absolute);
      if (isExcludedBackendNodeModuleArtifact(relative)) {
        found.push(absolute);
      } else if (entry.isDirectory()) {
        walk(absolute);
      }
    }
  }
  walk(modulesDir);
  return found;
}

module.exports = {
  isExcludedBackendNodeModuleArtifact,
  scanExcludedBackendNodeModuleArtifacts,
};
