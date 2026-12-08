// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import {
  fetchOutlookMessages,
  fetchOutlookProfile,
  initialOutlookDeltaUrl,
  setOutlookGraphFetch,
} from "@/lib/extensions/email/outlook";
import { EMAIL_ERROR } from "@/lib/extensions/email/types";

const DELTA_BASE =
  "https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta";

function message(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    subject: "【星澜智算】后端工程师一面邀请",
    from: {
      emailAddress: {
        address: "hr@xinglan.example.com",
        name: "星澜 HR",
      },
    },
    receivedDateTime: "2026-12-03T02:00:00.000Z",
    body: {
      contentType: "html",
      content:
        "<script>alert('x')</script><p>您好，诚邀您参加后端工程师一面。</p>",
    },
    hasAttachments: true,
    internetMessageId: `<${id}@mail.example>`,
    conversationId: `thread-${id}`,
    ...overrides,
  };
}

function graphFetch(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
) {
  const calls: Array<{ url: string; method: string; init?: RequestInit }> = [];
  setOutlookGraphFetch(async (input, init) => {
    const url = String(input);
    calls.push({ url, method: init?.method ?? "GET", init });
    return handler(url, init);
  });
  return calls;
}

function deltaLink(token: string): string {
  return `${DELTA_BASE}?$deltatoken=${token}`;
}

function nextLink(token: string): string {
  // Graph commonly canonicalizes continuation links into the quoted-folder
  // form even when the initial request used the well-known slash form.
  return `https://graph.microsoft.com/v1.0/me/mailfolders('inbox')/messages/delta?$skiptoken=${token}`;
}

describe("Outlook Graph read-only delta connector", () => {
  it("uses the initial 30-day delta window, trims fields, sanitizes HTML, and stays GET-only", async () => {
    const calls = graphFetch((url) => {
      expect(url).toContain("/me/mailFolders/inbox/messages/delta?");
      return Response.json({
        value: [message("m-1")],
        "@odata.deltaLink": deltaLink("done-1"),
      });
    });

    const result = await fetchOutlookMessages({
      accessToken: "synthetic-access",
      cursor: null,
    });

    expect(result.items).toHaveLength(1);
    expect(result.cursor).toEqual({ kind: "deltaLink", url: deltaLink("done-1") });
    expect(result.items[0]).toMatchObject({
      providerMessageId: "m-1",
      folderKey: "INBOX",
      fromAddress: "hr@xinglan.example.com",
      fromDisplayName: "星澜 HR",
      internetMessageId: "<m-1@mail.example>",
      threadKey: "thread-m-1",
    });
    expect(result.items[0].textSnippet).toContain("诚邀您参加后端工程师一面");
    expect(result.items[0].textSnippet).not.toContain("alert");
    expect(result.items[0].contentHash).toMatch(/^[a-f0-9]{32}$/);

    expect(calls).toHaveLength(1);
    expect(calls.every((call) => call.method === "GET")).toBe(true);
    const initial = new URL(calls[0].url);
    expect(initial.searchParams.get("$select")).toContain("body");
    expect(initial.searchParams.get("$select")).not.toContain("attachments");
    expect(initial.searchParams.get("$filter")).toMatch(/^receivedDateTime ge /);
    expect(calls[0].init?.headers).toMatchObject({
      authorization: "Bearer synthetic-access",
    });
  });

  it("represents an unfinished capped round as a nextLink cursor", async () => {
    graphFetch((url) => {
      if (url.includes("skip-one")) {
        return Response.json({
          value: [message("m-2")],
          "@odata.nextLink": nextLink("skip-two"),
        });
      }
      return Response.json({
        value: [message("m-1")],
        "@odata.nextLink": nextLink("skip-one"),
      });
    });

    const result = await fetchOutlookMessages({
      accessToken: "synthetic-access",
      cursor: null,
      maxRefs: 2,
    });

    expect(result.items.map((item) => item.providerMessageId)).toEqual(["m-1", "m-2"]);
    expect(result.truncated).toBe(true);
    expect(result.cursor).toEqual({ kind: "nextLink", url: nextLink("skip-two") });
  });

  it("reuses an opaque nextLink verbatim and then persists only the completed deltaLink", async () => {
    const opaqueNext = `${DELTA_BASE}?%24skiptoken=Opaque%2BToken%252Fabc&%24select=id%2Csubject`;
    const completed = `${DELTA_BASE}?%24deltatoken=Delta%2BToken%252Fxyz&%24select=id%2Csubject`;
    const calls = graphFetch((url) => {
      if (url === opaqueNext) {
        return Response.json({ value: [], "@odata.deltaLink": completed });
      }
      return Response.json({ value: [], "@odata.nextLink": opaqueNext });
    });

    const first = await fetchOutlookMessages({
      accessToken: "synthetic-access",
      cursor: null,
      maxRefs: 1,
    });
    // Zero message refs means the first empty page did not hit the cap; the
    // connector follows the continuation immediately in the same round.
    expect(first.cursor).toEqual({ kind: "deltaLink", url: completed });
    expect(calls[1].url).toBe(opaqueNext);
  });

  it("rebuilds the initial window once when Microsoft invalidates the delta token", async () => {
    const calls = graphFetch((url) => {
      if (url.includes("stale-delta")) {
        return Response.json(
          { error: { code: "syncStateNotFound", message: "sync state gone" } },
          { status: 410 },
        );
      }
      return Response.json({
        value: [message("rebuilt")],
        "@odata.deltaLink": deltaLink("fresh"),
      });
    });

    const result = await fetchOutlookMessages({
      accessToken: "synthetic-access",
      cursor: { kind: "deltaLink", url: deltaLink("stale-delta") },
    });

    expect(result.rebuiltCursor).toBe(true);
    expect(result.items[0]?.providerMessageId).toBe("rebuilt");
    expect(result.cursor.url).toBe(deltaLink("fresh"));
    expect(calls).toHaveLength(2);
    expect(calls.every((call) => call.method === "GET")).toBe(true);
  });

  it("isolates malformed and empty messages without aborting the round", async () => {
    graphFetch(() =>
      Response.json({
        value: [
          { id: "bad-no-date" },
          message("empty", { body: { contentType: "html", content: "<p> </p>" } }),
          message("good"),
        ],
        "@odata.deltaLink": deltaLink("done"),
      }),
    );

    const result = await fetchOutlookMessages({
      accessToken: "synthetic-access",
      cursor: null,
    });
    expect(result.items.map((item) => item.providerMessageId)).toEqual(["good"]);
    expect(result.invalidMessages).toBe(1);
  });

  it("removes scripts, zero-width/bidi controls and enforces the model body cap", async () => {
    const bidi = String.fromCharCode(0x202e);
    const zwsp = String.fromCharCode(0x200b);
    const longBody = `<script>steal()</script><p>${zwsp}面试${bidi}邀请 ${"x".repeat(9000)}</p>`;
    graphFetch(() =>
      Response.json({
        value: [message("injection", { body: { contentType: "html", content: longBody } })],
        "@odata.deltaLink": deltaLink("done"),
      }),
    );

    const result = await fetchOutlookMessages({
      accessToken: "synthetic-access",
      cursor: null,
    });
    const text = result.items[0]?.textSnippet ?? "";
    expect(text).not.toContain("steal");
    expect(text).not.toContain(zwsp);
    expect(text).not.toContain(bidi);
    expect(text.length).toBeLessThan(8050);
    expect(text.endsWith("[...truncated]")).toBe(true);
  });

  it.each([
    {
      name: "401 reauth",
      status: 401,
      body: { error: { code: "InvalidAuthenticationToken", message: "expired" } },
      code: EMAIL_ERROR.REAUTH_REQUIRED,
    },
    {
      name: "403 admin consent",
      status: 403,
      body: { error: { code: "Authorization_RequestDenied", message: "AADSTS65001 admin consent required" } },
      code: EMAIL_ERROR.OAUTH_ADMIN_CONSENT_REQUIRED,
    },
    {
      name: "429 rate limited",
      status: 429,
      body: { error: { code: "TooManyRequests", message: "slow down" } },
      code: EMAIL_ERROR.RATE_LIMITED,
    },
    {
      name: "5xx connect failure",
      status: 502,
      body: { error: { code: "BadGateway", message: "upstream" } },
      code: EMAIL_ERROR.CONNECT_FAILED,
    },
  ])("classifies $name", async ({ status, body, code }) => {
    graphFetch(() => Response.json(body, { status, headers: status === 429 ? { "retry-after": "7" } : undefined }));
    await expect(
      fetchOutlookMessages({ accessToken: "synthetic-access", cursor: null }),
    ).rejects.toMatchObject({ code });
  });

  it("rejects a corrupted or foreign continuation URL instead of following it", async () => {
    graphFetch(() =>
      Response.json({
        value: [],
        "@odata.nextLink": "https://evil.example.com/messages/delta",
      }),
    );
    await expect(
      fetchOutlookMessages({ accessToken: "synthetic-access", cursor: null }),
    ).rejects.toMatchObject({ code: EMAIL_ERROR.SYNC_CURSOR_EXPIRED });
  });

  it("verifies /me identity with a GET and requires a mailbox address", async () => {
    const calls = graphFetch(() =>
      Response.json({
        id: "entra-user-1",
        displayName: "Seeker",
        mail: "Seeker@Outlook.com",
        userPrincipalName: "seeker@example.org",
      }),
    );
    await expect(fetchOutlookProfile("synthetic-access")).resolves.toEqual({
      providerAccountId: "entra-user-1",
      accountEmail: "seeker@outlook.com",
      displayName: "Seeker",
    });
    expect(calls[0].method).toBe("GET");
  });

  it("constructs the documented initial delta endpoint", () => {
    const url = new URL(initialOutlookDeltaUrl(new Date("2026-12-31T00:00:00.000Z")));
    expect(url.origin).toBe("https://graph.microsoft.com");
    expect(url.pathname).toBe("/v1.0/me/mailFolders/inbox/messages/delta");
    expect(url.searchParams.get("$filter")).toBe("receivedDateTime ge 2026-12-01T00:00:00.000Z");
  });
});
