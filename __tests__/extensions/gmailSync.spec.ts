// @vitest-environment node
/**
 * EXT-EMAIL S3 Gmail sync integration over isolated SQLite. Google and
 * token-endpoint traffic are synthetic; extraction is mocked at the existing
 * classify boundary, so these tests never call Google or a real AI model.
 */
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { extractRecruitmentFacts } from "@/lib/extensions/email/classify";
import { setGmailApiFetch } from "@/lib/extensions/email/gmail";
import {
  GMAIL_OAUTH_SCOPES,
  setGmailOAuthFetch,
} from "@/lib/extensions/email/gmailOAuth";
import { disconnectEmailConnection } from "@/lib/extensions/email/service";
import { sealCredential } from "@/lib/extensions/email/store";
import { syncEmailConnection } from "@/lib/extensions/email/sync";
import {
  EMAIL_ERROR,
  type EmailExtraction,
} from "@/lib/extensions/email/types";
import { resetDisposableDb, seedAccount } from "../helpers/backupTestDb";

process.env.ENCRYPTION_KEY = "isolated-gmail-sync-test";
const CLIENT_ID =
  "123456789012-abcdefghijklmnopqrstuvwxyz012345.apps.googleusercontent.com";
process.env.VOCATRYA_GMAIL_CLIENT_ID = CLIENT_ID;
delete process.env.VOCATRYA_GMAIL_CLIENT_SECRET;

vi.mock("@/lib/extensions/email/classify", async () => {
  const actual = await vi.importActual<typeof import("@/lib/extensions/email/classify")>(
    "@/lib/extensions/email/classify",
  );
  return { ...actual, extractRecruitmentFacts: vi.fn() };
});

const extractMock = vi.mocked(extractRecruitmentFacts);

const ctx = await vi.hoisted(async () => {
  const helpers = await import("../helpers/backupTestDb");
  const { url, dir } = helpers.makeTestDbUrl();
  helpers.pushSchema(url);
  return { url, dir };
});

const prisma = new PrismaClient({ datasources: { db: { url: ctx.url } } });

const PROFILE_URL = "https://gmail.googleapis.com/gmail/v1/users/me/profile";
const LIST_URL = "https://gmail.googleapis.com/gmail/v1/users/me/messages";
const HISTORY_URL = "https://gmail.googleapis.com/gmail/v1/users/me/history";

function b64url(text: string): string {
  return Buffer.from(text, "utf8").toString("base64url");
}

function gmailMessage(id: string, body = "您好，诚邀您参加后端工程师一面。") {
  return {
    id,
    threadId: `thread-${id}`,
    labelIds: ["INBOX"],
    historyId: "9000",
    internalDate: "1765000000000",
    payload: {
      mimeType: "multipart/alternative",
      headers: [
        { name: "Subject", value: "【星澜智算】后端工程师一面邀请" },
        { name: "From", value: `星澜 HR <hr@xinglan.example.com>` },
        { name: "Message-ID", value: `<${id}@mail.example>` },
      ],
      body: { size: 0 },
      parts: [
        {
          mimeType: "text/html",
          body: { size: Buffer.byteLength(`<p>${body}</p>`), data: b64url(`<p>${body}</p>`) },
        },
      ],
    },
  };
}

function extraction(): EmailExtraction {
  return {
    isRecruitmentRelated: true,
    kind: "INTERVIEW_INVITE",
    confidence: 93,
    companyName: "星澜智算",
    jobTitle: "后端工程师",
    eventTime: "2026-12-10T06:00:00.000Z",
    location: "线上",
    meetingLink: "https://meeting.example.com/1",
    sourceUrl: null,
    deadline: null,
    summary: "星澜智算邀请参加后端工程师一面。",
    supersedes: false,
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

function listResponse(ids: string[]) {
  return Response.json({ messages: ids.map((id) => ({ id, threadId: `thread-${id}` })) });
}

async function createConnection(
  userId: string,
  options: { expired?: boolean } = {},
) {
  const sealed = await sealCredential({
    v: 1,
    kind: "GOOGLE_OAUTH",
    accessToken: options.expired ? "expired-access" : "valid-access",
    refreshToken: "refresh-token",
    expiresAt: Date.now() + (options.expired ? -1000 : 3_600_000),
    scope: GMAIL_OAUTH_SCOPES,
    clientId: CLIENT_ID,
  });
  return prisma.emailConnection.create({
    data: {
      userId,
      provider: "GMAIL",
      accountEmail: "seeker@gmail.com",
      providerAccountId: "google-user-1",
      status: "CONNECTED",
      revision: 1,
      encryptedCredential: sealed.encryptedCredential,
      credentialIv: sealed.credentialIv,
      connectedAt: new Date(),
      lastVerifiedAt: new Date(),
    },
  });
}

afterAll(async () => {
  await prisma.$disconnect();
  try {
    fs.rmSync(ctx.dir, { recursive: true, force: true });
  } catch {
    // Windows temp-dir cleanup flake
  }
});

beforeEach(async () => {
  await resetDisposableDb(prisma);
  extractMock.mockReset();
  extractMock.mockResolvedValue({ status: "EXTRACTED", extraction: extraction() });
});

describe("Gmail sync integration", () => {
  it("scans, extracts, matches and creates a minimized proposal using only GET calls", async () => {
    const userId = await seedAccount(prisma, `gmail-sync-${randomUUID()}@x.com`);
    const connection = await createConnection(userId);
    const calls = installApiFetch((url) => {
      if (url.startsWith(PROFILE_URL)) {
        return Response.json({ emailAddress: "seeker@gmail.com", historyId: "8000" });
      }
      if (url.startsWith(`${LIST_URL}?`)) return listResponse(["gm-1"]);
      if (url.includes("/messages/gm-1")) {
        return Response.json(gmailMessage("gm-1", "正文原文绝不持久化 unique-body-marker"));
      }
      throw new Error(`unexpected url ${url}`);
    });

    const summary = await syncEmailConnection({
      userId,
      connectionId: connection.id,
      db: prisma,
    });

    expect(summary).toMatchObject({
      fetched: 1,
      extracted: 1,
      proposalsCreated: 1,
      errors: 0,
      truncated: false,
      aiUnavailable: false,
    });
    expect(extractMock).toHaveBeenCalledTimes(1);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((call) => call.method === "GET")).toBe(true);
    expect(calls.every((call) => call.authorization === "Bearer valid-access")).toBe(true);

    const scans = await prisma.emailMessageScan.findMany();
    expect(scans).toHaveLength(1);
    expect(scans[0]).toMatchObject({
      providerMessageId: "gm-1",
      scanStatus: "PROPOSED",
      classification: "INTERVIEW_INVITE",
      fromDisplayName: "星澜 HR",
      threadKey: "thread-gm-1",
    });
    expect(scans[0].internetMessageIdHash).toMatch(/^[a-f0-9]{64}$/);

    const proposals = await prisma.emailIntakeProposal.findMany();
    expect(proposals).toHaveLength(1);
    expect(proposals[0].provider).toBe("GMAIL");
    expect(proposals[0].sourceJson).not.toContain("unique-body-marker");
    expect(proposals[0].extractionJson).not.toContain("unique-body-marker");
    expect(proposals[0].matchJson ?? "").not.toContain("unique-body-marker");

    const state = await prisma.emailSyncState.findUnique({
      where: { connectionId_folderKey: { connectionId: connection.id, folderKey: "INBOX" } },
    });
    expect(JSON.parse(state?.cursorJson ?? "null")).toEqual({
      kind: "history",
      startHistoryId: "8000",
    });
    expect(state?.initialSyncCompletedAt).not.toBeNull();
  });

  it("runs incremental history sync after the initial round and skips unchanged scans", async () => {
    const userId = await seedAccount(prisma, `gmail-inc-${randomUUID()}@x.com`);
    const connection = await createConnection(userId);
    installApiFetch((url) => {
      if (url.startsWith(PROFILE_URL)) {
        return Response.json({ emailAddress: "seeker@gmail.com", historyId: "8000" });
      }
      if (url.startsWith(`${LIST_URL}?`)) return listResponse(["gm-1"]);
      if (url.includes("/messages/gm-1")) return Response.json(gmailMessage("gm-1"));
      throw new Error(`unexpected url ${url}`);
    });
    const first = await syncEmailConnection({ userId, connectionId: connection.id, db: prisma });
    expect(first.proposalsCreated).toBe(1);
    expect(extractMock).toHaveBeenCalledTimes(1);

    // Second round: history.list path with one genuinely new message; the
    // first message never re-enters the pipeline.
    installApiFetch((url) => {
      if (url.startsWith(HISTORY_URL)) {
        const parsed = new URL(url);
        expect(parsed.searchParams.get("startHistoryId")).toBe("8000");
        return Response.json({
          historyId: "8100",
          history: [
            {
              id: "8050",
              messagesAdded: [
                { message: { id: "gm-2", threadId: "thread-gm-2", labelIds: ["INBOX"] } },
              ],
            },
          ],
        });
      }
      if (url.includes("/messages/gm-2")) return Response.json(gmailMessage("gm-2", "新的面试通知。"));
      throw new Error(`unexpected url ${url}`);
    });
    const second = await syncEmailConnection({ userId, connectionId: connection.id, db: prisma });
    expect(second).toMatchObject({ fetched: 1, extracted: 1, proposalsCreated: 1 });
    expect(extractMock).toHaveBeenCalledTimes(2);
    expect(await prisma.emailMessageScan.count()).toBe(2);

    // Third round: the same message reappears in history but is content-deduped.
    installApiFetch((url) => {
      if (url.startsWith(HISTORY_URL)) {
        return Response.json({
          historyId: "8200",
          history: [
            {
              id: "8150",
              labelAdded: [
                { message: { id: "gm-2", threadId: "thread-gm-2", labelIds: ["INBOX"] } },
              ],
            },
          ],
        });
      }
      if (url.includes("/messages/gm-2")) return Response.json(gmailMessage("gm-2", "新的面试通知。"));
      throw new Error(`unexpected url ${url}`);
    });
    const third = await syncEmailConnection({ userId, connectionId: connection.id, db: prisma });
    expect(third).toMatchObject({ fetched: 1, skippedUnchanged: 1, extracted: 0, proposalsCreated: 0 });
    expect(extractMock).toHaveBeenCalledTimes(2);
    expect(await prisma.emailIntakeProposal.count()).toBe(2);
  });

  it("rebuilds the cursor after a 404 without duplicating proposals", async () => {
    const userId = await seedAccount(prisma, `gmail-rebuild-${randomUUID()}@x.com`);
    const connection = await createConnection(userId);
    installApiFetch((url) => {
      if (url.startsWith(PROFILE_URL)) {
        return Response.json({ emailAddress: "seeker@gmail.com", historyId: "8000" });
      }
      if (url.startsWith(`${LIST_URL}?`)) return listResponse(["gm-1"]);
      if (url.includes("/messages/gm-1")) return Response.json(gmailMessage("gm-1"));
      throw new Error(`unexpected url ${url}`);
    });
    await syncEmailConnection({ userId, connectionId: connection.id, db: prisma });
    expect(await prisma.emailIntakeProposal.count()).toBe(1);

    // The historyId expires: the connector rebuilds from the initial window,
    // re-reads the same message and the content dedupe absorbs it.
    installApiFetch((url) => {
      if (url.startsWith(HISTORY_URL)) {
        return Response.json(
          { error: { code: 404, message: "expired", errors: [{ reason: "notFound" }] } },
          { status: 404 },
        );
      }
      if (url.startsWith(PROFILE_URL)) {
        return Response.json({ emailAddress: "seeker@gmail.com", historyId: "9000" });
      }
      if (url.startsWith(`${LIST_URL}?`)) return listResponse(["gm-1"]);
      if (url.includes("/messages/gm-1")) return Response.json(gmailMessage("gm-1"));
      throw new Error(`unexpected url ${url}`);
    });
    const summary = await syncEmailConnection({ userId, connectionId: connection.id, db: prisma });
    expect(summary).toMatchObject({ fetched: 1, skippedUnchanged: 1, proposalsCreated: 0 });
    expect(extractMock).toHaveBeenCalledTimes(1);
    expect(await prisma.emailIntakeProposal.count()).toBe(1);
    const state = await prisma.emailSyncState.findUnique({
      where: { connectionId_folderKey: { connectionId: connection.id, folderKey: "INBOX" } },
    });
    expect(JSON.parse(state?.cursorJson ?? "null")).toEqual({
      kind: "history",
      startHistoryId: "9000",
    });
  });

  it("refreshes an expired token before the round and uses the rotated access token", async () => {
    const userId = await seedAccount(prisma, `gmail-refresh-${randomUUID()}@x.com`);
    const connection = await createConnection(userId, { expired: true });
    const tokenBodies: URLSearchParams[] = [];
    setGmailOAuthFetch(async (_input, init) => {
      tokenBodies.push(new URLSearchParams(String(init?.body ?? "")));
      return Response.json({
        access_token: "rotated-access",
        expires_in: 3600,
        scope: GMAIL_OAUTH_SCOPES,
      });
    });
    const calls = installApiFetch((url) => {
      if (url.startsWith(PROFILE_URL)) {
        return Response.json({ emailAddress: "seeker@gmail.com", historyId: "8000" });
      }
      if (url.startsWith(`${LIST_URL}?`)) return listResponse(["gm-refresh"]);
      if (url.includes("/messages/gm-refresh")) return Response.json(gmailMessage("gm-refresh"));
      throw new Error(`unexpected url ${url}`);
    });

    const summary = await syncEmailConnection({ userId, connectionId: connection.id, db: prisma });

    expect(summary.fetched).toBe(1);
    expect(tokenBodies).toHaveLength(1);
    expect(tokenBodies[0].get("grant_type")).toBe("refresh_token");
    expect(calls.every((call) => call.method === "GET")).toBe(true);
    expect(calls[0].authorization).toBe("Bearer rotated-access");
    const reloaded = await prisma.emailConnection.findUnique({ where: { id: connection.id } });
    expect(reloaded?.revision).toBe(2);
    expect(reloaded?.status).toBe("CONNECTED");
  });

  it("maps a Gmail 401 to REAUTH_REQUIRED and erases the token bundle", async () => {
    const userId = await seedAccount(prisma, `gmail-401-${randomUUID()}@x.com`);
    const connection = await createConnection(userId);
    installApiFetch(() =>
      Response.json(
        { error: { code: 401, message: "invalid credentials", errors: [{ reason: "authError" }] } },
        { status: 401 },
      ),
    );

    await expect(
      syncEmailConnection({ userId, connectionId: connection.id, db: prisma }),
    ).rejects.toMatchObject({ code: EMAIL_ERROR.REAUTH_REQUIRED });
    const reloaded = await prisma.emailConnection.findUnique({ where: { id: connection.id } });
    expect(reloaded?.status).toBe("REAUTH_REQUIRED");
    expect(reloaded?.encryptedCredential).toBeNull();
    expect(reloaded?.credentialIv).toBeNull();
    expect(reloaded?.lastError).toBe(EMAIL_ERROR.REAUTH_REQUIRED);
  });

  it("aborts in-flight writes when a newer OAuth flow increments the revision", async () => {
    const userId = await seedAccount(prisma, `gmail-reauth-race-${randomUUID()}@x.com`);
    const connection = await createConnection(userId);
    let releaseApi!: () => void;
    let apiStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      apiStarted = resolve;
    });
    const waiting = new Promise<void>((resolve) => {
      releaseApi = resolve;
    });
    installApiFetch(async (url) => {
      if (url.startsWith(PROFILE_URL)) {
        apiStarted();
        await waiting;
        return Response.json({ emailAddress: "seeker@gmail.com", historyId: "8000" });
      }
      if (url.startsWith(`${LIST_URL}?`)) return listResponse(["gm-race"]);
      if (url.includes("/messages/gm-race")) return Response.json(gmailMessage("gm-race"));
      throw new Error(`unexpected url ${url}`);
    });

    const syncPromise = syncEmailConnection({ userId, connectionId: connection.id, db: prisma });
    const rejection = expect(syncPromise).rejects.toMatchObject({
      code: EMAIL_ERROR.NOT_CONNECTED,
    });
    await started;
    await prisma.emailConnection.update({
      where: { id: connection.id },
      data: {
        pendingStateHash: "newer-oauth-flow",
        revision: { increment: 1 },
      },
    });
    releaseApi();
    await rejection;

    expect(await prisma.emailMessageScan.count()).toBe(0);
    expect(await prisma.emailIntakeProposal.count()).toBe(0);
    expect(extractMock).not.toHaveBeenCalled();
  });

  it("does not recreate scan/cache rows when disconnect lands while the Gmail response is in flight", async () => {
    const userId = await seedAccount(prisma, `gmail-disconnect-${randomUUID()}@x.com`);
    const connection = await createConnection(userId);
    let releaseApi!: () => void;
    let apiStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      apiStarted = resolve;
    });
    const waiting = new Promise<void>((resolve) => {
      releaseApi = resolve;
    });
    installApiFetch(async (url) => {
      if (url.startsWith(PROFILE_URL)) {
        apiStarted();
        await waiting;
        return Response.json({ emailAddress: "seeker@gmail.com", historyId: "8000" });
      }
      if (url.startsWith(`${LIST_URL}?`)) return listResponse(["gm-in-flight"]);
      if (url.includes("/messages/gm-in-flight")) return Response.json(gmailMessage("gm-in-flight"));
      throw new Error(`unexpected url ${url}`);
    });

    const syncPromise = syncEmailConnection({
      userId,
      connectionId: connection.id,
      db: prisma,
    });
    const rejection = expect(syncPromise).rejects.toMatchObject({
      code: EMAIL_ERROR.NOT_CONNECTED,
    });
    await started;
    await disconnectEmailConnection({
      userId,
      connectionId: connection.id,
      db: prisma,
    });
    releaseApi();
    await rejection;

    expect(await prisma.emailMessageScan.count()).toBe(0);
    expect(await prisma.emailIntakeProposal.count()).toBe(0);
    expect(await prisma.emailSyncState.count()).toBe(0);
    const reloaded = await prisma.emailConnection.findUnique({ where: { id: connection.id } });
    expect(reloaded?.status).toBe("DISCONNECTED");
    expect(reloaded?.encryptedCredential).toBeNull();
    expect(extractMock).not.toHaveBeenCalled();
  });

  it("does not wipe a newer reconnected revision when a stale Gmail fetch fails with 401", async () => {
    const userId = await seedAccount(prisma, `gmail-stale-401-${randomUUID()}@x.com`);
    const connection = await createConnection(userId);
    let releaseApi!: () => void;
    let apiStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      apiStarted = resolve;
    });
    const waiting = new Promise<void>((resolve) => {
      releaseApi = resolve;
    });
    installApiFetch(async () => {
      apiStarted();
      await waiting;
      return Response.json(
        { error: { code: 401, message: "old token expired", errors: [{ reason: "authError" }] } },
        { status: 401 },
      );
    });

    const syncPromise = syncEmailConnection({
      userId,
      connectionId: connection.id,
      db: prisma,
    });
    const rejection = expect(syncPromise).rejects.toMatchObject({
      code: EMAIL_ERROR.REAUTH_REQUIRED,
    });
    await started;
    // Simulate a newer OAuth reconnect advancing revision while the old fetch is in flight.
    await prisma.emailConnection.update({
      where: { id: connection.id },
      data: {
        status: "CONNECTED",
        lastError: null,
        revision: { increment: 1 },
      },
    });
    releaseApi();
    await rejection;

    const reloaded = await prisma.emailConnection.findUnique({ where: { id: connection.id } });
    expect(reloaded?.status).toBe("CONNECTED");
    expect(reloaded?.encryptedCredential).toBe(connection.encryptedCredential);
    expect(reloaded?.lastError).toBeNull();
    const syncState = await prisma.emailSyncState.findUnique({
      where: { connectionId_folderKey: { connectionId: connection.id, folderKey: "INBOX" } },
    });
    expect(syncState?.failureCount ?? 0).toBe(0);
    expect(syncState?.lastError ?? null).toBeNull();
  });

  it("syncs an explicitly selected Gmail label with its own cursor and folder metadata", async () => {
    const userId = await seedAccount(prisma, `gmail-label-${randomUUID()}@x.com`);
    const connection = await createConnection(userId);
    await prisma.emailConnection.update({
      where: { id: connection.id },
      data: { folderSelectionJson: JSON.stringify(["Label_7"]), autoRefreshEnabled: true },
    });
    const calls = installApiFetch((url) => {
      if (url.startsWith(PROFILE_URL)) {
        return Response.json({ emailAddress: "seeker@gmail.com", historyId: "8000" });
      }
      if (url.startsWith(`${LIST_URL}?`)) {
        const parsed = new URL(url);
        expect(parsed.searchParams.get("labelIds")).toBe("Label_7");
        return listResponse(["gm-label-1"]);
      }
      if (url.includes("/messages/gm-label-1")) {
        const message = gmailMessage("gm-label-1");
        message.labelIds = ["Label_7"];
        return Response.json(message);
      }
      throw new Error(`unexpected url ${url}`);
    });

    const summary = await syncEmailConnection({
      userId,
      connectionId: connection.id,
      db: prisma,
    });

    expect(summary).toMatchObject({ fetched: 1, proposalsCreated: 1, errors: 0 });
    expect(calls.length).toBeGreaterThan(0);
    const scan = await prisma.emailMessageScan.findFirstOrThrow({
      where: { connectionId: connection.id, providerMessageId: "gm-label-1" },
    });
    expect(scan.folderKey).toBe("Label_7");
    const state = await prisma.emailSyncState.findUniqueOrThrow({
      where: { connectionId_folderKey: { connectionId: connection.id, folderKey: "Label_7" } },
    });
    expect(JSON.parse(state.cursorJson ?? "null")).toEqual({ kind: "history", startHistoryId: "8000" });
    expect(await prisma.emailSyncState.count({ where: { connectionId: connection.id } })).toBe(1);
    const reloaded = await prisma.emailConnection.findUniqueOrThrow({ where: { id: connection.id } });
    expect(reloaded.nextAutoRefreshAt).not.toBeNull();
    expect(reloaded.nextAutoRefreshAt!.getTime()).toBeGreaterThan(Date.now() + 25 * 60_000);
  });
});
