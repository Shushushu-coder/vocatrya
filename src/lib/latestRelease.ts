import "server-only";

import { APP_CONSTANTS } from "@/lib/constants";
import { isNewerVersion } from "@/lib/version";

const STABLE_RELEASE_URL = `https://api.github.com/repos/${APP_CONSTANTS.GITHUB_REPO}/releases/latest`;
// RC channel: GitHub has no "latest prerelease" endpoint, so we page the
// recent releases and pick the highest semver ourselves. 20 entries cover
// this project's release cadence comfortably.
const RECENT_RELEASES_URL = `https://api.github.com/repos/${APP_CONSTANTS.GITHUB_REPO}/releases?per_page=20`;

export type UpdateChannel = "stable" | "rc";

export interface LatestRelease {
  tag: string;
  url: string | null;
  body: string | null;
}

export function normalizeUpdateChannel(raw: unknown): UpdateChannel {
  return raw === "rc" ? "rc" : "stable";
}

interface GitHubReleasePayload {
  tag_name?: unknown;
  html_url?: unknown;
  body?: unknown;
  draft?: unknown;
}

function toLatestRelease(data: GitHubReleasePayload | null | undefined): LatestRelease | null {
  return typeof data?.tag_name === "string"
    ? {
        tag: data.tag_name,
        url: typeof data?.html_url === "string" ? data.html_url : null,
        body: typeof data?.body === "string" ? data.body : null,
      }
    : null;
}

// The RC channel considers every non-draft release (prereleases AND newer
// stables) and returns the highest semver — opting into RC must never hide
// a stable that outranks the latest RC.
function pickLatestAcrossChannels(payload: unknown): GitHubReleasePayload | null {
  if (!Array.isArray(payload)) return null;
  let best: GitHubReleasePayload | null = null;
  for (const candidate of payload as GitHubReleasePayload[]) {
    if (!candidate || candidate.draft === true || typeof candidate.tag_name !== "string") continue;
    if (!best || isNewerVersion(candidate.tag_name, best.tag_name as string)) {
      best = candidate;
    }
  }
  return best;
}

// A self-hosted instance can be offline or rate-limited; that is not an error
// worth surfacing, so every failure degrades to "no update available". Shared
// by /api/version and /api/release-notes — both calls hit the same Next fetch
// cache entry.
export async function fetchLatestRelease(
  options: { channel?: UpdateChannel } = {},
): Promise<LatestRelease | null> {
  const channel = normalizeUpdateChannel(options.channel);
  const res = await fetch(channel === "rc" ? RECENT_RELEASES_URL : STABLE_RELEASE_URL, {
    headers: { Accept: "application/vnd.github+json" },
    next: { revalidate: APP_CONSTANTS.UPDATE_CHECK_REVALIDATE_SECONDS },
  });
  if (!res.ok) return null;

  const data = await res.json();
  return toLatestRelease(channel === "rc" ? pickLatestAcrossChannels(data) : data);
}
