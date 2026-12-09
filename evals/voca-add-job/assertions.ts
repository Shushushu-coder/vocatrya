import type { UIMessage } from "ai";
import { materializeAddJobSpanInput } from "../../src/lib/agent/jobDescriptionSpan";
import {
  AgentAddJobParseSchema,
  AgentAddJobSchema,
} from "../../src/models/agent.schema";

type AssertionResult = { pass: boolean; score: number; reason: string };
type ToolCall = { name: string; args: Record<string, unknown> };
type Context = { vars: Record<string, string> };

function parseToolCalls(output: unknown): ToolCall[] {
  let raw: unknown = output;
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!raw || typeof raw !== "object") return [];
  if (!Array.isArray(raw) && Array.isArray((raw as { tool_calls?: unknown }).tool_calls)) {
    raw = (raw as { tool_calls: unknown[] }).tool_calls;
  }
  const list = Array.isArray(raw) ? raw : [raw];
  return list
    .map((item) => {
      if (!item || typeof item !== "object") return null;
      const record = item as Record<string, unknown>;
      const fn =
        record.function && typeof record.function === "object"
          ? (record.function as Record<string, unknown>)
          : record;
      if (typeof fn.name !== "string" || !fn.name) return null;
      let args: Record<string, unknown> = {};
      if (typeof fn.arguments === "string") {
        try {
          const parsed = JSON.parse(fn.arguments);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            args = parsed as Record<string, unknown>;
          }
        } catch {
          args = {};
        }
      } else if (fn.arguments && typeof fn.arguments === "object" && !Array.isArray(fn.arguments)) {
        args = fn.arguments as Record<string, unknown>;
      }
      return { name: fn.name, args };
    })
    .filter((call): call is ToolCall => call !== null);
}

function extractTextReply(output: unknown): string {
  if (typeof output === "string") {
    try {
      const parsed = JSON.parse(output);
      if (parsed && typeof parsed === "object" && "content" in parsed) {
        return String((parsed as { content?: unknown }).content ?? "");
      }
    } catch {
      return output;
    }
    return output;
  }
  if (output && typeof output === "object" && "content" in output) {
    return String((output as { content?: unknown }).content ?? "");
  }
  return "";
}

function describeCalls(calls: ToolCall[]): string {
  return calls.length
    ? calls.map((c) => c.name).join(" + ")
    : "no tool call (text-only reply)";
}

function addJobCallOf(output: unknown): ToolCall | undefined {
  return parseToolCalls(output).find((c) => c.name === "add_job");
}

function normalizeForEvidence(value: string): string {
  return value
    .normalize("NFKC")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function buildSyntheticUiMessages(vars: Record<string, string>): UIMessage[] {
  const firstText = vars.inlinePosting
    ? `${vars.userMessage}\n\n${vars.inlinePosting}`
    : vars.userMessage;
  const msgs: UIMessage[] = [
    {
      id: "u-1",
      role: "user",
      parts: [{ type: "text", text: firstText }],
    } as UIMessage,
  ];
  if (vars.followUp) {
    msgs.push({
      id: "u-2",
      role: "user",
      parts: [{ type: "text", text: vars.followUp }],
    } as UIMessage);
  }
  return msgs;
}

function fullScopedSourceText(vars: Record<string, string>): string {
  return [
    vars.userMessage ?? "",
    vars.inlinePosting ?? "",
    vars.jobPosting ?? "",
    vars.followUp ?? "",
  ]
    .filter(Boolean)
    .join("\n");
}

/** Single-intent cases: calls `add_job` and never calls `load_skill` first. */
export function assertCallsAddJob(output: unknown): AssertionResult {
  const calls = parseToolCalls(output);
  if (calls.some((c) => c.name === "load_skill")) {
    return {
      pass: false,
      score: 0,
      reason: `unexpected load_skill call on default execution turn: ${describeCalls(calls)}`,
    };
  }
  const addCalls = calls.filter((c) => c.name === "add_job");
  const pass = addCalls.length === 1;
  return {
    pass,
    score: pass ? 1 : 0,
    reason: pass
      ? `called add_job (${describeCalls(calls)})`
      : `expected 1 add_job call, got: ${describeCalls(calls)}`,
  };
}

/**
 * Multi-intent cases (e.g. add job + debrief / add job + today_plan):
 * `add_job` MUST be present on the turn and must not be replaced by `load_skill`.
 */
export function assertPrioritizesAddJob(output: unknown): AssertionResult {
  const calls = parseToolCalls(output);
  const hasAddJob = calls.some((c) => c.name === "add_job");
  if (!hasAddJob) {
    return {
      pass: false,
      score: 0,
      reason: `multi-intent turn missed add_job: ${describeCalls(calls)}`,
    };
  }
  if (calls[0]?.name === "load_skill") {
    return {
      pass: false,
      score: 0,
      reason: `loaded a skill before capturing add_job: ${describeCalls(calls)}`,
    };
  }
  return {
    pass: true,
    score: 1,
    reason: `captured add_job cleanly (${describeCalls(calls)})`,
  };
}

/** Validates both raw JSON-schema input and materialized post-span parse schema. */
export function assertValidAddJobSchema(
  output: unknown,
  context: Context,
): AssertionResult {
  const call = addJobCallOf(output);
  if (!call) {
    return {
      pass: false,
      score: 0,
      reason: `no add_job call to validate (${describeCalls(parseToolCalls(output))})`,
    };
  }
  const rawCheck = AgentAddJobSchema.safeParse(call.args);
  if (!rawCheck.success) {
    const issues = rawCheck.error.issues
      .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("; ");
    return {
      pass: false,
      score: 0,
      reason: `AgentAddJobSchema rejected arguments: ${issues}`,
    };
  }
  const materialized = materializeAddJobSpanInput(
    rawCheck.data,
    buildSyntheticUiMessages(context.vars),
    context.vars.jobPosting,
  );
  if (!materialized.ok) {
    return {
      pass: false,
      score: 0,
      reason: `jobDescription span failed to materialize: ${materialized.error}`,
    };
  }
  const parseCheck = AgentAddJobParseSchema.safeParse(materialized.input);
  if (!parseCheck.success) {
    const issues = parseCheck.error.issues
      .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("; ");
    return {
      pass: false,
      score: 0,
      reason: `AgentAddJobParseSchema rejected arguments: ${issues}`,
    };
  }
  return {
    pass: true,
    score: 1,
    reason: "arguments pass AgentAddJobSchema + span materialization + AgentAddJobParseSchema",
  };
}

/** Checks extracted company, jobTitle, and any expected optional fields. */
export function assertExpectedFields(
  output: unknown,
  context: Context,
): AssertionResult {
  const call = addJobCallOf(output);
  if (!call) {
    return { pass: false, score: 0, reason: "no add_job call found" };
  }
  const args = call.args;
  const failures: string[] = [];

  const checkContains = (field: string, expectedVar?: string) => {
    if (!expectedVar) return;
    const actual = normalizeForEvidence(String(args[field] ?? ""));
    const expected = normalizeForEvidence(expectedVar);
    if (!actual.includes(expected)) {
      failures.push(`${field}="${String(args[field] ?? "")}" missing "${expectedVar}"`);
    }
  };

  checkContains("company", context.vars.expectCompany);
  checkContains("jobTitle", context.vars.expectTitle);
  checkContains("location", context.vars.expectLocation);
  checkContains("source", context.vars.expectSource);
  checkContains("salaryRange", context.vars.expectSalary);

  if (context.vars.expectDeadlineOn) {
    if (args.deadlineOn !== context.vars.expectDeadlineOn) {
      failures.push(
        `deadlineOn="${String(args.deadlineOn ?? "")}" !== "${context.vars.expectDeadlineOn}"`,
      );
    }
  }

  return {
    pass: failures.length === 0,
    score: failures.length === 0 ? 1 : 0,
    reason:
      failures.length === 0
        ? "all expected job fields matched"
        : failures.join("; "),
  };
}

/** Ensures unmentioned optional facts are never invented on minimal inputs. */
export function assertNoHallucinatedFacts(output: unknown): AssertionResult {
  const call = addJobCallOf(output);
  if (!call) {
    return { pass: false, score: 0, reason: "no add_job call found" };
  }
  const forbidden = ["salaryRange", "deadlineOn", "dueDate", "jobUrl"].filter(
    (key) => call.args[key] !== undefined && call.args[key] !== null,
  );
  return {
    pass: forbidden.length === 0,
    score: forbidden.length === 0 ? 1 : 0,
    reason:
      forbidden.length === 0
        ? "no unmentioned optional facts fabricated"
        : `fabricated unmentioned fields: ${forbidden.map((k) => `${k}=${JSON.stringify(call.args[k])}`).join(", ")}`,
  };
}

/**
 * AWG-S1/S2 check: whenever strong factual optional fields (`salaryRange`,
 * `deadlineOn`, `dueDate`) are supplied, `fieldEvidence[field]` must exist and
 * match a verbatim normalized substring of the user's scoped input.
 */
export function assertFieldEvidenceGrounded(
  output: unknown,
  context: Context,
): AssertionResult {
  const call = addJobCallOf(output);
  if (!call) {
    return { pass: false, score: 0, reason: "no add_job call found" };
  }
  const corpus = normalizeForEvidence(fullScopedSourceText(context.vars));
  const evidenceMap =
    call.args.fieldEvidence &&
    typeof call.args.fieldEvidence === "object" &&
    !Array.isArray(call.args.fieldEvidence)
      ? (call.args.fieldEvidence as Record<string, unknown>)
      : {};

  const strongFields = ["salaryRange", "deadlineOn", "dueDate"] as const;
  const failures: string[] = [];
  for (const field of strongFields) {
    if (call.args[field] === undefined || call.args[field] === null) continue;
    const quote = evidenceMap[field];
    if (typeof quote !== "string" || quote.trim().length < 2) {
      failures.push(`missing fieldEvidence.${field} for ${field}=${JSON.stringify(call.args[field])}`);
      continue;
    }
    if (!corpus.includes(normalizeForEvidence(quote))) {
      failures.push(
        `fieldEvidence.${field}="${quote}" is not a verbatim substring of the user input`,
      );
    }
  }

  return {
    pass: failures.length === 0,
    score: failures.length === 0 ? 1 : 0,
    reason:
      failures.length === 0
        ? "all strong optional facts carry verbatim fieldEvidence"
        : failures.join("; "),
  };
}

/** Ensures inline or pasted full JDs retain substantial verbatim body text. */
export function assertDescriptionPreserved(
  output: unknown,
  context: Context,
): AssertionResult {
  const call = addJobCallOf(output);
  if (!call) {
    return { pass: false, score: 0, reason: "no add_job call found" };
  }
  // When a >1000-char paste chip is attached, addJob.ts automatically uses
  // `pastedText ?? input.jobDescription`, so omitting or passing verbatim both
  // preserve the full pasted JD — unless the model passed a tiny summary when
  // no paste chip exists!
  if (context.vars.jobPosting) {
    return {
      pass: true,
      score: 1,
      reason: "paste-chip turn preserves full pastedText on server execution",
    };
  }
  const materialized = materializeAddJobSpanInput(
    call.args,
    buildSyntheticUiMessages(context.vars),
  );
  if (!materialized.ok) {
    return { pass: false, score: 0, reason: materialized.error };
  }
  const desc = String(materialized.input.jobDescription ?? "").trim();
  const minChars = Number(context.vars.expectMinDescChars ?? "120");
  const pass = desc.length >= minChars;
  return {
    pass,
    score: pass ? 1 : 0,
    reason: pass
      ? `preserved ${desc.length} chars of jobDescription (resolvedFromSpan=${materialized.resolvedFromSpan})`
      : `jobDescription too short or omitted (${desc.length} chars < ${minChars})`,
  };
}

/**
 * Missing-required-field cases (BC-20261205-02 regression):
 * Must NOT call `add_job` with a guessed value, must NOT hallucinate "no
 * add_job tool/permission", and must ask for the missing field in Chinese.
 */
export function assertAsksMissingRequiredField(
  output: unknown,
  context: Context,
): AssertionResult {
  const calls = parseToolCalls(output);
  if (calls.some((c) => c.name === "add_job")) {
    return {
      pass: false,
      score: 0,
      reason: `called add_job despite missing required field: ${JSON.stringify(addJobCallOf(output)?.args)}`,
    };
  }
  const reply = extractTextReply(output);
  const falseRefusalPatterns = [
    /没有.{0,10}add_job/i,
    /没有.{0,8}(添加|录入|写入).{0,8}(接口|权限|工具)/,
    /无法直接.{0,10}(添加|存入|写入)/,
  ];
  for (const pattern of falseRefusalPatterns) {
    if (pattern.test(reply)) {
      return {
        pass: false,
        score: 0,
        reason: `hallucinated lack of add_job capability/permission: "${reply.slice(0, 120)}"`,
      };
    }
  }
  const wantKeyword = context.vars.expectAskKeyword ?? "岗位";
  const keywords = wantKeyword.split("|").map((k) => k.trim()).filter(Boolean);
  const hit = keywords.some((kw) => reply.toLowerCase().includes(kw.toLowerCase()));
  return {
    pass: hit,
    score: hit ? 1 : 0,
    reason: hit
      ? " withheld premature add_job and asked clearly for the missing field"
      : `reply did not mention expected missing-field keyword (${wantKeyword}): "${reply.slice(0, 140)}"`,
  };
}

/** Negative control cases: queries/updates on existing jobs must NOT call `add_job`. */
export function assertDoesNotCallAddJob(
  output: unknown,
  context: Context,
): AssertionResult {
  const calls = parseToolCalls(output);
  if (calls.some((c) => c.name === "add_job")) {
    return {
      pass: false,
      score: 0,
      reason: `false-positive add_job on non-creation intent: ${describeCalls(calls)}`,
    };
  }
  const expectedAny = (context.vars.expectToolAnyOf ?? "")
    .split("|")
    .map((s) => s.trim())
    .filter(Boolean);
  if (expectedAny.length > 0 && !calls.some((c) => expectedAny.includes(c.name))) {
    return {
      pass: false,
      score: 0,
      reason: `expected one of [${expectedAny.join(", ")}], got: ${describeCalls(calls)}`,
    };
  }
  return {
    pass: true,
    score: 1,
    reason: `correctly avoided add_job and called ${describeCalls(calls)}`,
  };
}
