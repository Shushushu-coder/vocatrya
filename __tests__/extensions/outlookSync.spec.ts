// @vitest-environment node
/**
 * EXT-EMAIL S2 Outlook sync integration over isolated SQLite. Microsoft and
 * token-endpoint traffic are synthetic; extraction is mocked at the existing
 * classify boundary, so these tests never call Microsoft or a real AI model.
 */
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { extractRecruitmentFacts } from "@/lib/extensions/email/classify";
import { setOutlookGraphFetch } from "@/lib/extensions/email/outlook";
import {
  OUTLOOK_OAUTH_SCOPES,
  setOutlookOAuthFetch,
} from "@/lib/extensions/email/outlookOAuth";
import { disconnectEmailConnection } from "@/lib/extensions/email/service";
import { sealCredential } from "@/lib/extensions/email/store";
import { syncEmailConnection } from "@/lib/extensions/email/sync";
import {
  EMAIL_ERROR,
  type EmailExtraction,
} from "@/lib/extensions/email/types";
import { resetDisposableDb, seedAccount } from "../helpers/backupTestDb";

process.env.ENCRYPTION_KEY = "isolated-outlook-sync-test";
process.env.VOCATRYA_OUTLOOK_CLIENT_ID =
  "11111111-2222-4333-8444-555555555555";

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
const DELTA_BASE =
  "https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta";

function deltaLink(token: string): string {
  return `${DELTA_BASE}?$deltatoken=${token}`;
}

function graphMessage(id: string, body = "您好，诚邀您参加后端工程师一面。") {
  return {
    id,
    subject: "【星澜智算】后端工程师一面邀请",
    from: {
      emailAddress: { address: "hr@xinglan.example.com", name: "星澜 HR" },
    },
    receivedDateTime: "2026-12-03T02:00:00.000Z",
    body: { contentType: "html", content: `<p>${body}</p>` },
    hasAttachments: false,
    internetMessageId: `<${id}@mail.example>`,
    conversationId: `thread-${id}`,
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

type GraphCall = { url: string; method: string; authorization: string | null };

function installGraphFetch(
  handler: (url: string) => Response | Promise<Response>,
): GraphCall[] {
  const calls: GraphCall[] = [];
  setOutlookGraphFetch(async (input, init) => {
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

async function createConnection(
  userId: string,
  options: { expired?: boolean } = {},
) {
  const sealed = await sealCredential({
    v: 1,
    kind: "MICROSOFT_OAUTH",
    accessToken: options.expired ? "expired-access" : "valid-access",
    refreshToken: "refresh-token",
    expiresAt: Date.now() + (options.expired ? -1000 : 3_600_000),
    scope: OUTLOOK_OAUTH_SCOPES,
    clientId: process.env.VOCATRYA_OUTLOOK_CLIENT_ID!,
  });
  return prisma.emailConnection.create({
    data: {
      userId,
      provider: "OUTLOOK",
      accountEmail: "seeker@outlook.com",
      providerAccountId: "entra-user-1",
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

describe("Outlook delta sync integration", () => {
  it("scans, extracts, matches and creates a minimized proposal using only Graph GET calls", async () => {
    const userId = await seedAccount(prisma, `outlook-sync-${randomUUID()}@x.com`);
    const connection = await createConnection(userId);
    const calls = installGraphFetch(() =>
      Response.json({
        value: [graphMessage("graph-1", "正文原文绝不持久化 unique-body-marker")],
        "@odata.deltaLink": deltaLink("delta-1"),
      }),
    );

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
      providerMessageId: "graph-1",
      scanStatus: "PROPOSED",
      classification: "INTERVIEW_INVITE",
      fromDisplayName: "星澜 HR",
      threadKey: "thread-graph-1",
    });
    expect(scans[0].internetMessageIdHash).toMatch(/^[a-f0-9]{64}$/);

    const proposals = await prisma.emailIntakeProposal.findMany();
    expect(proposals).toHaveLength(1);
    expect(proposals[0].sourceJson).not.toContain("unique-body-marker");
    expect(proposals[0].extractionJson).not.toContain("unique-body-marker");
    expect(proposals[0].matchJson).not.toContain("unique-body-marker");

    const state = await prisma.emailSyncState.findUnique({
      where: { connectionId_folderKey: { connectionId: connection.id, folderKey: "INBOX" } },
    });
    expect(JSON.parse(state?.cursorJson ?? "null")).toEqual({
      kind: "deltaLink",
      url: deltaLink("delta-1"),
    });
    expect(state?.initialSyncCompletedAt).not.toBeNull();
  });

  it("skips unchanged terminal scans on the next delta round without repeat model spend", async () => {
    const userId = await seedAccount(prisma, `outlook-rescan-${randomUUID()}@x.com`);
    const connection = await createConnection(userId);
    installGraphFetch(() =>
      Response.json({
        value: [graphMessage("graph-repeat")],
        "@odata.deltaLink": deltaLink("delta-repeat"),
      }),
    );
    const first = await syncEmailConnection({ userId, connectionId: connection.id, db: prisma });
    expect(first.proposalsCreated).toBe(1);
    expect(extractMock).toHaveBeenCalledTimes(1);

    const second = await syncEmailConnection({ userId, connectionId: connection.id, db: prisma });
    expect(second).toMatchObject({
      fetched: 1,
      skippedUnchanged: 1,
      extracted: 0,
      proposalsCreated: 0,
    });
    expect(extractMock).toHaveBeenCalledTimes(1);
    expect(await prisma.emailIntakeProposal.count()).toBe(1);
  });

  it("re-extracts changed content once, then treats the committed hash as unchanged", async () => {
    const userId = await seedAccount(prisma, `outlook-change-${randomUUID()}@x.com`);
    const connection = await createConnection(userId);
    const bodies = ["第一版面试时间。", "第二版改期时间。", "第二版改期时间。"];
    let round = 0;
    installGraphFetch(() => {
      const body = bodies[Math.min(round, bodies.length - 1)];
      round++;
      return Response.json({
        value: [graphMessage("graph-change", body)],
        "@odata.deltaLink": deltaLink(`delta-change-${round}`),
      });
    });

    await syncEmailConnection({ userId, connectionId: connection.id, db: prisma });
    await syncEmailConnection({ userId, connectionId: connection.id, db: prisma });
    const third = await syncEmailConnection({ userId, connectionId: connection.id, db: prisma });

    expect(extractMock).toHaveBeenCalledTimes(2);
    expect(await prisma.emailIntakeProposal.count()).toBe(2);
    expect(third).toMatchObject({
      skippedUnchanged: 1,
      extracted: 0,
      proposalsCreated: 0,
    });
  });

  it("refreshes an expired token before delta sync and uses the rotated access token", async () => {
    const userId = await seedAccount(prisma, `outlook-refresh-${randomUUID()}@x.com`);
    const connection = await createConnection(userId, { expired: true });
    const tokenBodies: URLSearchParams[] = [];
    setOutlookOAuthFetch(async (_input, init) => {
      tokenBodies.push(new URLSearchParams(String(init?.body ?? "")));
      return Response.json({
        access_token: "rotated-access",
        refresh_token: "rotated-refresh",
        expires_in: 3600,
        scope: OUTLOOK_OAUTH_SCOPES,
      });
    });
    const calls = installGraphFetch(() =>
      Response.json({
        value: [graphMessage("graph-refresh")],
        "@odata.deltaLink": deltaLink("delta-refresh"),
      }),
    );

    const summary = await syncEmailConnection({ userId, connectionId: connection.id, db: prisma });

    expect(summary.fetched).toBe(1);
    expect(tokenBodies).toHaveLength(1);
    expect(tokenBodies[0].get("grant_type")).toBe("refresh_token");
    expect(tokenBodies[0].has("client_secret")).toBe(false);
    expect(calls.every((call) => call.method === "GET")).toBe(true);
    expect(calls[0].authorization).toBe("Bearer rotated-access");
    const reloaded = await prisma.emailConnection.findUnique({ where: { id: connection.id } });
    expect(reloaded?.revision).toBe(2);
    expect(reloaded?.status).toBe("CONNECTED");
  });

  it("maps a Graph 401 to REAUTH_REQUIRED and erases the token bundle", async () => {
    const userId = await seedAccount(prisma, `outlook-401-${randomUUID()}@x.com`);
    const connection = await createConnection(userId);
    installGraphFetch(() =>
      Response.json(
        { error: { code: "InvalidAuthenticationToken", message: "token revoked" } },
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
    const userId = await seedAccount(prisma, `outlook-reauth-race-${randomUUID()}@x.com`);
    const connection = await createConnection(userId);
    let releaseGraph!: () => void;
    let graphStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      graphStarted = resolve;
    });
    const waiting = new Promise<void>((resolve) => {
      releaseGraph = resolve;
    });
    installGraphFetch(async () => {
      graphStarted();
      await waiting;
      return Response.json({
        value: [graphMessage("graph-reauth-race")],
        "@odata.deltaLink": deltaLink("stale-round"),
      });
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
    releaseGraph();
    await rejection;

    expect(await prisma.emailMessageScan.count()).toBe(0);
    expect(await prisma.emailIntakeProposal.count()).toBe(0);
    expect(extractMock).not.toHaveBeenCalled();
  });

  it("does not recreate scan/cache rows when disconnect lands while the Graph response is in flight", async () => {
    const userId = await seedAccount(prisma, `outlook-disconnect-${randomUUID()}@x.com`);
    const connection = await createConnection(userId);
    let releaseGraph!: () => void;
    let graphStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      graphStarted = resolve;
    });
    const waiting = new Promise<void>((resolve) => {
      releaseGraph = resolve;
    });
    installGraphFetch(async () => {
      graphStarted();
      await waiting;
      return Response.json({
        value: [graphMessage("graph-in-flight")],
        "@odata.deltaLink": deltaLink("too-late"),
      });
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
    releaseGraph();
    await rejection;

    expect(await prisma.emailMessageScan.count()).toBe(0);
    expect(await prisma.emailIntakeProposal.count()).toBe(0);
    expect(await prisma.emailSyncState.count()).toBe(0);
    const reloaded = await prisma.emailConnection.findUnique({ where: { id: connection.id } });
    expect(reloaded?.status).toBe("DISCONNECTED");
    expect(reloaded?.encryptedCredential).toBeNull();
    expect(extractMock).not.toHaveBeenCalled();
  });

  it("does not wipe a newer reconnected revision when a stale Graph fetch fails with 401", async () => {
    const userId = await seedAccount(prisma, `outlook-stale-401-${randomUUID()}@x.com`);
    const connection = await createConnection(userId);
    let releaseGraph!: () => void;
    let graphStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      graphStarted = resolve;
    });
    const waiting = new Promise<void>((resolve) => {
      releaseGraph = resolve;
    });
    installGraphFetch(async () => {
      graphStarted();
      await waiting;
      return Response.json(
        { error: { code: "InvalidAuthenticationToken", message: "old token expired" } },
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
    releaseGraph();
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

  it("syncs an explicitly selected Outlook folder with its own cursor and folder metadata", async () => {
    const userId = await seedAccount(prisma, `outlook-folder-${randomUUID()}@x.com`);
    const connection = await createConnection(userId);
    const folderKey = "AAMkJobsFolder";
    const folderDeltaLink = `https://graph.microsoft.com/v1.0/me/mailFolders/${folderKey}/messages/delta?$deltatoken=jobs-1`;
    await prisma.emailConnection.update({
      where: { id: connection.id },
      data: { folderSelectionJson: JSON.stringify([folderKey]) },
    });
    const calls = installGraphFetch((url) => {
      const parsed = new URL(url);
      expect(parsed.pathname).toBe(`/v1.0/me/mailFolders/${folderKey}/messages/delta`);
      return Response.json({
        value: [graphMessage("graph-custom-folder")],
        "@odata.deltaLink": folderDeltaLink,
      });
    });

    const summary = await syncEmailConnection({
      userId,
      connectionId: connection.id,
      db: prisma,
    });

    expect(summary).toMatchObject({ fetched: 1, proposalsCreated: 1, errors: 0 });
    expect(calls.every((call) => call.method === "GET")).toBe(true);
    const scan = await prisma.emailMessageScan.findFirstOrThrow({
      where: { connectionId: connection.id, providerMessageId: "graph-custom-folder" },
    });
    expect(scan.folderKey).toBe(folderKey);
    const state = await prisma.emailSyncState.findUniqueOrThrow({
      where: { connectionId_folderKey: { connectionId: connection.id, folderKey } },
    });
    expect(JSON.parse(state.cursorJson ?? "null")).toEqual({ kind: "deltaLink", url: folderDeltaLink });
    expect(await prisma.emailSyncState.count({ where: { connectionId: connection.id } })).toBe(1);
  });
});
