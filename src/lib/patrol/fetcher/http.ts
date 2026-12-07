import http from "node:http";
import https from "node:https";
import net from "node:net";
import { isBlockedAddress, isBlockedHostname, defaultResolver, type HostResolver } from "@/lib/agent/webpage/netGuard";
import { PATROL_FETCHER, type PatrolFetchFailureCode } from "./types";

export interface PatrolHttpSuccess {
  ok: true;
  status: number;
  finalUrl: string;
  headers: Record<string, string>;
  bodyText: string;
  bodyBytes: number;
  redirectUrls: string[];
}

export interface PatrolHttpFailure {
  ok: false;
  code: Exclude<PatrolFetchFailureCode, "MANUAL_CHECK_REQUIRED" | "EMPTY_LIST" | "PARSE_ERROR" | "DESKTOP_RENDER_UNAVAILABLE" | "RENDER_UNAVAILABLE" | "RENDER_FAILED">;
  finalUrl?: string;
  status?: number;
  message?: string;
}

export type PatrolHttpResult = PatrolHttpSuccess | PatrolHttpFailure;

interface ResolvedAddress { address: string; family: number }

type Transport = (
  url: URL,
  init: { method: string; headers: Record<string, string>; body?: string; signal: AbortSignal },
  address: ResolvedAddress,
) => Promise<http.IncomingMessage>;

export class HostPacer {
  private readonly lastStart = new Map<string, number>();
  constructor(
    private readonly intervalMs: number = PATROL_FETCHER.HOST_INTERVAL_MS,
    private readonly sleep: (ms: number) => Promise<void> = defaultSleep,
  ) {}
  async wait(hostname: string): Promise<void> {
    const key = hostname.toLowerCase();
    const now = Date.now();
    const waitMs = this.intervalMs - (now - (this.lastStart.get(key) ?? -Infinity));
    if (waitMs > 0) await this.sleep(waitMs);
    this.lastStart.set(key, Date.now());
  }
}
const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function normalizeIp(host: string): string {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

export async function validatePublicAddress(
  hostname: string,
  resolver: HostResolver = defaultResolver,
): Promise<ResolvedAddress[] | PatrolHttpFailure> {
  if (isBlockedHostname(hostname)) return { ok: false, code: "BLOCKED_ADDRESS" };
  const literal = normalizeIp(hostname);
  if (net.isIP(literal)) {
    const family = net.isIP(literal);
    return isBlockedAddress(literal)
      ? { ok: false, code: "BLOCKED_ADDRESS" }
      : [{ address: literal, family }];
  }
  let records: ResolvedAddress[];
  try {
    records = (await resolver(hostname)).map((r) => ({ address: r.address, family: Number(r.family) }));
  } catch {
    return { ok: false, code: "RESOLUTION_FAILED" };
  }
  if (!records.length) return { ok: false, code: "RESOLUTION_FAILED" };
  if (records.some((r) => isBlockedAddress(r.address))) return { ok: false, code: "BLOCKED_ADDRESS" };
  return records;
}

export const nodePatrolTransport: Transport = (url, init, address) =>
  new Promise((resolve, reject) => {
    const family = address.family === 6 ? 6 : 4;
    const lookup = ((_host: string, _opts: unknown, callback: (err: NodeJS.ErrnoException | null, address: string, family: number) => void) => {
      callback(null, address.address, family);
    }) as typeof import("node:dns").lookup;
    const transport = url.protocol === "https:" ? https : http;
    const headers: Record<string, string> = { ...init.headers, host: url.host };
    const bodyLength = init.body ? Buffer.byteLength(init.body) : 0;
    if (bodyLength) headers["content-length"] = String(bodyLength);
    const request = transport.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || undefined,
        path: `${url.pathname}${url.search}`,
        method: init.method,
        headers,
        lookup,
        timeout: PATROL_FETCHER.TIMEOUT_MS,
      },
      resolve,
    );
    const onAbort = () => request.destroy(Object.assign(new Error("patrol fetch aborted"), { name: "AbortError" }));
    init.signal.addEventListener("abort", onAbort, { once: true });
    request.once("error", (error) => {
      init.signal.removeEventListener("abort", onAbort);
      reject(error);
    });
    request.once("response", () => init.signal.removeEventListener("abort", onAbort));
    if (init.body) request.write(init.body);
    request.end();
  });

function responseHeaders(response: http.IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(response.headers)) {
    if (typeof value === "string") out[key] = value;
    else if (Array.isArray(value)) out[key] = value.join(", ");
  }
  return out;
}

function decodeBody(buffer: Buffer, contentType: string | undefined): string {
  const charset = /charset=([\w-]+)/i.exec(contentType ?? "")?.[1]?.toLowerCase();
  if (charset === "utf-16" || charset === "utf-16le") return buffer.toString("utf16le");
  if (charset === "latin1" || charset === "iso-8859-1") return buffer.toString("latin1");
  return buffer.toString("utf8");
}

async function readBounded(response: http.IncomingMessage, maxBytes: number) {
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of response) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        response.destroy();
        return { ok: false as const, code: "TOO_LARGE" as const, bytes: total };
      }
      chunks.push(buf);
    }
  } catch (error) {
    if ((error as Error).name === "AbortError") return { ok: false as const, code: "TIMEOUT" as const, bytes: total };
    return { ok: false as const, code: "FETCH_FAILED" as const, bytes: total, message: (error as Error).message };
  }
  return { ok: true as const, buffer: Buffer.concat(chunks), bytes: total };
}

export interface SafePatrolFetchOptions {
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  body?: string;
  maxBytes?: number;
  maxRedirects?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  resolver?: HostResolver;
  transport?: Transport;
  pacer?: HostPacer;
}

export async function safeFetchPatrolUrl(
  inputUrl: string,
  options: SafePatrolFetchOptions = {},
): Promise<PatrolHttpResult> {
  let url: URL;
  try {
    url = new URL(inputUrl);
  } catch {
    return { ok: false, code: "INVALID_URL" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return { ok: false, code: "INVALID_URL" };

  const maxBytes = options.maxBytes ?? PATROL_FETCHER.MAX_BYTES;
  const maxRedirects = options.maxRedirects ?? PATROL_FETCHER.MAX_REDIRECTS;
  const ownsSignal = !options.signal;
  const controller = ownsSignal ? new AbortController() : null;
  const signal = options.signal ?? controller!.signal;
  const timeout = ownsSignal
    ? setTimeout(() => controller!.abort(), options.timeoutMs ?? PATROL_FETCHER.TIMEOUT_MS)
    : null;
  const resolver = options.resolver ?? defaultResolver;
  const transport = options.transport ?? nodePatrolTransport;
  const pacer = options.pacer ?? new HostPacer();
  const redirectUrls: string[] = [];
  const method = options.method ?? "GET";

  try {
    for (let hop = 0; hop <= maxRedirects; hop += 1) {
      const validated = await validatePublicAddress(url.hostname, resolver);
      if (!Array.isArray(validated)) return { ...validated, finalUrl: url.toString() };
      await pacer.wait(url.hostname);
      let response: http.IncomingMessage;
      try {
        response = await transport(
          url,
          {
            method,
            headers: {
              "user-agent": PATROL_FETCHER.USER_AGENT,
              accept: "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8",
              ...options.headers,
            },
            body: options.body,
            signal,
          },
          validated[0],
        );
      } catch (error) {
        return {
          ok: false,
          code: signal.aborted || (error as Error).name === "AbortError" ? "TIMEOUT" : "FETCH_FAILED",
          finalUrl: url.toString(),
          message: (error as Error).message,
        };
      }

      const status = response.statusCode ?? 0;
      const headers = responseHeaders(response);
      if ([301, 302, 303, 307, 308].includes(status)) {
        const location = headers.location;
        response.destroy();
        if (!location) return { ok: false, code: "FETCH_FAILED", finalUrl: url.toString(), status };
        if (hop === maxRedirects) return { ok: false, code: "TOO_MANY_REDIRECTS", finalUrl: url.toString(), status };
        let next: URL;
        try {
          next = new URL(location, url);
        } catch {
          return { ok: false, code: "INVALID_URL", finalUrl: url.toString(), status };
        }
        if (next.protocol !== "http:" && next.protocol !== "https:") {
          return { ok: false, code: "INVALID_URL", finalUrl: next.toString(), status };
        }
        redirectUrls.push(next.toString());
        url = next;
        continue;
      }

      const contentLength = Number.parseInt(headers["content-length"] ?? "", 10);
      if (Number.isFinite(contentLength) && contentLength > maxBytes) {
        response.destroy();
        return { ok: false, code: "TOO_LARGE", finalUrl: url.toString(), status };
      }
      const body = await readBounded(response, maxBytes);
      if (!body.ok) {
        return { ok: false, code: body.code, finalUrl: url.toString(), status, message: body.message };
      }
      return {
        ok: true,
        status,
        finalUrl: url.toString(),
        headers,
        bodyText: decodeBody(body.buffer, headers["content-type"]),
        bodyBytes: body.bytes,
        redirectUrls,
      };
    }
    return { ok: false, code: "TOO_MANY_REDIRECTS", finalUrl: url.toString() };
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}
