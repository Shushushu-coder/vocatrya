import { auth } from "@/auth";
import { NextRequest, NextResponse } from "next/server";
import { getServerLocale } from "@/i18n/server";
import { resolveAppVersion } from "@/lib/appVersion";
import { fetchLatestRelease, normalizeUpdateChannel } from "@/lib/latestRelease";
import {
  extractReleaseNotesSection,
  loadReleaseNotesSource,
} from "@/lib/releaseNotes";
import { isNewerVersion } from "@/lib/version";
import type { ReleaseNotesInfo } from "@/models/version.model";
import { log } from "@/lib/telemetry";

// Bounds the GitHub release body handed to the renderer — curated notes are a
// page or two, and a pathological body must not bloat this response.
const MAX_RELEASE_BODY_CHARS = 32_000;

const NO_STORE_HEADERS = { "Cache-Control": "no-store" };

export async function GET(req: NextRequest) {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json(
      { error: "Not authenticated" },
      { status: 401, headers: NO_STORE_HEADERS },
    );
  }

  const channel = normalizeUpdateChannel(req?.nextUrl?.searchParams?.get("channel"));
  const forceRaw = req?.nextUrl?.searchParams?.get("force")?.toLowerCase();
  const force = forceRaw === "1" || forceRaw === "true";
  const locale = await getServerLocale();
  const current = resolveAppVersion();
  const source = await loadReleaseNotesSource(current);

  let release: Awaited<ReturnType<typeof fetchLatestRelease>> = null;
  let checkFailed = false;
  try {
    release = await fetchLatestRelease({ channel, force, throwOnFailure: true });
  } catch (error) {
    // Current-version notes still render; checkFailed tells callers the
    // latest-release lookup itself failed.
    checkFailed = true;
    log.error("[ReleaseNotes] Update check failed", { error: String(error) });
  }

  const info: ReleaseNotesInfo & { checkFailed: boolean } = {
    current: {
      version: current,
      notes: source ? extractReleaseNotesSection(source, locale) : null,
    },
    latest:
      release && isNewerVersion(release.tag, current)
        ? {
            version: release.tag.replace(/^v/, ""),
            notes: release.body
              ? extractReleaseNotesSection(
                  release.body.slice(0, MAX_RELEASE_BODY_CHARS),
                  locale,
                )
              : null,
            url: release.url,
          }
        : null,
    checkFailed,
  };

  return NextResponse.json(info, { status: 200, headers: NO_STORE_HEADERS });
}
