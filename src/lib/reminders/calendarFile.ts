import { createHash } from "node:crypto";
import type { OverviewReminder } from "@/actions/dashboard/overview";
import { todayDateOnly } from "@/lib/datetime";

const utc = (date: Date) => date.toISOString().replace(/[-:]|\.\d{3}/g, "");
const escapeText = (text: string) => text.replace(/[\\,;]/g, "\\$&").replace(/\r\n?|\n/g, "\\n");

// RFC 5545 counts octets, including the continuation space.
function fold(line: string) {
  let size = 0;
  let result = "";
  for (const ch of line) {
    const bytes = Buffer.byteLength(ch);
    if (size + bytes > 75) {
      result += "\r\n ";
      size = 1;
    }
    result += ch;
    size += bytes;
  }
  return result;
}

export function calendarFile(events: OverviewReminder[], zone: string, lead: number, now = new Date(), locale = "zh-CN") {
  const today = todayDateOnly(zone, now);
  const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Vocatrya//Calendar//EN"];
  let count = 0;
  for (const event of events) {
    const start = new Date(event.at);
    if (event.completed || (event.dateOn ? event.dateOn < today : !(start >= now))) continue;
    const uid = createHash("sha256").update(event.id).digest("hex");
    const label = event.kind === "deadline" ? (locale === "en" ? "Application deadline" : "申请截止") : "";
    const title = escapeText([label, event.title, event.detail].filter(Boolean).join(" · ") || "Vocatrya");
    const alarm = event.dateOn ? "PT9H" : lead ? "-PT" + lead + "M" : "PT0M";
    lines.push("BEGIN:VEVENT", "UID:" + uid + "@vocatrya", "DTSTAMP:" + utc(now),
      event.dateOn ? "DTSTART;VALUE=DATE:" + event.dateOn.replaceAll("-", "") : "DTSTART:" + utc(start),
      "SUMMARY:" + title, "TRANSP:TRANSPARENT", "BEGIN:VALARM", "ACTION:DISPLAY",
      "DESCRIPTION:" + title, "TRIGGER:" + alarm, "END:VALARM", "END:VEVENT");
    count++;
  }
  lines.push("END:VCALENDAR", "");
  return { count, content: lines.map(fold).join("\r\n") };
}
