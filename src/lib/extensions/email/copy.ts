import { normalizeLocale, type Locale } from "@/i18n/config";
import en from "@/i18n/messages/en.json";
import zhCN from "@/i18n/messages/zh-CN.json";

const COPY = {
  en: en.extensions.email.detail,
  "zh-CN": zhCN.extensions.email.detail,
} as const;

export type EmailCopy = (typeof COPY)["en"];
export type EmailCopyKey = keyof EmailCopy & string;

export function emailCopy(locale: Locale): EmailCopy {
  return COPY[normalizeLocale(locale)] as EmailCopy;
}

export function emailT(locale: Locale, key: EmailCopyKey): string {
  const copy = emailCopy(locale) as Record<string, string>;
  return copy[key] ?? key;
}
