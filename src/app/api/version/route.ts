import { auth } from "@/auth";
import { NextRequest, NextResponse } from "next/server";
import { isNewerVersion } from "@/lib/version";
import { AppVersionInfo } from "@/models/version.model";
import { resolveAppVersion } from "@/lib/appVersion";
import { fetchLatestRelease, normalizeUpdateChannel } from "@/lib/latestRelease";
import { log } from "@/lib/telemetry";

const NO_STORE_HEADERS = { "Cache-Control": "no-store" };

export async function GET(req: NextRequest) {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json(
      { error: "Not authenticated" },
      { status: 401, headers: NO_STORE_HEADERS },
    );
  }

  // Release channel is a plain query flag (?channel=rc); anything unknown
  // resolves to the stable channel — RC is strictly opt-in.
  const channel = normalizeUpdateChannel(req?.nextUrl?.searchParams?.get("channel"));
  const forceRaw = req?.nextUrl?.searchParams?.get("force")?.toLowerCase();
  const force = forceRaw === "1" || forceRaw === "true";

  // resolveAppVersion lets the packaged desktop supply the installer's
  // Electron version so the reported version always matches the installer,
  // even when the bundled web build was produced from a stale .next output.
  const current = resolveAppVersion();
  let release: Awaited<ReturnType<typeof fetchLatestRelease>> = null;
  let checkFailed = false;

  try {
    release = await fetchLatestRelease({ channel, force, throwOnFailure: true });
  } catch (error) {
    checkFailed = true;
    log.error("[Version] Update check failed", { error: String(error) });
  }

  const updateAvailable = release
    ? isNewerVersion(release.tag, current)
    : false;

  const info: AppVersionInfo & { checkFailed: boolean } = {
    current,
    latest: release?.tag ?? null,
    updateAvailable,
    releaseUrl: updateAvailable ? (release?.url ?? null) : null,
    checkFailed,
  };

  return NextResponse.json(info, { status: 200, headers: NO_STORE_HEADERS });
}
