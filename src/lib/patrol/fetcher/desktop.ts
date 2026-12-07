import type { PatrolPostingCandidate } from "./types";

export interface DesktopRenderSuccess {
  ok: true;
  host: "electron";
  code: "OK";
  finalUrl: string;
  title?: string;
  visibleTextExcerpt?: string;
  visibleTextLength?: number;
  truncatedText?: boolean;
  candidates: Array<PatrolPostingCandidate & { contextText?: string }>;
  candidateCount: number;
  meta?: { durationMs?: number; stable?: boolean };
}

export interface DesktopRenderFailure {
  ok: false;
  host: "electron" | "web";
  code: string;
  reason?: string;
  finalUrl?: string;
  candidateCount?: number;
}

export type DesktopRenderResult = DesktopRenderSuccess | DesktopRenderFailure;

export const WEB_HOST_DESKTOP_RENDER_UNAVAILABLE: DesktopRenderFailure = {
  ok: false,
  host: "web",
  code: "DESKTOP_RENDER_UNAVAILABLE",
  reason: "DESKTOP_HOST_REQUIRED",
};

export interface DesktopRenderOptions {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
}

function loopbackBase(env: NodeJS.ProcessEnv): string | null {
  const raw = env.VOCATRYA_CREDENTIAL_URL;
  const token = env.VOCATRYA_DESKTOP_INTERNAL_TOKEN;
  if (!raw || !token) return null;
  try {
    const base = new URL(raw);
    if (base.protocol !== "http:" || base.hostname !== "127.0.0.1" || base.username || base.password
      || base.search || base.hash || base.pathname !== "/") return null;
    return base.origin;
  } catch {
    return null;
  }
}

export async function renderExtractWithDesktop(
  url: string,
  options: DesktopRenderOptions = {},
): Promise<DesktopRenderResult> {
  const env = options.env ?? process.env;
  const token = env.VOCATRYA_DESKTOP_INTERNAL_TOKEN;
  const origin = loopbackBase(env);
  if (!origin || !token) return { ...WEB_HOST_DESKTOP_RENDER_UNAVAILABLE };
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? 17_000);
  if (options.signal) {
    if (options.signal.aborted) controller.abort();
    else options.signal.addEventListener("abort", () => controller.abort(), { once: true });
  }
  try {
    const response = await (options.fetchImpl ?? fetch)(`${origin}/patrol/render-extract`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({ url }),
      cache: "no-store",
      redirect: "error",
      signal: controller.signal,
    });
    if (!response.ok) {
      return {
        ok: false,
        host: "electron",
        code: response.status === 401 || response.status === 403 ? "RENDER_UNAVAILABLE" : "RENDER_FAILED",
        reason: `HTTP_${response.status}`,
      };
    }
    const payload = await response.json() as DesktopRenderResult;
    if (!payload || typeof payload !== "object" || typeof payload.ok !== "boolean" || typeof payload.code !== "string") {
      return { ok: false, host: "electron", code: "RENDER_FAILED", reason: "INVALID_RESPONSE" };
    }
    return payload;
  } catch (error) {
    return {
      ok: false,
      host: "electron",
      code: controller.signal.aborted ? "TIMEOUT" : "RENDER_UNAVAILABLE",
      reason: (error as Error).name,
    };
  } finally {
    clearTimeout(timeout);
  }
}
