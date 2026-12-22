"use client";

import { useEffect, useState } from "react";
import { useI18n } from "@/i18n";
import { validSendKey } from "@/lib/reminders/shared";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import {
  exportCalendar, getWechatSettings, testWechatNotification, updateWechatSettings,
} from "@/actions/notificationChannels.actions";

const empty = { configured: false, enabled: false, details: false };

export function NotificationChannels() {
  const { locale } = useI18n();
  const zh = locale === "zh-CN";
  const [saved, setSaved] = useState(empty);
  const [draft, setDraft] = useState(empty);
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState(false);
  const [message, setMessage] = useState("");
  const [exporting, setExporting] = useState(false);
  const [result, setResult] = useState("");
  const dirty = !!key || saved.enabled !== draft.enabled || saved.details !== draft.details;
  const invalid = key ? !validSendKey(key) : !saved.configured;

  useEffect(() => {
    let active = true;
    getWechatSettings().then(value => {
      if (active) { setSaved(value); setDraft(value); }
    }).catch(() => { if (active) setError(true); })
      .finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, []);

  async function change(action: "save" | "remove" | "test") {
    setBusy(true);
    setMessage("");
    try {
      if (action === "test") {
        const accepted = await testWechatNotification();
        setMessage(accepted
          ? (zh ? "Server酱已受理，请在微信服务号中确认。" : "Accepted by ServerChan. Check WeChat for delivery.")
          : (zh ? "测试失败，请检查 SendKey、网络和额度。" : "Test failed. Check your SendKey, network and quota."));
        return;
      }
      await updateWechatSettings(action === "remove" ? null : { enabled: draft.enabled, details: draft.details, key });
      const next = action === "remove" ? empty : { ...draft, configured: true };
      setSaved(next);
      setDraft(next);
      setKey("");
      setError(false);
      setMessage(zh ? "微信设置已更新。" : "WeChat settings updated.");
    } catch {
      setMessage(zh ? "操作失败，请检查本机加密存储和网络。" : "Failed. Check local credential storage and network.");
    } finally { setBusy(false); }
  }

  async function download() {
    setExporting(true);
    setResult("");
    try {
      const { count, content } = await exportCalendar();
      if (!count) {
        setResult(zh ? "没有可导出的近期日程。" : "No upcoming events to export.");
        return;
      }
      const a = document.createElement("a");
      a.href = URL.createObjectURL(new Blob([content], { type: "text/calendar;charset=utf-8" }));
      a.download = "Vocatrya.ics";
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 30000);
      setResult(zh ? "已生成 " + count + " 项日程。" : count + " events prepared.");
    } catch {
      setResult(zh ? "日历导出失败，请重试。" : "Calendar export failed. Try again.");
    } finally { setExporting(false); }
  }

  return (
    <>
      <section className="space-y-3 border-t py-4" onChange={() => setMessage("")}>
        <div className="flex items-center justify-between gap-4">
          <h4 className="font-medium">{zh ? "微信提醒 · Server酱" : "WeChat reminders · ServerChan"}</h4>
          <Switch disabled={busy} checked={draft.enabled} aria-label={zh ? "微信提醒" : "WeChat reminders"}
            onCheckedChange={enabled => { setMessage(""); setDraft({ ...draft, enabled }); }} />
        </div>
        <p className="text-sm text-muted-foreground">
          {zh ? "在 sct.ftqq.com 绑定微信，填写 Turbo SendKey 并保存。启用后，应用运行时会通过 Server酱发送到期提醒的时间和时区，与 Windows 通知独立。推送失败不会自动重发。"
            : "Bind WeChat at sct.ftqq.com and save your Turbo SendKey. While running, the app sends reminder times and time zone via ServerChan independently of Windows notifications. Failed pushes are not retried."}
        </p>
        {error && <p role="alert">{zh ? "无法读取配置，请重新配置或移除。" : "Cannot read settings. Replace or remove the key."}</p>}
        <Input type="password" aria-label="ServerChan SendKey" autoComplete="new-password" disabled={busy}
          placeholder={saved.configured ? (zh ? "已加密保存，留空保留原密钥" : "Encrypted key saved. Leave blank to keep.") : "SendKey (SCT…)"}
          value={key} onChange={e => setKey(e.target.value.trim())} />
        {key && invalid && <p role="alert">{zh ? "请输入 SCT 开头的 Turbo SendKey。" : "Enter a Turbo SendKey starting with SCT."}</p>}
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={draft.details} disabled={busy}
            onChange={e => setDraft({ ...draft, details: e.target.checked })} />
          {zh ? "同时发送提醒标题和正文（可能包含公司、岗位和个人备注）" : "Include titles and text, which may contain employers, roles and personal notes"}
        </label>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" type="button" disabled={busy || invalid || !dirty} onClick={() => change("save")}>
            {zh ? "保存微信设置" : "Save WeChat settings"}
          </Button>
          <Button size="sm" type="button" variant="outline" disabled={busy || dirty || !saved.configured} onClick={() => change("test")}>
            {zh ? "发送微信测试" : "Test WeChat"}
          </Button>
          {(saved.configured || error) && <Button size="sm" type="button" variant="ghost" disabled={busy} onClick={() => change("remove")}>
            {zh ? "移除密钥并关闭" : "Remove key and disable"}
          </Button>}
        </div>
        <p className="text-sm" role="status">{dirty && !message ? (zh ? "有未保存的更改" : "Unsaved changes") : message}</p>
      </section>
      <section className="space-y-3 border-t py-4">
        <h4 className="font-medium">{zh ? "手机日历" : "Mobile calendar"}</h4>
        <p className="text-sm text-muted-foreground">
          {zh ? "将未完成的今后日程和待办导入手机日历。文件含日程详情，请私下传输。定时日程使用上方提前量，全天事项设为当天 9 点提醒。请在手机上核对提醒，改期后需手动更新。"
            : "Import upcoming open events and tasks into your phone calendar. Transfer the file privately as it contains details. Timed events use the lead time above and all-day items request a 9 AM alert. Verify alerts and update changes manually."}
        </p>
        <Button type="button" variant="outline" size="sm" disabled={exporting} onClick={download}>
          {zh ? "导出日历 (.ics)" : "Export calendar (.ics)"}
        </Button>
        <p role="status" className="text-sm">{result}</p>
      </section>
    </>
  );
}
