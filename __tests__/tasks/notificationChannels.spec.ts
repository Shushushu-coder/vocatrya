// @vitest-environment node
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import { EventEmitter } from "node:events";
import { calendarFile } from "@/lib/reminders/calendarFile";
import { formatPush, saveChannel, readChannel, removeChannel, sendPush } from "@/lib/reminders/serverChan";

const transport = vi.hoisted(() => vi.fn());
vi.mock("node:https", () => ({ request: transport }));

it("keeps date-only tasks, filters history and safely folds UTF-8 with alarm offsets", () => {
  const now = new Date("2026-12-20T18:00:00Z");
  const item = { id: "a", kind: "step" as const, title: "面试".repeat(35) + ",;\nEND:VEVENT",
    href: "", dateOn: null, at: "2026-12-21T14:00:00+08:00", overdue: false };
  const { count, content } = calendarFile([item, { ...item, completed: true },
    { ...item, dateOn: "2026-12-20" }, { ...item, at: "2025-01-01T00:00:00Z" },
    { ...item, dateOn: "2026-12-21", id: "b" }], "Asia/Shanghai", 30, now);
  expect(count).toBe(2);
  expect(content.split("\r\n").every(line => Buffer.byteLength(line) <= 75)).toBe(true);
  expect(content.replaceAll("\r\n ", "")).toContain("\\,\\;\\nEND:VEVENT");
  expect(content).toContain("DTSTART:20261221T060000Z");
  expect(content).toContain("DTSTART;VALUE=DATE:20261221");
  expect(content).toContain("TRIGGER:-PT30M");
  expect(content).toContain("TRIGGER:PT9H");
  expect(calendarFile([item], "UTC", 0, now).content).toContain("TRIGGER:PT0M");
});

it("keeps content private unless enabled, encrypts per account and checks the API response", async () => {
  mkdirSync(".tmp/mobile-reminders", { recursive: true });
  const dir = mkdtempSync(path.resolve(".tmp/mobile-reminders/wechat-test-"));
  vi.stubEnv("DATABASE_URL", "file:" + path.join(dir, "test.db"));
  vi.stubEnv("ENCRYPTION_KEY", "test-only-encryption");
  vi.stubEnv("VOCATRYA_CREDENTIAL_URL", "");
  try {
    const key = "SCT12345678fake";
    await expect(saveChannel("a", true, false, key + "/bad")).rejects.toThrow();
    await saveChannel("a", true, false, key);
    expect(readFileSync(path.join(dir, readdirSync(dir)[0]), "utf8")).not.toContain(key);
    expect(await readChannel("b")).toBeNull();
    const channel = (await readChannel("a"))!;
    expect(channel.enabled).toBe(true);
    const rows = [{ title: "面试", body: "Acme", anchorAt: new Date("2026-12-20T03:00:00Z") }];
    const message = formatPush(rows, false, "Asia/Shanghai");
    expect(message.title).toContain("11:00");
    expect(JSON.stringify(message)).not.toMatch(/面试|Acme/);
    expect(formatPush(rows, true, "UTC").desp).toContain("Acme");
    expect(await sendPush("b", channel, message)).toBe(false);
    expect(transport).not.toHaveBeenCalled();
    for (const code of [0, 400]) {
      transport.mockImplementationOnce((options, receive) => {
        expect(options.hostname).toBe("sctapi.ftqq.com");
        expect(options.path).toBe("/" + key + ".send");
        return Object.assign(new EventEmitter(), { end(body: string) {
          expect(new URLSearchParams(body).get("channel")).toBe("9");
          const response = Object.assign(new EventEmitter(), { statusCode: 200, setEncoding: vi.fn() });
          receive(response);
          response.emit("data", JSON.stringify({ code }));
          response.emit("end");
        } });
      });
      expect(await sendPush("a", channel, message)).toBe(code === 0);
    }
    await saveChannel("a", false, true, "");
    expect(await readChannel("a")).toMatchObject({ enabled: false, details: true, encryptedKey: channel.encryptedKey });
    await removeChannel("a");
    expect(await readChannel("a")).toBeNull();
  } finally {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }
});

vi.mock("@/lib/db", () => ({ default: {} }));
vi.mock("@/actions/shared", () => ({ requireUser: async () => ({ id: "a" }) }));
vi.mock("@/lib/userSettings/timeZone.server", () => ({ getUserTimeZone: async () => "Asia/Shanghai" }));
vi.mock("@/lib/reminders/reminderService", () => ({
  claimDueReminders: vi.fn(async () => [
    { id: "1", title: "面试", body: "Acme", anchorAt: new Date(), deepLink: "/dashboard" },
  ]),
  reconcileReminders: vi.fn(),
  expireStaleReminders: vi.fn(),
}));

it("delivers WeChat independently and preserves desktop delivery on push failure", async () => {
  const { tickReminders } = await import("@/actions/reminder.actions");
  const service = await import("@/lib/reminders/reminderService");
  const channel = await import("@/lib/reminders/serverChan");
  const read = vi.spyOn(channel, "readChannel").mockResolvedValue({
    enabled: true, details: false, encryptedKey: "test", iv: "test",
  });
  const send = vi.spyOn(channel, "sendPush").mockResolvedValue(true);
  try {
    const prefs = { enabled: false, leadMinutes: 30, locale: "zh-CN" as const };
    vi.mocked(service.reconcileReminders).mockResolvedValue(prefs);
    expect((await tickReminders())?.data).toEqual({ deliveries: [], wechatFailed: false });
    expect(send).toHaveBeenCalledTimes(1);
    vi.mocked(service.reconcileReminders).mockResolvedValue({ ...prefs, enabled: true });
    send.mockRejectedValueOnce(new Error("offline"));
    expect((await tickReminders())?.data).toMatchObject({ deliveries: [{ id: "1" }], wechatFailed: true });
    read.mockResolvedValue(null);
    vi.mocked(service.reconcileReminders).mockResolvedValue(prefs);
    await tickReminders();
    expect(service.expireStaleReminders).toHaveBeenCalledOnce();
    expect(service.claimDueReminders).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledTimes(2);
  } finally {
    vi.restoreAllMocks();
  }
});
