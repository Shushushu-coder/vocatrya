// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import {
  closeGmailCallbackListener,
  ensureGmailCallbackListener,
  gmailCallbackListenerPort,
} from "@/lib/extensions/email/gmailCallbackServer";
import {
  GMAIL_CALLBACK_PATH,
  GMAIL_OAUTH_PENDING_TTL_MS,
} from "@/lib/extensions/email/gmailOAuth";

afterEach(() => closeGmailCallbackListener());

it.each([true, false])(
  "finishes on the loopback listener without echoing OAuth parameters (connected=%s)",
  async (connected) => {
    const port = await ensureGmailCallbackListener([0], async () => ({ connected }));
    const response = await fetch(
      `http://127.0.0.1:${port}${GMAIL_CALLBACK_PATH}?code=synthetic-code&state=synthetic-state`,
      { redirect: "manual" },
    );
    expect(response.status).toBe(connected ? 200 : 400);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    const csp = response.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).not.toContain("script-src 'unsafe-inline'");
    const html = await response.text();
    expect(html).toContain(connected ? "Gmail 授权已完成" : "Gmail 授权未完成");
    expect(html).toContain("/extensions/email/gmail/oauth/close.js");
    expect(html).not.toContain("synthetic-code");
    expect(html).not.toContain("synthetic-state");

    const script = await fetch(
      `http://127.0.0.1:${port}/extensions/email/gmail/oauth/close.js`,
    );
    expect(script.status).toBe(200);
    const scriptBody = await script.text();
    expect(scriptBody).toContain("window.close");
    expect(scriptBody).not.toContain("synthetic-code");
    expect(scriptBody).not.toContain("synthetic-state");
  },
);

it("returns 404 for foreign paths and never serves them with callback semantics", async () => {
  const port = await ensureGmailCallbackListener([0], async () => ({ connected: true }));
  const response = await fetch(`http://127.0.0.1:${port}/extensions/email/outlook/oauth/callback`);
  expect(response.status).toBe(404);
  const method = await fetch(`http://127.0.0.1:${port}${GMAIL_CALLBACK_PATH}`, { method: "POST" });
  expect(method.status).toBe(404);
});

it("re-arms listener expiry when a restarted flow reuses it", async () => {
  vi.useFakeTimers();
  try {
    const handler = async () => ({ connected: true });
    const port = await ensureGmailCallbackListener([0], handler);
    const ttl = GMAIL_OAUTH_PENDING_TTL_MS + 30_000;
    await vi.advanceTimersByTimeAsync(ttl - 1_000);
    expect(await ensureGmailCallbackListener([0], handler)).toBe(port);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(gmailCallbackListenerPort()).toBe(port);
    await vi.advanceTimersByTimeAsync(ttl);
    expect(gmailCallbackListenerPort()).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});
