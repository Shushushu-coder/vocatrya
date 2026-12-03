import { auth } from "@/auth";
import { NextRequest, NextResponse } from "next/server";
import { resolveApiKey } from "@/lib/api-key-resolver";
import { openRouterModelSupportsTools } from "@/lib/ai/provider-registry";
import { APP_CONSTANTS } from "@/lib/constants";
import { log } from "@/lib/telemetry";

export async function GET(req?: NextRequest) {
  try {
    const session = await auth();
    const userId = session?.user?.id;

    const apiKey = await resolveApiKey(userId, "openrouter");

    if (!apiKey) {
      return NextResponse.json(
        { error: "OpenRouter API key not configured. Add your key in API Keys settings." },
        { status: 401 }
      );
    }

    const response = await fetch("https://openrouter.ai/api/v1/models", {
      headers: {
        Authorization: `Bearer ${apiKey}`,
      },
      signal: AbortSignal.timeout(APP_CONSTANTS.AI_PROVIDER_FETCH_TIMEOUT_MS),
    });

    if (!response.ok) {
      return NextResponse.json(
        { error: "Failed to fetch OpenRouter models" },
        { status: response.status }
      );
    }

    const data = (await response.json()) as { data?: unknown[] };
    const includeUnsupported =
      req?.nextUrl?.searchParams?.get("includeUnsupported") === "1";
    if (!includeUnsupported && Array.isArray(data?.data)) {
      return NextResponse.json({
        ...data,
        data: data.data.filter(openRouterModelSupportsTools),
      });
    }
    return NextResponse.json(data);
  } catch (error) {
    log.error("Error fetching models", {
      provider: "openrouter",
      error: String(error),
    });
    return NextResponse.json(
      { error: "Failed to fetch OpenRouter models" },
      { status: 500 }
    );
  }
}
