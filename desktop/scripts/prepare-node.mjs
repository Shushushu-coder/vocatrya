import path from "node:path";
import { fileURLToPath } from "node:url";
import { prepareBundledNode } from "./node-runtime.mjs";
import native from "../main/native-runtime.js";

const { node } = native.nativeRuntime();
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const destination = path.join(repoRoot, ".codex-tmp", "desktop-poc", node);
const packagedDestination = path.join(repoRoot, ".codex-tmp", "desktop-poc", "resources", node);

const result = prepareBundledNode({
  root: repoRoot,
  destinations: [destination, packagedDestination],
  env: process.env,
});
console.log(`Prepared ${destination} (${result.nodeVersion}, sha256 ${result.nodeExeSha256})`);
