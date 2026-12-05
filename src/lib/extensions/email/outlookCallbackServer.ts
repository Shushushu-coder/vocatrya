import "server-only";

/**
 * Loopback receiver for the Microsoft system-browser OAuth flow. The public
 * redirect URI is http://localhost (Microsoft allows the ephemeral port for
 * native clients); the listener itself is bound only to the IPv4 loopback
 * interface and self-expires with the pending-flow TTL.
 */
import { createServer, type Server } from "node:http";
import {
  OUTLOOK_CALLBACK_PATH,
  OUTLOOK_OAUTH_PENDING_TTL_MS,
} from "./outlookOAuth";

type CallbackHandler = (input: {
  code?: string;
  state?: string;
  error?: string;
  errorDescription?: string;
  errorSubcode?: string;
}) => Promise<{ connected: boolean }>;

const CLOSE_SCRIPT_PATH = "/extensions/email/outlook/oauth/close.js";
const CLOSE_SCRIPT = "setTimeout(()=>window.close(),250);\n";

let activeServer: { server: Server; port: number } | null = null;
let expiryTimer: ReturnType<typeof setTimeout> | null = null;
let handlerRef: CallbackHandler | null = null;

const RESPONSE_HEADERS = {
  "content-type": "text/plain; charset=utf-8",
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};

function onRequest(
  req: import("node:http").IncomingMessage,
  res: import("node:http").ServerResponse,
) {
  void (async () => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (req.method === "GET" && url.pathname === CLOSE_SCRIPT_PATH) {
        res.writeHead(200, {
          ...RESPONSE_HEADERS,
          "content-type": "text/javascript; charset=utf-8",
          "content-security-policy": "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
        }).end(CLOSE_SCRIPT);
        return;
      }
      if (req.method !== "GET" || url.pathname !== OUTLOOK_CALLBACK_PATH) {
        res.writeHead(404, RESPONSE_HEADERS).end("Not found");
        return;
      }
      const handler = handlerRef;
      if (!handler) {
        res.writeHead(409, RESPONSE_HEADERS).end("No pending connection");
        return;
      }
      const outcome = await handler({
        code: url.searchParams.get("code") ?? undefined,
        state: url.searchParams.get("state") ?? undefined,
        error: url.searchParams.get("error") ?? undefined,
        errorDescription:
          url.searchParams.get("error_description") ?? undefined,
        errorSubcode: url.searchParams.get("error_subcode") ?? undefined,
      });
      const connected = outcome.connected;
      res.writeHead(connected ? 200 : 400, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        "content-security-policy": "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
        "x-content-type-options": "nosniff",
      }).end(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Vocatrya · Outlook</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f8fafc;color:#172033;font:16px/1.7 system-ui,sans-serif}main{margin:24px;max-width:480px;padding:32px;border:1px solid #e2e8f0;border-radius:20px;background:white}small,p{color:#64748b}h1{font-size:24px}small{letter-spacing:.06em}</style>
<main><small>VOCATRYA / OUTLOOK</small><h1>${connected ? "Outlook 授权已完成" : "Outlook 授权未完成"}</h1>
<p>${connected ? "请返回 Vocatrya 桌面应用查看连接状态。你可以关闭此页面。" : "请返回 Vocatrya 桌面应用检查连接状态并重试。"}</p>
<p lang="en">${connected ? "Authorization completed. Return to Vocatrya to check your connection. You can close this page." : "Authorization was not completed. Return to Vocatrya to check the connection and try again."}</p></main><script src="${CLOSE_SCRIPT_PATH}"></script></html>`);
    } catch {
      res.writeHead(500, RESPONSE_HEADERS).end("Connection failed");
    }
  })();
}

function armExpiryTimer() {
  if (expiryTimer) clearTimeout(expiryTimer);
  expiryTimer = setTimeout(() => {
    closeOutlookCallbackListener();
  }, OUTLOOK_OAUTH_PENDING_TTL_MS + 30_000);
  expiryTimer.unref?.();
}

/**
 * Bind the loopback listener. Port 0 means the OS assigns an ephemeral port;
 * Microsoft Entra accepts any localhost port for a native-client redirect
 * registered as http://localhost. An abandoned flow never leaves the port
 * open because the listener closes itself shortly after the flow TTL.
 */
export async function ensureOutlookCallbackListener(
  ports: readonly number[],
  handler: CallbackHandler,
): Promise<number> {
  if (activeServer) {
    handlerRef = handler;
    // A restarted flow reuses the listener: re-arm the expiry so the previous
    // flow's older timer cannot close it while the new flow is still pending.
    armExpiryTimer();
    return activeServer.port;
  }
  handlerRef = handler;
  for (const port of ports) {
    const server = createServer(onRequest);
    const bound = await new Promise<boolean>((resolve) => {
      server.once("error", () => resolve(false));
      server.listen(port, "127.0.0.1", () => resolve(true));
    });
    if (!bound) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      continue;
    }
    const address = server.address();
    const boundPort = address && typeof address !== "string" ? address.port : port;
    activeServer = { server, port: boundPort };
    armExpiryTimer();
    return boundPort;
  }
  throw new Error("OUTLOOK_CALLBACK_UNAVAILABLE");
}

export function closeOutlookCallbackListener() {
  if (expiryTimer) {
    clearTimeout(expiryTimer);
    expiryTimer = null;
  }
  const active = activeServer;
  activeServer = null;
  handlerRef = null;
  if (active) {
    try {
      active.server.close();
    } catch {
      // Already closed.
    }
  }
}

export function outlookCallbackListenerPort(): number | null {
  return activeServer?.port ?? null;
}
