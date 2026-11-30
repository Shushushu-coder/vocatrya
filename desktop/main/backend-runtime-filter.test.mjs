import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { copyFiltered } from "../scripts/assemble.mjs";

const require = createRequire(import.meta.url);
const {
  isExcludedBackendNodeModuleArtifact,
  scanExcludedBackendNodeModuleArtifacts,
} = require("../scripts/backend-runtime-filter.cjs");

describe("backend standalone node_modules filter", () => {
  it.each([
    "electron",
    "electron/dist/electron.exe",
    "electron-winstaller/vendor/Setup.pdb",
    "app-builder-lib/out/index.js",
    "@electron-internal/extract-zip/index.js",
    "@next/swc-win32-x64-msvc/next-swc.win32-x64-msvc.node",
    "typescript/lib/typescript.js",
    "@rolldown/binding-win32-x64-msvc/rolldown-binding.win32-x64-msvc.node",
    "lightningcss-win32-x64-msvc/lightningcss.win32-x64-msvc.node",
    "playwright-core/index.js",
    "playwright/index.js",
    ".cache/prisma/master/hash/windows/libquery-engine",
    "prisma/query_engine-windows.dll.node",
    "@prisma/engines/schema-engine-windows.exe",
    "effect/dist/cjs/index.js",
    ".prisma/client/index.d.ts",
    ".prisma/client/query_engine_bg.wasm",
    "@prisma/client/runtime/query_engine_bg.postgresql.wasm-base64.js",
    "@prisma/client/runtime/query_compiler_bg.sqlite.wasm-base64.mjs",
    "@prisma/client/runtime/library.js.map",
    "next/dist/server/index.d.ts",
    "@types/node/index.d.ts",
  ])("excludes %s", (entry) => {
    expect(isExcludedBackendNodeModuleArtifact(entry)).toBe(true);
  });

  it.each([
    "next/dist/server/next-server.js",
    ".prisma/client/query_engine-windows.dll.node",
    ".prisma/client/index.js",
    ".prisma/client/schema.prisma",
    "@prisma/client/index.js",
    "@prisma/client/runtime/library.js",
    "@img/sharp-win32-x64/index.cjs",
    "@img/sharp-win32-x64/lib/libvips-42.dll",
    "sharp/lib/index.js",
    "react/index.js",
    "react-dom/index.js",
    "next-auth/index.js",
    "ai/dist/index.mjs",
    "zod/index.js",
    "docx/build/index.cjs",
    "unpdf/dist/index.mjs",
  ])("retains %s", (entry) => {
    expect(isExcludedBackendNodeModuleArtifact(entry)).toBe(false);
  });

  it("strips excluded backend node_modules during standalone copy and passes scanner", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "voc-backend-filter-"));
    try {
      const standalone = path.join(root, "standalone");
      const out = path.join(root, "backend");
      const write = (rel, text = "fixture") => {
        const abs = path.join(standalone, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, text);
      };
      const retained = [
        "server.js",
        "node_modules/.prisma/client/query_engine-windows.dll.node",
        "node_modules/.prisma/client/index.js",
        "node_modules/@prisma/client/runtime/library.js",
        "node_modules/@img/sharp-win32-x64/index.cjs",
        "node_modules/next/dist/server/next-server.js",
      ];
      const excluded = [
        "node_modules/electron/dist/electron.exe",
        "node_modules/@next/swc-win32-x64-msvc/next-swc.win32-x64-msvc.node",
        "node_modules/prisma/query_engine-windows.dll.node",
        "node_modules/@prisma/engines/schema-engine-windows.exe",
        "node_modules/.cache/prisma/libquery-engine",
        "node_modules/.prisma/client/index.d.ts",
        "node_modules/@prisma/client/runtime/query_engine_bg.sqlite.wasm-base64.js",
        "node_modules/typescript/lib/typescript.js",
        "node_modules/playwright-core/index.js",
      ];
      for (const rel of [...retained, ...excluded]) write(rel);

      copyFiltered(standalone, out, { excludeBackendNodeModules: true });

      for (const rel of retained) {
        expect(fs.existsSync(path.join(out, rel)), rel).toBe(true);
      }
      for (const rel of excluded) {
        expect(fs.existsSync(path.join(out, rel)), rel).toBe(false);
      }
      expect(scanExcludedBackendNodeModuleArtifacts(out)).toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
