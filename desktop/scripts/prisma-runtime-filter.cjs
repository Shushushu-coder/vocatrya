const fs = require("node:fs");
const path = require("node:path");

// Input is relative to prisma-runtime/node_modules, never an application path.
function isExcludedPrismaRuntimeArtifact(relativePath) {
  const normalized = relativePath.replaceAll("\\", "/");
  const inTree = (root) => normalized === root || normalized.startsWith(`${root}/`);
  const base = path.posix.basename(normalized);
  return (
    inTree("@prisma/engines/node_modules/.cache") ||
    normalized.endsWith(".map") ||
    normalized.endsWith(".d.ts") ||
    normalized.endsWith(".d.mts") ||
    normalized.endsWith(".d.cts") ||
    inTree("effect/src") ||
    inTree("effect/dist/dts") ||
    // Offline `prisma migrate deploy` invokes the native schema engine only;
    // the native query engine lives in backend/node_modules/.prisma/client/.
    normalized === "prisma/libquery_engine-darwin.dylib.node" ||
    normalized === "@prisma/engines/libquery_engine-darwin.dylib.node" ||
    normalized === "prisma/libquery_engine-darwin-arm64.dylib.node" ||
    normalized === "@prisma/engines/libquery_engine-darwin-arm64.dylib.node" ||
    normalized === "prisma/query_engine-windows.dll.node" ||
    normalized === "@prisma/engines/query_engine-windows.dll.node" ||
    // Edge/WASM query engines & compilers are only for Prisma Client driver adapters,
    // never for `prisma migrate deploy` (schema_engine_bg / prisma_schema_build_bg stay).
    (inTree("prisma/build") &&
      (base.startsWith("query_engine_bg.") || base.startsWith("query_compiler_bg."))) ||
    (inTree("prisma/prisma-client/runtime") && base.includes(".wasm-base64."))
  );
}

function scanExcludedPrismaRuntimeArtifacts(runtimeDir) {
  const modulesDir = path.join(runtimeDir, "node_modules");
  const found = [];
  function walk(dir) {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const absolute = path.join(dir, entry.name);
      if (isExcludedPrismaRuntimeArtifact(path.relative(modulesDir, absolute))) {
        found.push(absolute);
      } else if (entry.isDirectory()) {
        walk(absolute);
      }
    }
  }
  walk(modulesDir);
  return found;
}

module.exports = { isExcludedPrismaRuntimeArtifact, scanExcludedPrismaRuntimeArtifacts };
