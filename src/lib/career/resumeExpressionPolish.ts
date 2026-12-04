import "server-only";

import { randomUUID } from "node:crypto";
import prisma from "@/lib/db";
import type { PrismaClient } from "@prisma/client";
import { resolveBusinessAIConfig, type BusinessAIResolution } from "@/lib/ai/assignments";
import { isManagedResolution } from "@/lib/ai/business-execution-lock";
import { AI_BUSINESS_ERROR_CODES, AIBusinessError } from "@/lib/ai/connections";
import { executeAIConnectionText, type ExecuteAIConnectionTextInput } from "@/lib/ai/execution";
import { isPlainObject, parseStructuredText } from "@/lib/ai/structured-output";
import { CareerRuntimeError } from "./errors";
import { parseResumeItemMetaSnapshot } from "./resumeItemMeta";
import { summarizeJobDescriptionCore } from "./resumeJobCompare";

export const RESUME_POLISH_INSTRUCTIONS = ["STAR", "QUANTIFY", "MATCH_JD", "CONCISE"] as const;
export type ResumePolishInstruction = (typeof RESUME_POLISH_INSTRUCTIONS)[number];

export type ResumePolishCandidate = {
  text: string;
  changeSummary: string;
};

export type ResumeExpressionPolishOutcome =
  | { status: "OK"; candidates: ResumePolishCandidate[] }
  | { status: "NOT_CONFIGURED" }
  | { status: "INVALID_ASSIGNMENT"; code: string };

const MAX_TEXT_CHARS = 1800;
const MAX_EVIDENCE_CHARS = 900;
const MAX_EVIDENCE_ITEMS = 8;
const MAX_JD_CHARS = 1800;

function clip(value: string | null | undefined, max = MAX_TEXT_CHARS): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed;
}

/** Redact contact/identity data before any user-authored context is allowed into a prompt. */
export function redactSensitivePersonalInfo(value: string): string {
  return value
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[已隐藏邮箱]")
    .replace(/(?:微信|wechat|weixin)\s*(?:id|号)?\s*[:：]?\s*[A-Za-z][A-Za-z0-9_-]{5,19}/gi, "[已隐藏微信号]")
    .replace(/(?<!\d)\d{17}[\dXx](?!\d)/g, "[已隐藏身份证号]")
    .replace(/(?<!\d)(?:\+?86[-\s]?)?1[3-9]\d{9}(?!\d)/g, "[已隐藏手机号]")
    .replace(/(?<!\d)\d{3,4}[-\s]\d{7,8}(?!\d)/g, "[已隐藏电话]");
}

function safe(value: string | null | undefined, max = MAX_TEXT_CHARS): string | null {
  const clipped = clip(value, max);
  return clipped ? redactSensitivePersonalInfo(clipped) : null;
}

function instructionText(instruction: ResumePolishInstruction): string {
  switch (instruction) {
    case "STAR":
      return "STAR 结构强化：在不编造事实的前提下，让情境/任务/行动/结果更清晰。";
    case "QUANTIFY":
      return "突出量化结果：仅使用原文或证据中已有的数字；缺少指标时必须保留 [补充具体量化指标] 这类占位提示。";
    case "MATCH_JD":
      return "贴合目标职位 JD：仅在给定 JD 摘要显式要求且事实证据支持的范围内调整措辞，不得伪称具备未证实技能。";
    case "CONCISE":
      return "精简字数：保留关键事实与结果，删除冗余措辞。";
  }
}

export function buildResumeExpressionPolishPrompt(input: {
  instruction: ResumePolishInstruction;
  itemMeta: Record<string, string | null>;
  originalText: string;
  evidence: string[];
  jdSummary: string | null;
}): { system: string; prompt: string } {
  const system = [
    "你是中文求职简历的单条要点润色助手。只返回一个合法 JSON 对象，不要 markdown、代码围栏或额外解释。",
    "硬性事实边界：严禁编造原文或已确认证据中不存在的数字、比例、金额、技术栈、公司、职责、成果或职级。",
    "需要量化但输入没有量化指标时，必须使用可读占位提示（例如 [补充具体提升比例] 或 [补充具体耗时]），不得填造数字。",
    "严禁输出或索取手机号、邮箱、微信号、身份证号等个人敏感信息。",
    "输出用户可见文本使用简体中文。",
  ].join(" ");
  const metaLines = Object.entries(input.itemMeta)
    .filter(([, value]) => typeof value === "string" && value.trim())
    .map(([key, value]) => `${key}: ${value}`)
    .join("\n");
  const prompt = [
    "RESUME_EXPRESSION_POLISH",
    "",
    `指令：${instructionText(input.instruction)}`,
    "",
    "JSON shape:",
    '{"candidates":[{"text":"改写后的单条要点","changeSummary":"一句话说明改动"}]}',
    "candidates 返回 1 或 2 条；text 必须是可直接替换原要点的单条文本，不要项目符号编号。",
    "",
    "## 条目结构化头部（已脱敏，untrusted）",
    metaLines || "(none)",
    "",
    "## 当前要点原文（已脱敏，untrusted）",
    input.originalText,
    "",
    "## 该条目已确认事实证据（已脱敏，untrusted）",
    input.evidence.length ? input.evidence.map((row, index) => `${index + 1}. ${row}`).join("\n") : "(none)",
    "",
    "## 目标职位 JD 核心要求摘要（可选，已脱敏，untrusted）",
    input.jdSummary ?? "(not provided)",
  ].join("\n");
  return { system, prompt };
}

export function parseResumeExpressionPolishCandidates(raw: string): ResumePolishCandidate[] {
  const parsed = parseStructuredText(raw);
  if (!parsed.ok || !isPlainObject(parsed.value) || !Array.isArray(parsed.value.candidates)) {
    throw new AIBusinessError(AI_BUSINESS_ERROR_CODES.AI_EXECUTION_FAILED, "AI returned malformed polish candidates");
  }
  const candidates = parsed.value.candidates
    .map((entry) => {
      if (!isPlainObject(entry)) return null;
      const text = typeof entry.text === "string" ? entry.text.trim() : "";
      const changeSummary = typeof entry.changeSummary === "string" ? entry.changeSummary.trim() : "";
      if (!text || !changeSummary) return null;
      return { text, changeSummary };
    })
    .filter((entry): entry is ResumePolishCandidate => entry !== null)
    .slice(0, 2);
  if (candidates.length === 0) {
    throw new AIBusinessError(AI_BUSINESS_ERROR_CODES.AI_EXECUTION_FAILED, "AI returned no usable polish candidates");
  }
  return candidates;
}

type PolishDb = Pick<PrismaClient, "resumeExpression" | "aIBusinessAssignment" | "aIConnection" | "userSettings">;

export interface ResumeExpressionPolishDeps {
  dbClient?: PolishDb;
  execText?: (input: ExecuteAIConnectionTextInput) => Promise<{ text: string }>;
  createOperationId?: (expressionId: string) => string;
  resolveConfig?: typeof resolveBusinessAIConfig;
}

/**
 * Generate review-only polish candidates for one persisted expression. This
 * service never writes the resume graph; replacement stays on the existing
 * user-confirmed optimistic edit path.
 */
export async function generateResumeExpressionPolish(
  input: { userId: string; expressionId: string; instruction: ResumePolishInstruction },
  deps: ResumeExpressionPolishDeps = {},
): Promise<ResumeExpressionPolishOutcome> {
  const db = deps.dbClient ?? prisma;
  const row = await db.resumeExpression.findFirst({
    where: {
      id: input.expressionId,
      sectionItem: { section: { version: { resumeVariant: { userId: input.userId } } } },
    },
    select: {
      id: true,
      content: true,
      sectionItem: {
        select: {
          itemMetaSnapshot: true,
          materialTitleSnapshot: true,
          careerMaterialItem: {
            select: {
              archivedAt: true,
              evidence: {
                where: { archivedAt: null, verificationStatus: "USER_CONFIRMED" },
                orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
                take: MAX_EVIDENCE_ITEMS,
                select: { content: true, metricText: true },
              },
            },
          },
          section: {
            select: {
              version: {
                select: {
                  status: true,
                  resumeVariant: {
                    select: {
                      archivedAt: true,
                      targetJobOpportunity: {
                        select: {
                          archivedAt: true,
                          currentJdVersion: { select: { rawContent: true } },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  });
  if (!row) throw new CareerRuntimeError("EXPRESSION_NOT_FOUND", "Resume expression not found");
  const variant = row.sectionItem.section.version.resumeVariant;
  if (variant.archivedAt || row.sectionItem.section.version.status !== "DRAFT") {
    throw new CareerRuntimeError("VERSION_IMMUTABLE", "Only the active working draft can be polished");
  }

  const resolveConfig = deps.resolveConfig ?? resolveBusinessAIConfig;
  const resolution: BusinessAIResolution = await resolveConfig({ userId: input.userId, purpose: "RESUME" }, db);
  if (resolution.status === "INVALID_ASSIGNMENT") return { status: "INVALID_ASSIGNMENT", code: resolution.code };
  if (resolution.status !== "RESOLVED") return { status: "NOT_CONFIGURED" };

  const meta = parseResumeItemMetaSnapshot(row.sectionItem.itemMetaSnapshot);
  if (!meta.primaryTitle && row.sectionItem.materialTitleSnapshot) meta.primaryTitle = row.sectionItem.materialTitleSnapshot;
  const safeMeta = Object.fromEntries(Object.entries(meta).map(([key, value]) => [key, safe(value, 300)]));
  const originalText = safe(row.content, MAX_TEXT_CHARS);
  if (!originalText) throw new CareerRuntimeError("EXPRESSION_CONTENT_REQUIRED", "Resume expression content is required");
  const evidence = (row.sectionItem.careerMaterialItem?.archivedAt ? [] : row.sectionItem.careerMaterialItem?.evidence ?? [])
    .map((item) => safe(item.metricText ? `${item.content}（指标：${item.metricText}）` : item.content, MAX_EVIDENCE_CHARS))
    .filter((item): item is string => Boolean(item));
  const jdRaw = variant.targetJobOpportunity?.archivedAt === null
    ? variant.targetJobOpportunity.currentJdVersion?.rawContent
    : null;
  const jdSummary = jdRaw ? safe(summarizeJobDescriptionCore(jdRaw), MAX_JD_CHARS) : null;
  const { system, prompt } = buildResumeExpressionPolishPrompt({
    instruction: input.instruction,
    itemMeta: safeMeta,
    originalText,
    evidence,
    jdSummary,
  });

  const exec = deps.execText ?? executeAIConnectionText;
  const managed = isManagedResolution(resolution);
  const executed = await exec({
    userId: input.userId,
    connectionId: resolution.connectionId,
    model: resolution.model,
    prompt: `${system}\n\n${prompt}`,
    timeoutMs: 90_000,
    maxOutputTokens: 1200,
    ...(managed
      ? {
          operationId: (deps.createOperationId ?? ((expressionId) => `resume-polish:${expressionId}:${randomUUID()}`))(row.id),
          managedResource: { business: "RESUME", resourceKey: `resume-expression-polish:${row.id}` },
        }
      : {}),
  });
  return { status: "OK", candidates: parseResumeExpressionPolishCandidates(executed.text) };
}
