// @vitest-environment node
/**
 * EXT-EMAIL S4 focused contracts: controlled folder validation, redacted
 * diagnostics, idempotent bulk dismissal, explicit progress-stage mapping,
 * and automatic-refresh jitter bounds.
 */
import fs from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { AB_ROLLOUT_SCOPE_ENV, AB_RUNTIME_FEATURE_ENV, activateFreshAbNative } from "@/lib/career";
import { confirmEmailIntakeProposal, dismissEmailIntakeProposals } from "@/lib/extensions/email/confirm";
import { exportEmailDiagnostics } from "@/lib/extensions/email/diagnostics";
import { fetchNeteaseMessages } from "@/lib/extensions/email/neteaseImap";
import { createIntakeProposal } from "@/lib/extensions/email/proposal";
import { updateEmailFolderSelection } from "@/lib/extensions/email/service";
import { sealCredential } from "@/lib/extensions/email/store";
import { hashContent } from "@/lib/extensions/email/sanitize";
import {
  EMAIL_AUTO_REFRESH_POLICY,
  EMAIL_ERROR,
  EmailError,
  canonicalizeEmailFolderSelection,
  emailAutoRefreshDelayMs,
  type EmailExtraction,
  type NormalizedMailItem,
} from "@/lib/extensions/email/types";
import { resetDisposableDb, seedAccount } from "../helpers/backupTestDb";

const ctx = await vi.hoisted(async () => {
  const helpers = await import("../helpers/backupTestDb");
  const { url, dir } = helpers.makeTestDbUrl();
  helpers.pushSchema(url);
  return { url, dir };
});

const imapMock = vi.hoisted(() => ({
  opened: [] as Array<{ path: string; readOnly?: boolean }>,
  fetchedBodies: [] as number[],
}));

vi.mock("imapflow", () => ({
  ImapFlow: class {
    async connect(): Promise<void> {}
    async mailboxOpen(path: string, options: { readOnly?: boolean }) {
      imapMock.opened.push({ path, readOnly: options.readOnly });
      return { uidValidity: 11, uidNext: 5 };
    }
    async search(): Promise<number[]> {
      return [1, 2, 3, 4];
    }
    async list() {
      return [
        { path: "INBOX", delimiter: "/", listed: true, flags: new Set<string>(), specialUse: "\\Inbox" },
        { path: "Jobs", delimiter: "/", listed: true, flags: new Set<string>(), specialUse: null },
        { path: "Spam", delimiter: "/", listed: true, flags: new Set<string>(), specialUse: "\\Junk" },
      ];
    }
    async fetchOne(uid: number, query: { envelope?: boolean; source?: boolean }) {
      if (query.envelope) {
        return {
          envelope: {
            subject: "招聘进度更新",
            from: [{ address: "hr@example.com" }],
            date: "2026-12-03T02:00:00.000Z",
          },
          size: 300,
        };
      }
      imapMock.fetchedBodies.push(uid);
      return {
        source: Buffer.from(
          "Subject: 招聘进度更新\r\nFrom: hr@example.com\r\nDate: Thu, 03 Dec 2026 02:00:00 +0000\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n您的简历筛选已通过。",
          "utf8",
        ),
      };
    }
    async logout(): Promise<void> {}
  },
}));

vi.mock("@/lib/db", async () => {
  const { PrismaClient } = await import("@prisma/client");
  return { default: new PrismaClient({ datasources: { db: { url: ctx.url } } }) };
});
vi.mock("@/lib/scheduler", () => ({ syncSchedulerState: vi.fn() }));

const prisma = new PrismaClient({ datasources: { db: { url: ctx.url } } });

afterAll(async () => {
  await prisma.$disconnect();
  try { fs.rmSync(ctx.dir, { recursive: true, force: true }); } catch {}
});

beforeEach(async () => {
  process.env[AB_RUNTIME_FEATURE_ENV] = "true";
  process.env[AB_ROLLOUT_SCOPE_ENV] = "full";
  imapMock.opened.length = 0;
  imapMock.fetchedBodies.length = 0;
  await resetDisposableDb(prisma);
  await activateFreshAbNative(prisma);
});

function item(overrides: Partial<NormalizedMailItem> = {}): NormalizedMailItem {
  const subject = overrides.subject ?? "招聘进度更新";
  const fromAddress = overrides.fromAddress ?? "hr@example.com";
  const receivedAt = overrides.receivedAt ?? new Date("2026-12-03T02:00:00.000Z");
  const textSnippet = overrides.textSnippet ?? "您的简历筛选已通过。";
  return {
    providerMessageId: overrides.providerMessageId ?? randomUUID(),
    folderKey: "INBOX",
    subject,
    fromAddress,
    receivedAt,
    textSnippet,
    contentHash: hashContent({ subject, fromAddress, receivedAt, text: textSnippet }),
  };
}

function extraction(overrides: Partial<EmailExtraction> = {}): EmailExtraction {
  return {
    isRecruitmentRelated: true,
    kind: "PROGRESS_UPDATE",
    confidence: 88,
    companyName: "星澜智算",
    jobTitle: "后端工程师",
    eventTime: null,
    location: null,
    meetingLink: null,
    sourceUrl: null,
    deadline: null,
    summary: "招聘进度更新。",
    supersedes: false,
    ...overrides,
  };
}

describe("EXT-EMAIL S4 folder selection policy", () => {
  const available = [
    { key: "INBOX", displayName: "INBOX", selectable: true, isSystem: true, isSpam: false, isTrash: false },
    { key: "SPAM", displayName: "Spam", selectable: true, isSystem: true, isSpam: true, isTrash: false },
    { key: "folder-a", displayName: "Jobs", selectable: true, isSystem: false, isSpam: false, isTrash: false },
  ];

  it("accepts only live provider-validated keys and deduplicates explicit spam opt-in", () => {
    expect(canonicalizeEmailFolderSelection({ folderKeys: ["INBOX", "folder-a", "folder-a", "SPAM"], available }))
      .toEqual(["INBOX", "folder-a", "SPAM"]);
    expect(() => canonicalizeEmailFolderSelection({ folderKeys: ["../../etc", "INBOX"], available }))
      .toThrowError(expect.objectContaining({ code: EMAIL_ERROR.FOLDER_SELECTION_INVALID }));
    expect(() => canonicalizeEmailFolderSelection({ folderKeys: [], available }))
      .toThrowError(expect.objectContaining({ code: EMAIL_ERROR.FOLDER_SELECTION_INVALID }));
  });

  it("bounds automatic refresh jitter to the frozen 30–60 minute window", () => {
    expect(emailAutoRefreshDelayMs(() => 0)).toBe(EMAIL_AUTO_REFRESH_POLICY.MIN_DELAY_MS);
    expect(emailAutoRefreshDelayMs(() => 0.999999)).toBeLessThanOrEqual(EMAIL_AUTO_REFRESH_POLICY.MAX_DELAY_MS);
    expect(emailAutoRefreshDelayMs(() => 0.999999)).toBeGreaterThanOrEqual(EMAIL_AUTO_REFRESH_POLICY.MIN_DELAY_MS);
  });

  it("opens NetEase folders read-only and honors the caller's remaining round budget", async () => {
    const result = await fetchNeteaseMessages(
      {
        v: 1,
        kind: "NETEASE_AUTH_CODE",
        authCode: "test-authorization-code",
        host: "imap.163.com",
        port: 993,
      },
      "seeker@163.com",
      null,
      "Jobs",
      2,
    );

    expect(imapMock.opened).toEqual([{ path: "Jobs", readOnly: true }]);
    expect(result.processedRefs).toBe(2);
    expect(result.truncated).toBe(true);
    expect(result.items).toHaveLength(2);
    expect(result.items.every((item) => item.folderKey === "Jobs")).toBe(true);
    expect(imapMock.fetchedBodies).toEqual([1, 2]);
  });

  it("persists only live-validated selections, bumps revision, and deletes removed folder cursors", async () => {
    const userId = await seedAccount(prisma, `folder-save-${randomUUID()}@x.com`);
    const bundle = {
      v: 1,
      kind: "NETEASE_AUTH_CODE",
      authCode: "synthetic-authorization-code",
      host: "imap.163.com",
      port: 993,
    } as const;
    process.env.ENCRYPTION_KEY = "ext-email-s4-folder-test";
    const sealed = await sealCredential(bundle);
    const connection = await prisma.emailConnection.create({
      data: {
        userId,
        provider: "NETEASE",
        accountEmail: "seeker@163.com",
        status: "CONNECTED",
        revision: 4,
        encryptedCredential: sealed.encryptedCredential,
        credentialIv: sealed.credentialIv,
        folderSelectionJson: JSON.stringify(["INBOX", "Jobs"]),
      },
    });
    for (const folderKey of ["INBOX", "Jobs"]) {
      await prisma.emailSyncState.create({
        data: { userId, connectionId: connection.id, folderKey, cursorJson: `cursor-${folderKey}` },
      });
    }

    const state = await updateEmailFolderSelection({
      userId,
      connectionId: connection.id,
      folderKeys: ["INBOX"],
      db: prisma,
    });

    expect(state.connections[0]?.folderSelection).toEqual(["INBOX"]);
    const reloaded = await prisma.emailConnection.findUniqueOrThrow({ where: { id: connection.id } });
    expect(reloaded.revision).toBe(5);
    expect(JSON.parse(reloaded.folderSelectionJson)).toEqual(["INBOX"]);
    const remainingStates = await prisma.emailSyncState.findMany({ where: { connectionId: connection.id } });
    expect(remainingStates.map((row) => row.folderKey)).toEqual(["INBOX"]);

    await expect(updateEmailFolderSelection({
      userId,
      connectionId: connection.id,
      folderKeys: ["../../etc"],
      db: prisma,
    })).rejects.toMatchObject({ code: EMAIL_ERROR.FOLDER_SELECTION_INVALID });
    const afterInvalid = await prisma.emailConnection.findUniqueOrThrow({ where: { id: connection.id } });
    expect(afterInvalid.revision).toBe(5);
    expect(JSON.parse(afterInvalid.folderSelectionJson)).toEqual(["INBOX"]);
  });
});

describe("EXT-EMAIL S4 diagnostics export", () => {
  it("contains operational metadata but zero content, credential, cursor or raw account identifiers", async () => {
    const userId = await seedAccount(prisma, `diag-${randomUUID()}@x.com`);
    const accountEmail = "secret.seeker@163.com";
    const connection = await prisma.emailConnection.create({
      data: {
        userId,
        provider: "NETEASE",
        accountEmail,
        status: "CONNECTED",
        encryptedCredential: "cipher-secret-material",
        credentialIv: "iv-secret-material",
      },
    });
    await prisma.emailSyncState.create({
      data: {
        userId,
        connectionId: connection.id,
        folderKey: "INBOX",
        cursorJson: "secret-delta-link-or-imap-cursor",
        failureCount: 2,
      },
    });
    await prisma.emailMessageScan.create({
      data: {
        userId,
        connectionId: connection.id,
        providerMessageId: "raw-provider-message-id",
        folderKey: "INBOX",
        subject: " highly sensitive subject ",
        fromAddress: "sender@example.com",
        receivedAt: new Date(),
        contentHash: "hash",
        scanStatus: "PROPOSED",
      },
    });

    const exported = await exportEmailDiagnostics({ userId, db: prisma });
    const serialized = JSON.stringify(exported);
    expect(exported.connections).toHaveLength(1);
    expect(exported.connections[0].syncStates[0].hasCursor).toBe(true);
    expect(exported.connections[0].scanCounts.PROPOSED).toBe(1);
    const unsaltedAccountHash = createHash("sha256").update(accountEmail).digest("hex").slice(0, 16);
    expect(exported.connections[0].accountRef).not.toBe(unsaltedAccountHash);
    for (const forbidden of [
      accountEmail,
      "cipher-secret-material",
      "iv-secret-material",
      "secret-delta-link-or-imap-cursor",
      "highly sensitive subject",
      "sender@example.com",
      "raw-provider-message-id",
      connection.id,
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
  });
});

describe("EXT-EMAIL S4 proposal decisions", () => {
  it("bulk dismisses only pending rows and is idempotent", async () => {
    const userId = await seedAccount(prisma, `bulk-${randomUUID()}@x.com`);
    const ids: string[] = [];
    for (let index = 0; index < 3; index++) {
      const proposal = await createIntakeProposal({
        userId,
        provider: "NETEASE",
        accountEmail: "seeker@163.com",
        item: item({ providerMessageId: `bulk-${index}` }),
        extraction: extraction(),
        matches: [],
        db: prisma,
      });
      ids.push(proposal.proposalId);
    }
    await prisma.emailIntakeProposal.update({
      where: { id: ids[2] },
      data: { status: "DISMISSED", decidedAt: new Date() },
    });

    const first = await dismissEmailIntakeProposals({ userId, proposalIds: ids, db: prisma });
    expect(first.dismissedCount).toBe(2);
    const second = await dismissEmailIntakeProposals({ userId, proposalIds: ids, db: prisma });
    expect(second.dismissedCount).toBe(0);
    const rows = await prisma.emailIntakeProposal.findMany({ where: { userId } });
    expect(rows.every((row) => row.status === "DISMISSED")).toBe(true);
  });

  it("maps a confirmed progress update to the explicitly selected process stage", async () => {
    const userId = await seedAccount(prisma, `progress-${randomUUID()}@x.com`);
    const proposal = await createIntakeProposal({
      userId,
      provider: "NETEASE",
      accountEmail: "seeker@163.com",
      item: item(),
      extraction: extraction(),
      matches: [],
      db: prisma,
    });

    const result = await confirmEmailIntakeProposal({
      userId,
      proposalId: proposal.proposalId,
      confirm: { createDraft: true, progressStage: "RESUME_SCREENING" },
      db: prisma,
    });
    const step = await prisma.applicationProcessStep.findUniqueOrThrow({
      where: { id: result.stepId! },
    });
    expect(step.category).toBe("SCREENING");
    expect(step.label).toBe("Resume screening");

    await expect(confirmEmailIntakeProposal({
      userId,
      proposalId: proposal.proposalId,
      confirm: { createDraft: true, progressStage: "RESUME_SCREENING" },
      db: prisma,
    })).resolves.toMatchObject({ replayed: true });
  });

  it("rejects an invalid explicit progress mapping before any write", async () => {
    const userId = await seedAccount(prisma, `bad-progress-${randomUUID()}@x.com`);
    const proposal = await createIntakeProposal({
      userId,
      provider: "NETEASE",
      accountEmail: "seeker@163.com",
      item: item(),
      extraction: extraction(),
      matches: [],
      db: prisma,
    });
    await expect(confirmEmailIntakeProposal({
      userId,
      proposalId: proposal.proposalId,
      confirm: { createDraft: true, progressStage: "HACK" as never },
      db: prisma,
    })).rejects.toBeInstanceOf(EmailError);
    expect(await prisma.jobOpportunity.count({ where: { userId } })).toBe(0);
  });
});
