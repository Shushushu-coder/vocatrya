import "server-only";
import { createHash, randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { request } from "node:https";
import type { Reminder } from "@prisma/client";
import { resolveApiKeySecret, sealApiKeySecret } from "@/lib/ai/credential-store";
import { resolveLocalDbDisplayPath } from "@/lib/career/localDbPath";
import { validSendKey } from "./shared";

type Channel = { enabled: boolean; details: boolean; encryptedKey: string; iv: string };

// Device-local, outside portable profile settings and backup exports.
function channelPath(userId: string) {
  const db = resolveLocalDbDisplayPath();
  if (db.kind !== "local-file") throw new Error("Local storage unavailable");
  return db.path + ".serverchan-" + createHash("sha256").update(userId).digest("hex");
}

export async function readChannel(userId: string): Promise<Channel | null> {
  try {
    const row = JSON.parse(await readFile(channelPath(userId), "utf8"));
    if (!row.iv || !row.encryptedKey || typeof row.enabled !== "boolean" ||
        typeof row.details !== "boolean") throw new Error("Invalid notification settings");
    return row;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export async function saveChannel(userId: string, enabled: boolean, details: boolean, key: string) {
  const path = channelPath(userId);
  if (typeof enabled !== "boolean" || typeof details !== "boolean" ||
      typeof key !== "string" || (key && !validSendKey(key))) throw new Error("Invalid settings");
  const secret = key ? await sealApiKeySecret(JSON.stringify({ userId, key })) : await readChannel(userId);
  if (!secret) throw new Error("Missing SendKey");
  const { encryptedKey, iv } = secret;
  const tmp = path + "." + randomUUID();
  try {
    await writeFile(tmp, JSON.stringify({ enabled, details, encryptedKey, iv }), { mode: 0o600, flag: "wx" });
    await rename(tmp, path);
  } finally {
    await rm(tmp, { force: true });
  }
}

export async function removeChannel(userId: string) {
  await rm(channelPath(userId), { force: true });
}

export function formatPush(rows: Pick<Reminder, "title" | "body" | "anchorAt">[], details: boolean, zone: string) {
  const fmt = new Intl.DateTimeFormat("zh-CN", {
    timeZone: zone, month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  });
  const time = (date: Date) => fmt.format(date);
  const clean = (s: string) => s.replace(/[\r\n<>[\]()!*_`#\\]/g, " ").slice(0, 100);
  return {
    title: "Vocatrya " + time(rows[0].anchorAt) + (rows.length > 1 ? " 等" + rows.length + "项" : " 日程提醒"),
    desp: zone + "\n\n" + rows.map(row => time(row.anchorAt) +
      (details ? " " + clean(row.title) + " " + clean(row.body) : "")).join("\n\n"),
  };
}

// Avoid Next fetch instrumentation: the Turbo API embeds its secret in the URL.
export async function sendPush(userId: string, channel: Channel, message: { title: string; desp: string }) {
  const secret = JSON.parse(await resolveApiKeySecret(channel));
  if (secret.userId !== userId || !validSendKey(secret.key)) return false;
  return new Promise<boolean>((resolve) => {
    const req = request({
      hostname: "sctapi.ftqq.com", path: "/" + secret.key + ".send", method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      signal: AbortSignal.timeout(5000),
    }, res => {
      let response = "";
      res.setEncoding("utf8");
      res.on("data", chunk => {
        response += chunk;
        if (response.length > 65536) res.destroy();
      });
      res.on("error", () => resolve(false));
      res.on("end", () => {
        try { resolve(res.statusCode === 200 && JSON.parse(response).code === 0); }
        catch { resolve(false); }
      });
      res.on("close", () => resolve(false));
    });
    req.on("error", () => resolve(false));
    req.end(new URLSearchParams({ ...message, channel: "9" }).toString());
  });
}
