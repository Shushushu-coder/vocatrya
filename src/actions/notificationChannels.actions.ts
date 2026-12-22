"use server";

import prisma from "@/lib/db";
import { getCalendarEvents } from "./dashboard/overview";
import { requireUser } from "./shared";
import { calendarFile } from "@/lib/reminders/calendarFile";
import { loadNotificationPrefs } from "@/lib/reminders/reminderService";
import { readChannel, removeChannel, saveChannel, sendPush } from "@/lib/reminders/serverChan";

export async function getWechatSettings() {
  const { id } = await requireUser();
  const row = await readChannel(id);
  return { configured: !!row, enabled: row?.enabled ?? false, details: row?.details ?? false };
}

export async function updateWechatSettings(input: { enabled: boolean; details: boolean; key: string } | null) {
  const { id } = await requireUser();
  if (input === null) await removeChannel(id);
  else await saveChannel(id, input.enabled, input.details, input.key);
}

export async function testWechatNotification() {
  const { id } = await requireUser();
  const row = await readChannel(id);
  if (!row) return false;
  return sendPush(id, row, { title: "Vocatrya 测试通知", desp: "微信提醒已连接。" }).catch(() => false);
}

export async function exportCalendar() {
  const { id } = await requireUser();
  const [{ reminders, timeZone }, prefs, standalone] = await Promise.all([
    getCalendarEvents(),
    loadNotificationPrefs(prisma, id),
    prisma.reminder.findMany({
      where: { userId: id, sourceType: "USER_DEFINED", status: "PENDING", anchorAt: { gte: new Date() } },
      select: { id: true, title: true, anchorAt: true },
    }),
  ]);
  for (const row of standalone) {
    reminders.push({
      id: "custom:" + row.id, title: row.title, at: row.anchorAt.toISOString(),
      kind: "task", href: "", dateOn: null, overdue: false,
    });
  }
  return calendarFile(reminders, timeZone, prefs.leadMinutes, new Date(), prefs.locale);
}
