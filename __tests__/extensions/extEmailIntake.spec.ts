// @vitest-environment node
/**
 * EXT-EMAIL S1 unit & isolated-SQLite contract tests:
 * - untrusted HTML/bidi/control sanitization & deterministic content hashing
 * - deterministic recruitment prefilter (positive signals + header-only negatives)
 * - proposal dedupe key stability and re-scan idempotency (including dismissed rows)
 * - transactional confirm write path, replay guard, archived-job rejection, and dismiss idempotency
 */
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import {
  AB_ROLLOUT_SCOPE_ENV,
  AB_RUNTIME_FEATURE_ENV,
  activateFreshAbNative,
} from "@/lib/career";
import {
  bodyTextForModel,
  hashContent,
  htmlToText,
  sanitizeSubject,
  sanitizeUntrustedText,
} from "@/lib/extensions/email/sanitize";
import { isRecruitmentCandidate } from "@/lib/extensions/email/classify";
import {
  buildDedupeKey,
  createIntakeProposal,
  listPendingProposals,
} from "@/lib/extensions/email/proposal";
import {
  confirmEmailIntakeProposal,
  dismissEmailIntakeProposal,
} from "@/lib/extensions/email/confirm";
import {
  EMAIL_ERROR,
  EMAIL_PROPOSAL_STATUS,
  EmailError,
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

vi.mock("@/lib/db", async () => {
  const { PrismaClient } = await import("@prisma/client");
  return {
    default: new PrismaClient({ datasources: { db: { url: ctx.url } } }),
  };
});
vi.mock("@/lib/scheduler", () => ({ syncSchedulerState: vi.fn() }));

const prisma = new PrismaClient({ datasources: { db: { url: ctx.url } } });

afterAll(async () => {
  await prisma.$disconnect();
  try {
    fs.rmSync(ctx.dir, { recursive: true, force: true });
  } catch {
    // Windows temp-dir cleanup flake
  }
});

beforeEach(async () => {
  process.env[AB_RUNTIME_FEATURE_ENV] = "true";
  process.env[AB_ROLLOUT_SCOPE_ENV] = "full";
  await resetDisposableDb(prisma);
  await activateFreshAbNative(prisma);
});

function sampleItem(overrides: Partial<NormalizedMailItem> = {}): NormalizedMailItem {
  const receivedAt = overrides.receivedAt ?? new Date("2026-12-03T02:00:00.000Z");
  const subject = overrides.subject ?? "【星澜智算】后端工程师一面邀请";
  const fromAddress = overrides.fromAddress ?? "hr@xinglan.example.com";
  const textSnippet = overrides.textSnippet ?? "您好，诚邀您参加后端工程师一面，时间 2026-12-10 14:00。";
  return {
    providerMessageId: overrides.providerMessageId ?? "uid-101",
    folderKey: overrides.folderKey ?? "INBOX",
    subject,
    fromAddress,
    receivedAt,
    textSnippet,
    contentHash:
      overrides.contentHash ??
      hashContent({ subject, fromAddress, receivedAt, text: textSnippet }),
  };
}

function sampleExtraction(overrides: Partial<EmailExtraction> = {}): EmailExtraction {
  return {
    isRecruitmentRelated: true,
    kind: "INTERVIEW_INVITE",
    confidence: 92,
    companyName: "星澜智算",
    jobTitle: "后端工程师",
    eventTime: "2026-12-10T06:00:00.000Z",
    location: "线上腾讯会议",
    meetingLink: "https://meeting.example.com/123",
    sourceUrl: null,
    deadline: null,
    summary: "星澜智算邀请参加后端工程师一面。",
    supersedes: false,
    ...overrides,
  };
}

describe("EXT-EMAIL sanitize", () => {
  it("strips scripts, styles, tags and decodes entities from HTML", () => {
    const raw =
      "<style>body{color:red}</style><script>alert(1)</script><p>Hello &amp; welcome<br/>Interview &lt;Round 1&gt;</p>";
    const plain = htmlToText(raw);
    expect(plain).not.toContain("alert(1)");
    expect(plain).not.toContain("color:red");
    expect(plain).toContain("Hello & welcome");
    expect(plain).toContain("Interview <Round 1>");
  });

  it("removes control, zero-width and bidi-override characters and enforces cap", () => {
    const bidi = String.fromCharCode(0x202e);
    const zwsp = String.fromCharCode(0x200b);
    const nul = String.fromCharCode(0x00);
    const bom = String.fromCharCode(0xfeff);
    const cleaned = sanitizeUntrustedText(`${bom}HR${zwsp}${bidi}面试${nul}邀请   \r\n\r\n\r\n详情`, 12);
    expect(cleaned).not.toContain(bidi);
    expect(cleaned).not.toContain(zwsp);
    expect(cleaned).not.toContain(nul);
    expect(cleaned).toContain("HR面试邀请");

    const capped = sanitizeUntrustedText("a".repeat(25), 10);
    expect(capped).toBe(`${"a".repeat(10)}\n[...truncated]`);

    const modelCapped = bodyTextForModel("x".repeat(9000));
    expect(modelCapped.endsWith("\n[...truncated]")).toBe(true);
    expect(modelCapped.length).toBeLessThan(8050);
  });

  it("collapses subject lines to single line and returns null for blank input", () => {
    expect(sanitizeSubject("  一面邀请 \n 请确认  ")).toBe("一面邀请 请确认");
    expect(sanitizeSubject("   \t\n  ")).toBeNull();
    expect(sanitizeSubject(null)).toBeNull();
  });
});

describe("EXT-EMAIL prefilter", () => {
  it("accepts Chinese and English recruitment emails and skips unrelated noise", () => {
    expect(
      isRecruitmentCandidate({
        subject: "【星澜智算】面试邀请",
        fromAddress: "hr@example.com",
        textSnippet: "请于周四参加技术面",
      }),
    ).toBe(true);
    expect(
      isRecruitmentCandidate({
        subject: "Next steps for your Software Engineer interview",
        fromAddress: "recruiting@acme.example.com",
        textSnippet: "We would like to invite you.",
      }),
    ).toBe(true);
    expect(
      isRecruitmentCandidate({
        subject: "本周社区动态分享",
        fromAddress: "digest@blog.example.com",
        textSnippet: "今天天气不错，一起来看看周末摄影活动。",
      }),
    ).toBe(false);
  });

  it("rejects header negative signals but does not let body-only unsubscribe kill genuine invites", () => {
    expect(
      isRecruitmentCandidate({
        subject: "【优惠退订】招聘季会员折扣",
        fromAddress: "promo@ads.example.com",
        textSnippet: "高薪职位推荐",
      }),
    ).toBe(false);
    expect(
      isRecruitmentCandidate({
        subject: "面试安排通知",
        fromAddress: "hr@company.example.com",
        textSnippet: "请准时参加一面。\n如需退订系统通知请点击 unsubscribe。",
      }),
    ).toBe(true);
  });
});

describe("EXT-EMAIL proposal dedupe & confirm persistence", () => {
  it("deduplicates identical rescans even after dismissal and mints a new key when content changes", async () => {
    const userId = await seedAccount(prisma, `em-dedupe-${randomUUID()}@x.com`);
    const item = sampleItem();
    const extraction = sampleExtraction();

    const first = await createIntakeProposal({
      userId,
      provider: "NETEASE",
      accountEmail: "Seeker@163.com",
      item,
      extraction,
      matches: [],
      db: prisma,
    });
    expect(first.created).toBe(true);

    const dismissed = await dismissEmailIntakeProposal({
      userId,
      proposalId: first.proposalId,
      db: prisma,
    });
    expect(dismissed).toEqual({ dismissed: true });

    // Dismissing again is an idempotent no-op.
    const dismissedAgain = await dismissEmailIntakeProposal({
      userId,
      proposalId: first.proposalId,
      db: prisma,
    });
    expect(dismissedAgain).toEqual({ dismissed: false });

    // Re-scanning the exact same unchanged message must not resurrect a dismissed proposal.
    const rescan = await createIntakeProposal({
      userId,
      provider: "NETEASE",
      accountEmail: "seeker@163.com",
      item,
      extraction,
      matches: [],
      db: prisma,
    });
    expect(rescan).toEqual({ proposalId: first.proposalId, created: false });
    expect(await listPendingProposals(userId, prisma)).toHaveLength(0);

    // Changed content produces a distinct dedupeKey and a fresh proposal.
    const updatedItem = sampleItem({ textSnippet: "面试改期至 2026-12-11 15:00" });
    expect(
      buildDedupeKey({ provider: "NETEASE", accountEmail: "seeker@163.com", extraction, item }),
    ).not.toBe(
      buildDedupeKey({
        provider: "NETEASE",
        accountEmail: "seeker@163.com",
        extraction,
        item: updatedItem,
      }),
    );
    const second = await createIntakeProposal({
      userId,
      provider: "NETEASE",
      accountEmail: "seeker@163.com",
      item: updatedItem,
      extraction: sampleExtraction({ kind: "RESCHEDULE", supersedes: true }),
      matches: [],
      db: prisma,
    });
    expect(second.created).toBe(true);
    expect(second.proposalId).not.toBe(first.proposalId);
  });

  it("confirms a proposal into a draft opportunity + process step and replays idempotently", async () => {
    const userId = await seedAccount(prisma, `em-confirm-${randomUUID()}@x.com`);
    const createdProposal = await createIntakeProposal({
      userId,
      provider: "NETEASE",
      accountEmail: "seeker@163.com",
      item: sampleItem(),
      extraction: sampleExtraction(),
      matches: [],
      db: prisma,
    });

    const first = await confirmEmailIntakeProposal({
      userId,
      proposalId: createdProposal.proposalId,
      confirm: { createDraft: true },
      db: prisma,
    });
    expect(first.replayed).toBe(false);
    expect(first.createdOpportunity).toBe(true);
    expect(first.stepCreated).toBe(true);
    expect(first.stepId).toBeTruthy();

    const storedProposal = await prisma.emailIntakeProposal.findUniqueOrThrow({
      where: { id: createdProposal.proposalId },
    });
    expect(storedProposal.status).toBe(EMAIL_PROPOSAL_STATUS.CONFIRMED);

    // Second confirm replays verbatim without creating duplicate jobs or steps.
    const replay = await confirmEmailIntakeProposal({
      userId,
      proposalId: createdProposal.proposalId,
      confirm: { createDraft: true },
      db: prisma,
    });
    expect(replay).toEqual({ ...first, replayed: true });

    const opportunities = await prisma.jobOpportunity.findMany({ where: { userId } });
    expect(opportunities).toHaveLength(1);
    expect(opportunities[0].id).toBe(first.jobOpportunityId);

    const steps = await prisma.applicationProcessStep.findMany({
      where: { applicationAttempt: { jobOpportunityId: first.jobOpportunityId } },
    });
    expect(steps).toHaveLength(1);
    expect(steps[0].id).toBe(first.stepId);
    expect(steps[0].category).toBe("INTERVIEW");
  });

  it("rejects confirming into an archived opportunity (D6) and refuses confirming a dismissed proposal", async () => {
    const userId = await seedAccount(prisma, `em-guard-${randomUUID()}@x.com`);
    const company = await prisma.company.create({
      data: { label: "旧公司", value: `old-co-${randomUUID()}`, createdBy: userId },
    });
    const archivedJob = await prisma.jobOpportunity.create({
      data: {
        userId,
        companyId: company.id,
        title: "已归档职位",
        status: "ARCHIVED",
        archivedAt: new Date("2026-12-01T00:00:00.000Z"),
      },
    });
    const proposal = await createIntakeProposal({
      userId,
      provider: "NETEASE",
      accountEmail: "seeker@163.com",
      item: sampleItem(),
      extraction: sampleExtraction(),
      matches: [],
      db: prisma,
    });

    await expect(
      confirmEmailIntakeProposal({
        userId,
        proposalId: proposal.proposalId,
        confirm: { jobOpportunityId: archivedJob.id, createDraft: false },
        db: prisma,
      }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof EmailError && err.code === EMAIL_ERROR.CONFIRM_INVALID,
    );

    await dismissEmailIntakeProposal({ userId, proposalId: proposal.proposalId, db: prisma });

    await expect(
      confirmEmailIntakeProposal({
        userId,
        proposalId: proposal.proposalId,
        confirm: { createDraft: true },
        db: prisma,
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof EmailError && err.code === EMAIL_ERROR.PROPOSAL_ALREADY_RESOLVED,
    );
  });
});
