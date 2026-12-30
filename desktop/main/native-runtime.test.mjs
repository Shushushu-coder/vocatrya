import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { describe, it, expect } from "vitest";
import { nativeRuntime, packagedResources } from "./native-runtime.js";
import { findMissingPackagedResources } from "./artifacts.js";
import { resolveDesktopDataRoot } from "./local-data.js";
import { resolveNodeExecutable } from "./runtime.js";
import { buildMigrationEnv } from "./database-migration.js";

describe("Apple Silicon desktop", () => {
  it("uses Application Support unless an explicit data root is set", () => {
    const home = path.resolve(os.tmpdir(), "本地 用户");
    const platform = "darwin";
    expect(resolveDesktopDataRoot({ platform, env: { HOME: home } })).toBe(
      path.join(home, "Library", "Application Support", "Vocatrya"),
    );
    const root = path.join(home, "test");
    expect(resolveDesktopDataRoot({ platform, env: { HOME: home, VOCATRYA_DESKTOP_DATA_ROOT: root } })).toBe(root);
  });

  it("resolves only the bundled Node and looks for arm64 artifacts in Contents", () => {
    const bundle = fs.mkdtempSync(path.join(os.tmpdir(), "Vocatrya-"));
    const target = { platform: "darwin", arch: "arm64" };
    const appPath = packagedResources(bundle, target.platform);
    const options = { isPackaged: true, appPath, env: { NODE_EXECUTABLE: process.execPath }, ...target };
    try {
      const missing = findMissingPackagedResources(bundle, target);
      expect(missing).toContain(path.join("Contents", "MacOS", "Vocatrya"));
      for (const file of ["schema-engine-darwin-arm64", "libquery_engine-darwin-arm64.dylib.node", "sharp-darwin-arm64"]) {
        expect(missing.some(item => item.includes(file))).toBe(true);
      }
      expect(missing.some(item => item.includes(".exe"))).toBe(false);
      expect(() => resolveNodeExecutable(options)).toThrow(/missing/);
      const node = path.join(appPath, "runtime", "darwin-arm64", "node");
      fs.mkdirSync(path.dirname(node), { recursive: true });
      fs.writeFileSync(node, "fixture");
      expect(resolveNodeExecutable(options)).toBe(node);
      expect(nativeRuntime("darwin", "x64")).toEqual({
        queryEngine: "libquery_engine-darwin.dylib.node",
        schemaEngine: "schema-engine-darwin",
        sharp: "sharp-darwin-x64",
        node: path.join("runtime", "darwin-x64", "node"),
      });
      expect(() => nativeRuntime("darwin", "ia32")).toThrow(/Unsupported/);
    } finally {
      fs.rmSync(bundle, { recursive: true, force: true });
    }
  });

  it("pins the client engine for the migration CLI instead of mutating the signed bundle", () => {
    const env = buildMigrationEnv({
      databaseUrl: "file:/data/test.db", tmpDir: os.tmpdir(),
      baseEnv: { PRISMA_QUERY_ENGINE_LIBRARY: "foreign" },
      schemaEnginePath: "/app/schema-engine-darwin-arm64",
      queryEnginePath: "/app/libquery_engine-darwin-arm64.dylib.node",
    });
    expect(env.PRISMA_QUERY_ENGINE_LIBRARY).toBe("/app/libquery_engine-darwin-arm64.dylib.node");
  });

  it.each(["darwin", "win32"])("exposes platform-appropriate preload bridges on %s", platform => {
    const bridges = new Set();
    vm.runInNewContext(fs.readFileSync(new URL("./preload.js", import.meta.url), "utf8"), {
      process: { platform },
      require: () => ({ contextBridge: { exposeInMainWorld: name => bridges.add(name) }, ipcRenderer: {} }),
    });
    for (const key of ["vocatryaWindow", "vocatryaDesktop", "vocatryaResume"]) expect(bridges.has(key)).toBe(true);
    for (const key of ["vocatryaUpdate", "vocatryaRuntime", "vocatryaAi"]) expect(bridges.has(key)).toBe(true);
  });
});
