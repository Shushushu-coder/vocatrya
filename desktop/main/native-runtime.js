"use strict";

const path = require("node:path");

// The standalone backend, migration CLI and packaged app must agree on the
// native payload. Windows distribution is x64, even on an ARM build host.
function nativeRuntime(platform = process.platform, arch = process.arch) {
  if (platform === "win32") {
    return {
      node: path.join("runtime", "win32-x64", "node.exe"),
      queryEngine: "query_engine-windows.dll.node",
      schemaEngine: "schema-engine-windows.exe",
      sharp: "sharp-win32-x64",
    };
  }
  if (platform === "darwin" && ["arm64", "x64"].includes(arch)) {
    const prisma = arch === "x64" ? "darwin" : "darwin-arm64";
    return {
      node: path.join("runtime", `darwin-${arch}`, "node"),
      queryEngine: `libquery_engine-${prisma}.dylib.node`,
      schemaEngine: `schema-engine-${prisma}`,
      sharp: `sharp-darwin-${arch}`,
    };
  }
  throw new Error(`Unsupported desktop runtime: ${platform}-${arch}`);
}

function packagedResources(appDir, platform = process.platform) {
  return platform === "darwin" ? path.join(appDir, "Contents", "Resources") : path.join(appDir, "resources");
}

module.exports = { nativeRuntime, packagedResources };
