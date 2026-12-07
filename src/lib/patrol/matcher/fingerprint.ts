import { createHash } from "node:crypto";
import type { PatrolPostingCandidate } from "../fetcher/types";
import { compactPatrolText } from "./text";

const TRACKING_PARAMS = new Set([
  "spm",
  "from",
  "ref",
  "source",
  "fbclid",
  "gclid",
  "msclkid",
  "tk",
  "vjk",
  "gh_src",
]);

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/** URL form used only for stable patrol fingerprints — never for navigation. */
export function normalizePatrolPostingUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";
  try {
    const url = new URL(trimmed);
    url.hash = "";
    for (const key of Array.from(url.searchParams.keys())) {
      const lower = key.toLowerCase();
      if (lower.startsWith("utm_") || TRACKING_PARAMS.has(lower)) {
        url.searchParams.delete(key);
      }
    }
    url.searchParams.sort();
    if (url.pathname.length > 1) {
      url.pathname = url.pathname.replace(/\/+$/, "");
    }
    if ((url.protocol === "http:" && url.port === "80") || (url.protocol === "https:" && url.port === "443")) {
      url.port = "";
    }
    return url.toString();
  } catch {
    return trimmed;
  }
}

/**
 * Stable posting identity: ATS id first, normalized detail URL second,
 * normalized title/location last. The hash keeps the persisted key compact
 * while preserving the documented priority order.
 */
export function computePatrolFingerprint(candidate: PatrolPostingCandidate): string {
  const externalId = candidate.externalId?.trim();
  if (externalId) return `id:${sha256(externalId)}`;

  const normalizedUrl = normalizePatrolPostingUrl(candidate.url ?? "");
  if (normalizedUrl) return `url:${sha256(normalizedUrl)}`;

  const meta = `${compactPatrolText(candidate.title)}|${compactPatrolText(candidate.locationText)}`;
  return `meta:${sha256(meta)}`;
}
