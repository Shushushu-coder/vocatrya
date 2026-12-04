import "server-only";

/**
 * Sanitization for untrusted email content. The output of this module is the
 * only text ever allowed into prompts, storage or UI:
 * - HTML is reduced to text;
 * - control/zero-width/bidi-override characters are stripped (anti-injection
 *   hygiene — they can reorder or hide displayed text);
 * - length is hard-capped.
 */
import { createHash } from "node:crypto";
import { EMAIL_SYNC_POLICY } from "./types";

// The strip set is built from numeric char codes on purpose: writing these
// ranges as literal escape sequences would embed invisible control bytes in
// this very source file. Covers C0 controls (except tab/newline/CR), C1
// controls, zero-width chars, bidi embeddings/overrides/isolates, BOM.
const STRIP_RANGES: Array<[number, number]> = [
  [0x00, 0x08],
  [0x0b, 0x0c],
  [0x0e, 0x1f],
  [0x7f, 0x9f],
  [0x200b, 0x200f],
  [0x202a, 0x202e],
  [0x2066, 0x2069],
  [0xfeff, 0xfeff],
];

const UNTRUSTED_CHARS = new RegExp(
  `[${STRIP_RANGES.map(([a, b]) =>
    a === b
      ? String.fromCharCode(a)
      : `${String.fromCharCode(a)}-${String.fromCharCode(b)}`,
  ).join("")}]`,
  "g",
);

/** Strip HTML to rough plain text: drop scripts/styles/tags, decode common entities. */
export function htmlToText(html: string): string {
  let out = html;
  out = out.replace(/<script[\s\S]*?<\/script>/gi, " ");
  out = out.replace(/<style[\s\S]*?<\/style>/gi, " ");
  out = out.replace(/<br\s*\/?>/gi, "\n");
  out = out.replace(/<\/(p|div|li|tr|h[1-6]|blockquote)>/gi, "\n");
  out = out.replace(/<[^>]+>/g, " ");
  out = out
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'");
  return out;
}

/** Normalize untrusted text: strip dangerous chars, collapse whitespace, cap length. */
export function sanitizeUntrustedText(input: string, maxChars: number): string {
  let out = input.replace(UNTRUSTED_CHARS, "");
  out = out.replace(/\r\n?/g, "\n");
  out = out.replace(/[ \t]+/g, " ");
  out = out.replace(/\n{3,}/g, "\n\n");
  out = out.trim();
  if (out.length > maxChars) {
    out = `${out.slice(0, maxChars)}\n[...truncated]`;
  }
  return out;
}

/** Subject lines get the same hygiene treatment with a shorter cap. */
export function sanitizeSubject(
  input: string | null | undefined,
): string | null {
  if (!input) return null;
  const out = sanitizeUntrustedText(input, 300).replace(/\s+/g, " ").trim();
  return out === "" ? null : out;
}

/** Body text for the model — hard-capped at the frozen 8,000 chars. */
export function bodyTextForModel(text: string): string {
  return sanitizeUntrustedText(
    text,
    EMAIL_SYNC_POLICY.MAX_BODY_CHARS_FOR_MODEL,
  );
}

/** Deterministic content hash feeding the rescan-skip logic. */
export function hashContent(parts: {
  subject: string | null;
  fromAddress: string | null;
  receivedAt: Date;
  text: string;
}): string {
  const h = createHash("sha256");
  h.update(parts.subject ?? "");
  h.update(" ");
  h.update(parts.fromAddress ?? "");
  h.update(" ");
  h.update(parts.receivedAt.toISOString());
  h.update(" ");
  h.update(parts.text);
  return h.digest("hex").slice(0, 32);
}
