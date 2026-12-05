// @vitest-environment node
/**
 * EXT-EMAIL S3 Gmail connector unit tests over a fully synthetic fetch.
 * No Google traffic, no database — these tests pin the read-only request
 * shape, the cursor machine, backoff and normalization contracts.
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  fetchGmailMessages,
  fetchGmailProfile,
  gmailBackoffMs,
  normalizeGmailMessage,
  parseGmailFromHeader,
  setGmailApiFetch,
  setGmailSleep,
} from "@/lib/extensions/email/gmail";
import { EMAIL_ERROR } from "@/lib/extensions/email/types";

const PROFILE_URL = "https://gmail.googleapis.com/gmail/v1/users/me/profile";
const LIST_URL = "https://gmail.googleapis.com/gmail/v1/users/me/messages";
const HISTORY_URL = "https://gmail.googleapis.com/gmail/v1/users/me/history";

function b64url(text: string): string {
  return Buffer.from(text, "utf8").toString("base64url");
}

function plainMessage(id: string, bodyText: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    threadId: `thread-${id}`,
    labelIds: ["INBOX"],
    historyId: "9000",
    internalDate: "1765000000000",
    payload: {
      mimeType: "text/plain",
      headers: [
        { name: "Subject", value: "【星澜智算】后端工程师一面邀请" },
        { name: "From", value: "星澜 HR <hr@xinglan.example.com>" },
        { name: "Message-ID", value: `<${id}@mail.example>` },
      ],
      body: { size: Buffer.byteLength(bodyText), data: b64url(bodyText) },
    },
    ...overrides,
  };
}

function multipartHtmlMessage(id: string, html: string) {
  return {
    id,
    threadId: `thread-${id}`,
    labelIds: ["INBOX"],
    historyId: "9000",
    internalDate: "1765000000000",
    payload: {
      mimeType: "multipart/alternative",
      headers: [
        { name: "Subject", value: "面试邀请" },
        { name: "From", value: "hr@xinglan.example.com" },
      ],
      body: { size: 0 },
      parts: [
        {
          mimeType: "text/html",
          body: { size: Buffer.byteLength(html), data: b64url(html) },
        },
        {
          mimeType: "application/pdf",
          filename: "offer.pdf",
          body: { size: 48_000, attachmentId: "attachment-never-fetched" },
        },
      ],
    },
  };
}

type ApiCall = { url: string; method: string; authorization: string | null };

function installApiFetch(
  handler: (url: string) => Response | Promise<Response>,
): ApiCall[] {
  const calls: ApiCall[] = [];
  setGmailApiFetch(async (input, init) => {
    const url = String(input);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({
      url,
      method: init?.method ?? "GET",
      authorization: headers.authorization ?? null,
    });
    return handler(url);
  });
  return calls;
}

function profileResponse(historyId = "8000") {
  return Response.json({
    emailAddress: "Seeker@Gmail.com",
    messagesTotal: 100,
    threadsTotal: 80,
    historyId,
  });
}

function messageRef(id: string) {
  return { id, threadId: `thread-${id}` };
}

afterEach(() => {
  // Restore an immediate sleep so stray retries never slow other suites.
  setGmailSleep(() => Promise.resolve());
});
setGmailSleep(() => Promise.resolve());

describe("Gmail read-only connector", () => {
  it("runs the initial 30-day INBOX listing and normalizes messages using only GET calls", async () => {
    const calls = installApiFetch((url) => {
      if (url.startsWith(PROFILE_URL)) return profileResponse("8000");
      if (url.startsWith(`${LIST_URL}?`)) {
        return Response.json({
          messages: [messageRef("gm-1")],
        });
      }
      if (url.includes("/messages/gm-1")) {
        return Response.json(plainMessage("gm-1", "您好，诚邀您参加后端工程师一面。"));
      }
      throw new Error(`unexpected url ${url}`);
    });

    const result = await fetchGmailMessages({
      accessToken: "synthetic-access",
      cursor: null,
    });

    expect(result.items).toHaveLength(1);
    expect(result.rebuiltCursor).toBe(false);
    expect(result.truncated).toBe(false);
    expect(result.cursor).toEqual({ kind: "history", startHistoryId: "8000" });
    expect(result.items[0]).toMatchObject({
      providerMessageId: "gm-1",
      folderKey: "INBOX",
      fromAddress: "hr@xinglan.example.com",
      fromDisplayName: "星澜 HR",
      internetMessageId: "<gm-1@mail.example>",
      threadKey: "thread-gm-1",
      subject: "【星澜智算】后端工程师一面邀请",
    });
    expect(result.items[0].textSnippet).toContain("诚邀您参加后端工程师一面");
    expect(result.items[0].contentHash).toMatch(/^[a-f0-9]{32}$/);

    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((call) => call.method === "GET")).toBe(true);
    expect(calls.every((call) => call.authorization === "Bearer synthetic-access")).toBe(true);

    // Profile anchors first; the listing is confined to INBOX + 30-day window.
    expect(calls[0].url).toBe(PROFILE_URL);
    const list = new URL(calls.find((c) => c.url.startsWith(`${LIST_URL}?`))!.url);
    expect(list.searchParams.get("labelIds")).toBe("INBOX");
    expect(list.searchParams.get("q")).toMatch(/^after:\d+$/);
    const epoch = Number(list.searchParams.get("q")!.slice("after:".length));
    const nowEpoch = Math.floor(Date.now() / 1000);
    expect(nowEpoch - epoch).toBeGreaterThan(29 * 86_400);
    expect(nowEpoch - epoch).toBeLessThan(31 * 86_400);
    const get = new URL(calls.find((c) => c.url.includes("/messages/gm-1"))!.url);
    expect(get.searchParams.get("format")).toBe("full");
  });

  it("extracts html-only multipart bodies without ever fetching attachment parts", async () => {
    const html = "<script>alert('x')</script><p>您好，诚邀参加面试。</p>";
    const calls = installApiFetch((url) => {
      if (url.startsWith(PROFILE_URL)) return profileResponse();
      if (url.startsWith(`${LIST_URL}?`)) return Response.json({ messages: [messageRef("gm-html")] });
      if (url.includes("/messages/gm-html")) return Response.json(multipartHtmlMessage("gm-html", html));
      throw new Error(`unexpected url ${url}`);
    });

    const result = await fetchGmailMessages({ accessToken: "a", cursor: null });

    expect(result.items).toHaveLength(1);
    expect(result.items[0].textSnippet).toContain("诚邀参加面试");
    expect(result.items[0].textSnippet).not.toContain("alert");
    // The attachmentId reference must never turn into a bytes download.
    expect(calls.some((call) => call.url.includes("attachment-never-fetched"))).toBe(false);
    expect(calls.every((call) => call.method === "GET")).toBe(true);
  });

  it("follows list pagination and finishes with the anchor history cursor", async () => {
    installApiFetch((url) => {
      if (url.startsWith(PROFILE_URL)) return profileResponse("8100");
      if (url.startsWith(`${LIST_URL}?`)) {
        const parsed = new URL(url);
        if (!parsed.searchParams.get("pageToken")) {
          return Response.json({ messages: [messageRef("p1")], nextPageToken: "page-2" });
        }
        expect(parsed.searchParams.get("pageToken")).toBe("page-2");
        return Response.json({ messages: [messageRef("p2")] });
      }
      const id = url.split("/messages/")[1]?.split("?")[0];
      return Response.json(plainMessage(id, `正文 ${id}`));
    });

    const result = await fetchGmailMessages({ accessToken: "a", cursor: null });
    expect(result.items.map((item) => item.providerMessageId).sort()).toEqual(["p1", "p2"]);
    expect(result.cursor).toEqual({ kind: "history", startHistoryId: "8100" });
    expect(result.truncated).toBe(false);
  });

  it("represents a capped listing round as a resumable fullList cursor", async () => {
    installApiFetch((url) => {
      if (url.startsWith(PROFILE_URL)) return profileResponse("8200");
      if (url.startsWith(`${LIST_URL}?`)) {
        const parsed = new URL(url);
        if (!parsed.searchParams.get("pageToken")) {
          return Response.json({ messages: [messageRef("c1")], nextPageToken: "cap-page-2" });
        }
        return Response.json({ messages: [messageRef("c2"), messageRef("c3")] });
      }
      const id = url.split("/messages/")[1]?.split("?")[0];
      return Response.json(plainMessage(id, `正文 ${id}`));
    });

    const first = await fetchGmailMessages({ accessToken: "a", cursor: null, maxRefs: 1 });
    expect(first.items.map((item) => item.providerMessageId)).toEqual(["c1"]);
    expect(first.truncated).toBe(true);
    expect(first.cursor).toEqual({
      kind: "fullList",
      anchorHistoryId: "8200",
      pageToken: "cap-page-2",
    });

    const second = await fetchGmailMessages({ accessToken: "a", cursor: first.cursor, maxRefs: 10 });
    expect(second.items.map((item) => item.providerMessageId).sort()).toEqual(["c2", "c3"]);
    expect(second.cursor).toEqual({ kind: "history", startHistoryId: "8200" });
    expect(second.truncated).toBe(false);
  });

  it("incremental history fetches only new INBOX messages and advances the cursor", async () => {
    const calls = installApiFetch((url) => {
      if (url.startsWith(HISTORY_URL)) {
        return Response.json({
          historyId: "9100",
          history: [
            {
              id: "9050",
              messagesAdded: [
                { message: { id: "new-1", threadId: "t-new-1", labelIds: ["INBOX"] } },
              ],
            },
            {
              id: "9051",
              messagesAdded: [
                { message: { id: "spam-1", threadId: "t-spam-1", labelIds: ["SPAM"] } },
              ],
              labelAdded: [
                // Same message surfacing twice across record types must dedupe.
                { message: { id: "new-1", threadId: "t-new-1", labelIds: ["INBOX"] } },
              ],
            },
          ],
        });
      }
      if (url.includes("/messages/new-1")) {
        return Response.json(plainMessage("new-1", "最新面试通知正文。"));
      }
      throw new Error(`unexpected url ${url}`);
    });

    const result = await fetchGmailMessages({
      accessToken: "a",
      cursor: { kind: "history", startHistoryId: "9000" },
    });

    expect(result.items.map((item) => item.providerMessageId)).toEqual(["new-1"]);
    expect(result.cursor).toEqual({ kind: "history", startHistoryId: "9100" });
    expect(result.truncated).toBe(false);

    const history = new URL(calls.find((c) => c.url.startsWith(HISTORY_URL))!.url);
    expect(history.searchParams.get("startHistoryId")).toBe("9000");
    expect(history.searchParams.getAll("historyTypes")).toEqual(["messageAdded", "labelAdded"]);
    expect(history.searchParams.get("labelId")).toBe("INBOX");
    // SPAM-only records are filtered client-side before any messages.get.
    expect(calls.some((c) => c.url.includes("spam-1"))).toBe(false);
    expect(calls.every((call) => call.method === "GET")).toBe(true);
  });

  it("rebuilds from the initial window once when the historyId expires with a 404", async () => {
    let historyCalls = 0;
    const calls = installApiFetch((url) => {
      if (url.startsWith(HISTORY_URL)) {
        historyCalls++;
        return Response.json(
          { error: { code: 404, message: "historyId too old", errors: [{ reason: "notFound" }] } },
          { status: 404 },
        );
      }
      if (url.startsWith(PROFILE_URL)) return profileResponse("9500");
      if (url.startsWith(`${LIST_URL}?`)) return Response.json({ messages: [messageRef("rebuilt-1")] });
      if (url.includes("/messages/rebuilt-1")) {
        return Response.json(plainMessage("rebuilt-1", "重建窗口正文。"));
      }
      throw new Error(`unexpected url ${url}`);
    });

    const result = await fetchGmailMessages({
      accessToken: "a",
      cursor: { kind: "history", startHistoryId: "stale-history" },
    });

    expect(result.rebuiltCursor).toBe(true);
    expect(result.items.map((item) => item.providerMessageId)).toEqual(["rebuilt-1"]);
    expect(result.cursor).toEqual({ kind: "history", startHistoryId: "9500" });
    expect(historyCalls).toBe(1);
    expect(calls.every((call) => call.method === "GET")).toBe(true);
  });

  it("retries 429 with backoff and then succeeds, honoring retry-after", async () => {
    let profileAttempts = 0;
    const calls = installApiFetch((url) => {
      if (url.startsWith(PROFILE_URL)) {
        profileAttempts++;
        if (profileAttempts === 1) {
          return Response.json(
            { error: { code: 429, message: "slow down", errors: [{ reason: "rateLimitExceeded" }] } },
            { status: 429, headers: { "retry-after": "1" } },
          );
        }
        return profileResponse();
      }
      if (url.startsWith(`${LIST_URL}?`)) return Response.json({ messages: [] });
      throw new Error(`unexpected url ${url}`);
    });
    const sleeps: number[] = [];
    setGmailSleep((ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    });

    const result = await fetchGmailMessages({ accessToken: "a", cursor: null });

    expect(result.items).toEqual([]);
    expect(sleeps).toEqual([1000]);
    expect(calls.filter((c) => c.url.startsWith(PROFILE_URL))).toHaveLength(2);
  });

  it("retries quota-flavored 403 but classifies plain 403 as access denied without retry", async () => {
    let quotaAttempts = 0;
    installApiFetch((url) => {
      if (url.startsWith(PROFILE_URL)) {
        quotaAttempts++;
        if (quotaAttempts === 1) {
          return Response.json(
            { error: { code: 403, message: "quota", errors: [{ reason: "userRateLimitExceeded" }] } },
            { status: 403 },
          );
        }
        return profileResponse();
      }
      if (url.startsWith(`${LIST_URL}?`)) return Response.json({ messages: [] });
      throw new Error(`unexpected url ${url}`);
    });
    const result = await fetchGmailMessages({ accessToken: "a", cursor: null });
    expect(result.items).toEqual([]);
    expect(quotaAttempts).toBe(2);

    let deniedAttempts = 0;
    installApiFetch(() => {
      deniedAttempts++;
      return Response.json(
        { error: { code: 403, message: "insufficient permissions", errors: [{ reason: "insufficientPermissions" }] } },
        { status: 403 },
      );
    });
    await expect(
      fetchGmailMessages({ accessToken: "a", cursor: null }),
    ).rejects.toMatchObject({ code: EMAIL_ERROR.ACCESS_DENIED });
    // A plain permission 403 is not a quota signal: no retry, single attempt.
    expect(deniedAttempts).toBe(1);
  });

  it("retries 5xx a bounded number of times before failing the round", async () => {
    let attempts = 0;
    installApiFetch(() => {
      attempts++;
      return Response.json(
        { error: { code: 500, message: "backend error", errors: [{ reason: "backendError" }] } },
        { status: 500 },
      );
    });
    await expect(
      fetchGmailMessages({ accessToken: "a", cursor: null }),
    ).rejects.toMatchObject({ code: EMAIL_ERROR.CONNECT_FAILED });
    expect(attempts).toBe(4); // 1 initial + 3 bounded retries, then fail.
  });

  it("treats messages.get 404 as a deleted-message skip, not a round failure", async () => {
    installApiFetch((url) => {
      if (url.startsWith(PROFILE_URL)) return profileResponse();
      if (url.startsWith(`${LIST_URL}?`)) {
        return Response.json({ messages: [messageRef("gone"), messageRef("alive")] });
      }
      if (url.includes("/messages/gone")) {
        return Response.json(
          { error: { code: 404, message: "not found", errors: [{ reason: "notFound" }] } },
          { status: 404 },
        );
      }
      if (url.includes("/messages/alive")) {
        return Response.json(plainMessage("alive", "正文仍然可读。"));
      }
      throw new Error(`unexpected url ${url}`);
    });

    const result = await fetchGmailMessages({ accessToken: "a", cursor: null });
    expect(result.items.map((item) => item.providerMessageId)).toEqual(["alive"]);
    expect(result.invalidMessages).toBe(0);
  });

  it("isolates malformed and bodyless messages without aborting the round", async () => {
    installApiFetch((url) => {
      if (url.startsWith(PROFILE_URL)) return profileResponse();
      if (url.startsWith(`${LIST_URL}?`)) {
        return Response.json({
          messages: [messageRef("bad"), messageRef("empty"), messageRef("good")],
        });
      }
      if (url.includes("/messages/bad")) {
        return Response.json({ id: "bad", threadId: "t" }); // no internalDate/payload
      }
      if (url.includes("/messages/empty")) {
        return Response.json(plainMessage("empty", "   "));
      }
      if (url.includes("/messages/good")) {
        return Response.json(plainMessage("good", "正常正文。"));
      }
      throw new Error(`unexpected url ${url}`);
    });

    const result = await fetchGmailMessages({ accessToken: "a", cursor: null });
    expect(result.items.map((item) => item.providerMessageId)).toEqual(["good"]);
    expect(result.invalidMessages).toBe(2);
  });

  it("strips injection characters and enforces the model body cap", async () => {
    const bidi = String.fromCharCode(0x202e);
    const zwsp = String.fromCharCode(0x200b);
    const longBody = `${zwsp}面试${bidi}邀请 ${"x".repeat(9000)}`;
    installApiFetch((url) => {
      if (url.startsWith(PROFILE_URL)) return profileResponse();
      if (url.startsWith(`${LIST_URL}?`)) return Response.json({ messages: [messageRef("inj")] });
      if (url.includes("/messages/inj")) return Response.json(plainMessage("inj", longBody));
      throw new Error(`unexpected url ${url}`);
    });

    const result = await fetchGmailMessages({ accessToken: "a", cursor: null });
    const text = result.items[0]?.textSnippet ?? "";
    expect(text).not.toContain(zwsp);
    expect(text).not.toContain(bidi);
    expect(text.length).toBeLessThan(8050);
    expect(text.endsWith("[...truncated]")).toBe(true);
  });

  it("verifies the mailbox profile with a GET and requires address + historyId", async () => {
    const calls = installApiFetch(() => profileResponse("7000"));
    await expect(fetchGmailProfile("synthetic-access")).resolves.toEqual({
      emailAddress: "seeker@gmail.com",
      historyId: "7000",
    });
    expect(calls[0].method).toBe("GET");

    installApiFetch(() => Response.json({ messagesTotal: 3 }));
    await expect(fetchGmailProfile("synthetic-access")).rejects.toMatchObject({
      code: EMAIL_ERROR.OAUTH_FAILED,
    });
  });

  it("maps 401 to REAUTH_REQUIRED", async () => {
    installApiFetch(() =>
      Response.json(
        { error: { code: 401, message: "invalid credentials", errors: [{ reason: "authError" }] } },
        { status: 401 },
      ),
    );
    await expect(
      fetchGmailMessages({ accessToken: "a", cursor: null }),
    ).rejects.toMatchObject({ code: EMAIL_ERROR.REAUTH_REQUIRED });
  });
});

describe("gmail backoff and normalization helpers", () => {
  it("honors retry-after with a cap and otherwise backs off exponentially", () => {
    expect(gmailBackoffMs(0, 2)).toBe(2000);
    expect(gmailBackoffMs(3, 120)).toBe(30_000);
    const first = gmailBackoffMs(0);
    const second = gmailBackoffMs(1);
    expect(first).toBeGreaterThanOrEqual(400);
    expect(first).toBeLessThan(600);
    expect(second).toBeGreaterThanOrEqual(800);
    expect(second).toBeLessThan(1000);
  });

  it("parses From headers with and without display names", () => {
    expect(parseGmailFromHeader("星澜 HR <hr@xinglan.example.com>")).toEqual({
      address: "hr@xinglan.example.com",
      displayName: "星澜 HR",
    });
    expect(parseGmailFromHeader("hr@xinglan.example.com")).toEqual({
      address: "hr@xinglan.example.com",
      displayName: null,
    });
    expect(parseGmailFromHeader("not an address")).toEqual({
      address: null,
      displayName: null,
    });
    expect(parseGmailFromHeader(null)).toEqual({ address: null, displayName: null });
  });

  it("normalizeGmailMessage rejects malformed shapes", () => {
    expect(normalizeGmailMessage({})).toBeNull();
    expect(normalizeGmailMessage({ id: "x" })).toBeNull();
    expect(
      normalizeGmailMessage({ id: "x", internalDate: "not-a-number", payload: {} }),
    ).toBeNull();
  });
});
