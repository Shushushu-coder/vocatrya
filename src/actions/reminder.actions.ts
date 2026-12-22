"use server";

import prisma from "@/lib/db";
import { handleError } from "@/lib/utils";
import {
  claimDueReminders,
  expireStaleReminders,
  reconcileReminders,
} from "@/lib/reminders/reminderService";
import type { ReminderDelivery } from "@/lib/reminders/shared";
import { requireUser } from "./shared";
import { formatPush, readChannel, sendPush } from "@/lib/reminders/serverChan";
import { getUserTimeZone } from "@/lib/userSettings/timeZone.server";

/**
 * REM-V1 renderer tick. Reconciles persisted reminder state first (covers
 * write paths with no direct hook), expires overdue anchors, then atomically
 * claims once for both channels. The Windows switch only gates renderer delivery.
 */
export async function tickReminders(): Promise<
  { success: boolean; data?: { deliveries: ReminderDelivery[]; wechatFailed?: boolean }; message?: string } | undefined
> {
  try {
    const user = await requireUser();
    const prefs = await reconcileReminders(prisma, user.id);
    const channel = await readChannel(user.id).catch(() => null);
    if (!prefs.enabled && !channel?.enabled) {
      // Delivery muted: keep tombstoning stale anchors so a later unmute is
      // not ambushed by a backlog of long-past events.
      await expireStaleReminders(prisma, user.id);
      return { success: true, data: { deliveries: [] } };
    }
    const claimed = await claimDueReminders(prisma, user.id);
    let wechatFailed = false;
    if (channel?.enabled && claimed.length) {
      try {
        const zone = await getUserTimeZone(user.id);
        wechatFailed = !(await sendPush(user.id, channel, formatPush(claimed, channel.details, zone)));
      } catch {
        wechatFailed = true;
      }
    }
    return {
      success: true,
      data: {
        wechatFailed,
        deliveries: !prefs.enabled ? [] : claimed.map(({ id, title, body, deepLink }) => ({
          id,
          title,
          body,
          deepLink,
        })),
      },
    };
  } catch (error) {
    return handleError(error, "Failed to process reminders.");
  }
}
