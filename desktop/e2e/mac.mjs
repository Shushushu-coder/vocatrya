// Smoke-test the real macOS bundle, including its bundled Node,
// macOS safeStorage and a second cold start. Never use the user's database.
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { _electron as electron } from "playwright";
import { expect } from "@playwright/test";
import { assertDesktopSurface, checkReopen, register } from "./scenario.mjs";

const bundle = path.resolve(process.argv[2] || `.codex-tmp/mac-installer/dist/${process.arch === "x64" ? "mac" : "mac-arm64"}/Vocatrya.app`);
const executablePath = path.join(bundle, "Contents", "MacOS", "Vocatrya");
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "Vocatrya 测试-"));
const account = { name: "Mac 验收", email: "mac@example.test", password: "A5!" + randomUUID() };
const resume = "本机测试简历";
const job = "桌面应用工程师";

async function createRecords(page, origin) {
  await page.goto(origin + "/dashboard/profile/resumes");
  await page.getByTestId("resume-variant-name-input").fill(resume);
  await page.getByRole("button", { name: "创建简历", exact: true }).first().click();
  await page.waitForURL(/\/dashboard\/profile\/resumes\/[^/]+$/);
  await expect(page.getByTestId("resume-workspace-toolbar")).toContainText(resume);
  console.log("PASS created and opened a resume");

  await page.goto(origin + "/dashboard/myjobs");
  await page.getByTestId("add-job-btn").click();
  const dialog = page.getByRole("dialog");
  for (const [field, value] of [
    ["职位名称", job], ["公司", "本机测试公司"], ["工作地点", "测试园区"], ["求职渠道", "本机测试渠道"],
  ]) {
    const picker = dialog.getByRole("combobox").filter({ hasText: "选择" + field });
    await picker.click();
    const search = page.getByPlaceholder("创建或搜索" + field);
    await search.fill(value);
    await search.press("Enter");
    await expect(dialog.getByRole("combobox").filter({ hasText: value })).toBeVisible();
  }
  await page.getByTestId("save-job-btn").click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("main")).toContainText(job);
  console.log("PASS saved a job");
}

async function checkKeyStorage(page, origin, reopen) {
  // Only the provider's online validation is simulated. The app saves
  // a disposable string through its actual credential broker and SQLite.
  await page.goto(origin + "/dashboard/settings?section=ai-services");
  await page.locator("#ai-services-tab-managed").click();
  const support = page.getByTestId("ai-services-support");
  await expect(support).toContainText("操作系统会保护保存在此设备上的密钥");
  if (!reopen) {
    await page.route(origin + "/api/settings/api-keys/verify", route =>
      route.fulfill({ json: { success: true } }));
    await page.getByTestId("ai-services-byok-available").getByTitle("DeepSeek", { exact: true }).click();
    await page.locator("#key-deepseek").fill("local-test-" + randomUUID());
    await page.getByRole("button", { name: "验证并保存" }).click();
    await expect(page.getByTestId("ai-services-byok-connected")).toContainText("DeepSeek");
    console.log("PASS stored a dummy API key (provider response simulated)");
  } else {
    await support.getByRole("button", { name: "验证受保护密钥" }).click();
    await expect(page.getByText("所有受保护密钥验证通过。", { exact: true }).first()).toBeVisible();
    console.log("PASS OS-protected key verification after restart");
  }
}

// Exercise the actual settings UI, protected ticket flow and CLI runner.
// Refuse to initiate a login unless detection selected the test double.
const testCli = path.join(profile, ".local/bin/codex");
fs.mkdirSync(path.dirname(testCli), { recursive: true });
fs.writeFileSync(testCli, `#!/bin/sh
set -eu
case "$*" in
  --version) echo "codex-cli 0.180.0";;
  login)
    test -z "\${OPENAI_API_KEY:-}"
    test "$HOME" = "$CODEX_HOME/home"
    test -f "$CODEX_HOME/config.toml"
    touch "$CODEX_HOME/mock-session";;
  "login status")
    test -f "$CODEX_HOME/mock-session"
    echo "Logged in using ChatGPT mac@example.test" >&2;;
  logout) rm -f "$CODEX_HOME/mock-session";;
  *) exit 2;;
esac
`, { mode: 0o700 });

async function checkAccount(page, origin, reopen) {
  await page.goto(origin + "/dashboard/settings?section=ai-services");
  await page.locator("#ai-services-tab-account").click();
  const detected = await page.evaluate(() => window.vocatryaRuntime.detect("CODEX_RUNTIME"));
  expect(detected.executablePath).toBe(testCli);
  if (!reopen) await page.getByRole("button", { name: "连接 ChatGPT", exact: true }).click();
  const connected = page.getByTestId("ai-services-account-connected");
  await expect(connected).toContainText("ChatGPT", { timeout: 15000 });
  await connected.getByRole("button", { name: "验证", exact: true }).click();
  await expect(page.getByText("连接已验证。", { exact: true }).first()).toBeVisible();
  console.log("PASS simulated account login and status" + (reopen ? " after restart" : ""));
}

async function run(reopen) {
  const app = await electron.launch({
    executablePath, cwd: "/",
    // Always use a fresh data root. Ad hoc rebuilds can otherwise prompt
    // for access to a previous build's Safe Storage item.
    args: process.env.VOCATRYA_E2E_MOCK_KEYCHAIN === "1" ? ["--use-mock-keychain"] : [],
    env: {
      HOME: os.homedir(), USER: process.env.USER, TMPDIR: os.tmpdir(),
      PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
      VOCATRYA_DESKTOP_DATA_ROOT: profile,
    },
  });
  let page;
  try {
    page = await app.firstWindow();
    page.setDefaultTimeout(15000);
    await page.waitForURL(url => url.hostname === "127.0.0.1" &&
      url.pathname === (reopen ? "/dashboard" : "/signin"), { timeout: 60000 });
    await page.waitForLoadState("networkidle");
    const origin = new URL(page.url()).origin;
    await assertDesktopSurface(page);
    // Keep the macOS login keychain available during app initialization.
    // Redirect CLI discovery before visiting the AI settings page.
    await app.evaluate((_, home) => { process.env.HOME = home; }, profile);
    await expect(page.locator('html[data-platform="darwin"]')).toHaveCount(1);
    expect(await page.evaluate(() => Boolean(window.vocatryaUpdate && window.vocatryaAi && window.vocatryaRuntime))).toBe(true);
    expect(await app.evaluate(({ app, safeStorage }) => app.isPackaged && safeStorage.isEncryptionAvailable())).toBe(true);
    expect((await page.evaluate(() => window.vocatryaDesktop.getState())).trayAvailable).toBe(true);
    expect((await page.evaluate(() => window.vocatryaUpdate.getState())).supported).toBe(true);
    if (!reopen && process.env.VOCATRYA_E2E_CHECK_RELEASE === "1") {
      const check = await page.evaluate(() => window.vocatryaUpdate.checkForUpdate({ force: true }));
      expect(check.ok).toBe(true);
      expect(check.state.check.status).toBe("checked");
      console.log("PASS GitHub release check (no download)");
    }
    if (!reopen) {
      await register(page, origin, account);
      await createRecords(page, origin);
      await checkAccount(page, origin, false);
      await checkKeyStorage(page, origin, false);
    } else {
      await checkReopen(page, origin, account);
      await checkAccount(page, origin, true);
      await checkKeyStorage(page, origin, true);
      await page.goto(origin + "/dashboard/profile/resumes");
      await expect(page.getByTestId("resume-variant-row")).toContainText(resume);
      await page.goto(origin + "/dashboard/myjobs");
      await expect(page.getByRole("main")).toContainText(job);
      console.log("PASS persisted resume and job");
      await page.evaluate(() => window.vocatryaDesktop.setCloseToTray(false));
      const closed = page.waitForEvent("close");
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
      await closed;
      const restored = app.waitForEvent("window", { timeout: 15000 });
      await app.evaluate(({ app }) => { app.emit("activate"); });
      page = await restored;
      await page.waitForURL(origin + "/dashboard");
      await assertDesktopSurface(page);
      console.log("PASS restored a closed window on Dock activation");
    }
  } catch (error) {
    if (page && !page.isClosed()) {
      await page.screenshot({ path: path.join(profile, "failure.png"), scale: "css", timeout: 3000 }).catch(() => {});
    }
    throw error;
  } finally {
    await app.close();
  }
}

try {
  await run(false);
  await run(true);
  execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", bundle]);
  console.log("PASS bundle signature after both launches, mock Keychain:", process.env.VOCATRYA_E2E_MOCK_KEYCHAIN === "1");
  fs.rmSync(profile, { recursive: true, force: true });
} catch (error) {
  console.error("Test profile retained for inspection:", profile);
  throw error;
}
