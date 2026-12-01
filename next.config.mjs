import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

const { version: appVersion } = JSON.parse(
  readFileSync(new URL("./package.json", import.meta.url), "utf8"),
);

/** @type {import('next').NextConfig} */
const nextConfig = {
  output: "standalone",
  outputFileTracingRoot: dirname(fileURLToPath(import.meta.url)),
  outputFileTracingExcludes: {
    "*": [
      "./services/managed-ai/**",
      // Workspace/temp/test/doc directories must never be crawled by @vercel/nft.
      "**/.worktrees/**",
      "**/.codex-tmp/**",
      "**/.tmp/**",
      "**/.codegraph/**",
      "**/.playwright-cli/**",
      "**/.wave1-runtime/**",
      "**/.private/**",
      "**/__tests__/**",
      "**/__mocks__/**",
      "**/e2e/**",
      "**/evals/**",
      "**/docs/**",
      "**/wiki/**",
      "**/video/**",
      "**/desktop/**",
      // Dev/build/test/Electron-packaging packages and duplicate Prisma CLI/engines.
      "**/node_modules/.cache/**",
      "**/node_modules/electron/**",
      "**/node_modules/electron-builder/**",
      "**/node_modules/electron-winstaller/**",
      "**/node_modules/app-builder-lib/**",
      "**/node_modules/app-builder-bin/**",
      "**/node_modules/@electron/**",
      "**/node_modules/@electron-internal/**",
      "**/node_modules/@next/swc-*/**",
      "**/node_modules/typescript/**",
      "**/node_modules/playwright/**",
      "**/node_modules/playwright-core/**",
      "**/node_modules/vitest/**",
      "**/node_modules/@vitest/**",
      "**/node_modules/@rolldown/**",
      "**/node_modules/lightningcss/**",
      "**/node_modules/lightningcss-*/**",
      "**/node_modules/eslint/**",
      "**/node_modules/@eslint/**",
      "**/node_modules/@types/**",
      "**/node_modules/prisma/**",
      "**/node_modules/@prisma/engines/**",
      "**/node_modules/effect/**",
      "**/node_modules/@prisma/client/runtime/*.wasm-base64.*",
      "**/node_modules/**/*.map",
      "**/node_modules/**/*.d.ts",
    ],
  },
  devIndicators: false,
  env: {
    // SET-07: the About settings page shows the shipped version. Injecting it
    // here keeps renderer code free of package.json access and any new
    // Electron IPC channel.
    NEXT_PUBLIC_APP_VERSION: appVersion,
  },
  experimental: {
    serverActions: { bodySizeLimit: "6mb" },
    // Canonical resume import accepts files up to 10 MB; leave headroom for
    // multipart/form-data headers so middleware does not truncate valid uploads.
    middlewareClientMaxBodySize: "12mb",
  },
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "X-Frame-Options", value: "DENY" },
        ],
      },
    ];
  },
};

export default nextConfig;
