const fs = require("node:fs");
const path = require("node:path");
const { nativeRuntime, packagedResources } = require("./native-runtime");

function isForbiddenArtifact(filePath) {
  const name = path.basename(filePath);
  const normalizedName = name.toLowerCase();
  return (
    normalizedName === ".env" ||
    normalizedName.startsWith(".env.") ||
    normalizedName === "secrets.dat" ||
    /\.db(?:-(?:wal|shm))?$/i.test(name) ||
    /\.tmp[^/\\]*$/i.test(name)
  );
}

function scanForbiddenArtifacts(root) {
  return scanTree(root, (absolute) => isForbiddenArtifact(absolute));
}

function isInstallerForbiddenArtifact(filePath, { scanRoot } = {}) {
  if (isForbiddenArtifact(filePath)) return true;
  const name = path.basename(filePath).toLowerCase();
  const relative = scanRoot ? path.relative(scanRoot, filePath) : filePath;
  const parts = relative.split(/[/\\]/).map((part) => part.toLowerCase());
  if (parts.includes(".codex-tmp")) return true;
  if (parts.includes(".playwright-cli")) return true;
  if (parts.includes("playwright-report")) return true;
  if (parts.includes("test-results")) return true;
  if (parts.includes("blob-report")) return true;
  if (name === ".dev-server.log" || name === ".dev-server.err.log") return true;
  if (name.startsWith("npm-debug.log")) return true;
  if (name === "app-update.yml" || name === "dev-app-update.yml" || name === "latest.yml") return true;
  return false;
}

function scanInstallerForbiddenArtifacts(root) {
  return scanTree(root, (absolute) => isInstallerForbiddenArtifact(absolute, { scanRoot: root }));
}

function scanTree(root, predicate) {
  const found = [];
  if (!fs.existsSync(root)) return found;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const absolute = path.join(root, entry.name);
    if (predicate(absolute)) {
      found.push(absolute);
      continue;
    }
    if (entry.isDirectory()) {
      found.push(...scanTree(absolute, predicate));
    }
  }
  return found;
}

function findMissingPackagedResources(appDir, { platform = process.platform, arch = process.arch } = {}) {
  const target = nativeRuntime(platform, arch);
  const mac = platform === "darwin";
  const resources = packagedResources("", platform);
  const backend = path.join(resources, "backend");
  const required = [
    mac ? path.join("Contents", "MacOS", "Vocatrya") : "Vocatrya.exe",
    path.join(backend, "server.js"),
    path.join(backend, "public"),
    path.join(backend, ".next", "static"),
    path.join(backend, "db-tool.cjs"),
    path.join(backend, "node_modules", ".prisma", "client", target.queryEngine),
    path.join(backend, "node_modules", "@img", target.sharp, "index.cjs"),
    path.join(resources, target.node),
    path.join(resources, "licenses", "LICENSE"),
    path.join(resources, "licenses", "THIRD_PARTY_NOTICES.txt"),
    path.join(resources, "build-info.json"),
    path.join(backend, "prisma-runtime", "node_modules", "@prisma", "engines", target.schemaEngine),
    path.join(backend, "prisma-runtime", "schema.prisma"),
    path.join(backend, "prisma-runtime", "node_modules", "prisma", "build", "index.js"),
    path.join(backend, "prisma-runtime", "migrations"),
  ];
  if (mac) required.push(path.join(resources, "icon.png"), path.join(resources, "icon.icns"));
  if (!fs.existsSync(path.join(appDir, resources, "app"))) required.push(path.join(resources, "app.asar"));
  return required.filter((relative) => !fs.existsSync(path.join(appDir, relative)));
}

// Required offline migration artifacts inside an assembled desktop backend:
// bundled schema.prisma, bundled migrations, Prisma CLI entry, native
// schema engine, and the SQLite helper script. Returns human-readable
// relative paths for everything missing (empty means complete).
function findMissingPrismaRuntimeArtifacts(backendRoot, { platform = process.platform, arch = process.arch } = {}) {
  const missing = [];
  const runtimeDir = path.join(backendRoot, "prisma-runtime");
  const requiredFiles = [
    path.join("prisma-runtime", "schema.prisma"),
    path.join("prisma-runtime", "node_modules", "prisma", "build", "index.js"),
    path.join("prisma-runtime", "node_modules", "effect", "package.json"),
    "db-tool.cjs",
  ];
  requiredFiles.push(
    path.join("prisma-runtime", "node_modules", "@prisma", "engines", nativeRuntime(platform, arch).schemaEngine),
  );
  for (const relative of requiredFiles) {
    if (!fs.existsSync(path.join(backendRoot, relative))) {
      missing.push(relative);
    }
  }
  const migrationsDir = path.join(runtimeDir, "migrations");
  if (!fs.existsSync(migrationsDir)) {
    missing.push(path.join("prisma-runtime", "migrations"));
  } else {
    const entries = fs.readdirSync(migrationsDir, { withFileTypes: true });
    if (!entries.some((entry) => entry.isDirectory())) {
      missing.push(path.join("prisma-runtime", "migrations (empty)"));
    }
  }
  return missing;
}

module.exports = {
  findMissingPackagedResources,
  findMissingPrismaRuntimeArtifacts,
  isForbiddenArtifact,
  isInstallerForbiddenArtifact,
  scanForbiddenArtifacts,
  scanInstallerForbiddenArtifacts,
};
