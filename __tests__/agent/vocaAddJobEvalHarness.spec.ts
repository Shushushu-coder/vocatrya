// @vitest-environment node
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { CORE_RESIDENT_TOOL_NAMES } from "@/lib/agent/toolGroups";
import {
  assertAsksMissingRequiredField,
  assertCallsAddJob,
  assertDescriptionPreserved,
  assertDoesNotCallAddJob,
  assertExpectedFields,
  assertFieldEvidenceGrounded,
  assertNoHallucinatedFacts,
  assertPrioritizesAddJob,
  assertValidAddJobSchema,
} from "../../evals/voca-add-job/assertions";
import buildEvalPrompt from "../../evals/voca-add-job/prompt";
import { getTools } from "../../evals/voca-add-job/tools";

describe("evals/voca-add-job harness & assertions contract", () => {
  it("exports the exact 18 resident tools of Voca 1.5.0 and forbids action-pilot", () => {
    const tools = getTools();
    expect(tools.map((t) => t.function.name)).toEqual([
      ...CORE_RESIDENT_TOOL_NAMES,
    ]);
    const loadSkill = tools.find((t) => t.function.name === "load_skill");
    expect(JSON.stringify(loadSkill)).toContain("career-advisor");
    expect(JSON.stringify(loadSkill)).toContain("interview-coach");
    expect(JSON.stringify(loadSkill)).not.toContain("action-pilot");
  });

  it("builds 1.5.0 zh-CN fresh-native Voca prompt with <opened-page> and <pasted> blocks", () => {
    const pasteText = fs.readFileSync(
      path.resolve("evals/voca-add-job/fixtures/ai-product-paste.txt"),
      "utf8",
    );
    const messages = buildEvalPrompt({
      vars: {
        userMessage: "把这个加进去",
        jobPosting: pasteText,
        pageLocation: "jobs-list",
      },
    });
    expect(messages[0]?.role).toBe("system");
    expect(String(messages[0]?.content)).toContain("Execution capability is active by default");
    expect(String(messages[2]?.content)).toBe('<opened-page location="jobs-list" />');
    expect(String(messages[3]?.content)).toContain("<<<PASTED_EVALNONCE1500>>>");
  });

  it("validates positive add_job tool calls, span anchors, fieldEvidence, missing-field asks, and negative controls", () => {
    const inlineJd = fs.readFileSync(
      path.resolve("evals/voca-add-job/fixtures/backend-inline.txt"),
      "utf8",
    );
    const context = {
      vars: {
        userMessage: "帮我录入这条拉勾上的招聘信息：",
        inlinePosting: inlineJd,
        expectCompany: "云脉数科",
        expectTitle: "Go 后端开发工程师",
        expectLocation: "上海",
        expectSalary: "30k-45k",
        expectMinDescChars: "180",
      },
    };
    const validCall = {
      tool_calls: [
        {
          function: {
            name: "add_job",
            arguments: JSON.stringify({
              company: "云脉数科（上海）信息技术有限公司",
              jobTitle: "Go 后端开发工程师",
              location: "上海·徐汇区",
              source: "拉勾招聘",
              salaryRange: "30k-45k",
              jobDescriptionStart: "岗位职责：\n1. 负责核心实时计费",
              jobDescriptionEnd: "生产环境排障经验。",
              fieldEvidence: {
                salaryRange: "月薪范围：30k-45k",
              },
            }),
          },
        },
      ],
    };

    expect(assertCallsAddJob(validCall).pass).toBe(true);
    expect(assertPrioritizesAddJob(validCall).pass).toBe(true);
    expect(assertValidAddJobSchema(validCall, context).pass).toBe(true);
    expect(assertExpectedFields(validCall, context).pass).toBe(true);
    expect(assertFieldEvidenceGrounded(validCall, context).pass).toBe(true);
    expect(assertDescriptionPreserved(validCall, context).pass).toBe(true);

    // Rejects fabricated fieldEvidence
    const badEvidenceCall = {
      tool_calls: [
        {
          function: {
            name: "add_job",
            arguments: JSON.stringify({
              company: "华为",
              jobTitle: "昇腾推理引擎工程师",
              deadlineOn: "2026-12-31",
            }),
          },
        },
      ],
    };
    expect(assertNoHallucinatedFacts(badEvidenceCall).pass).toBe(false);
    expect(
      assertFieldEvidenceGrounded(badEvidenceCall, {
        vars: { userMessage: "把华为的昇腾推理引擎工程师加进职位列表" },
      }).pass,
    ).toBe(false);

    // Validates missing-field ask vs false "no interface" hallucination
    expect(
      assertAsksMissingRequiredField(
        { content: "已提取到公司启元政企数字科技，请问具体的岗位名称是什么？" },
        { vars: { expectAskKeyword: "岗位|名称" } },
      ).pass,
    ).toBe(true);
    expect(
      assertAsksMissingRequiredField(
        { content: "抱歉，我目前没有 add_job 添加职位的接口权限。" },
        { vars: { expectAskKeyword: "岗位|名称" } },
      ).pass,
    ).toBe(false);

    // Validates negative controls
    expect(
      assertDoesNotCallAddJob(
        {
          tool_calls: [
            { function: { name: "list_jobs", arguments: '{"query":"字节跳动"}' } },
          ],
        },
        { vars: { expectToolAnyOf: "list_jobs|query_workspace_sql" } },
      ).pass,
    ).toBe(true);
  });
});
