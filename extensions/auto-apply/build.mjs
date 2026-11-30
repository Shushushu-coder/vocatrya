// Bundles src/content/ modules into a single self-executing content script.
// Output keeps the MV3 injection contract: src/content.js stays a classic
// script IIFE (not ESM) loaded via chrome.scripting.executeScript({files}).
import { build } from "esbuild";

await build({
  entryPoints: ["src/content/index.js"],
  bundle: true,
  format: "iife",
  charset: "utf8",
  target: "chrome110",
  outfile: "src/content.js",
  loader: { ".css": "text" },
  logLevel: "info"
});
