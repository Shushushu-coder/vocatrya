import { tool, type ModelMessage, type ToolSet, type UIMessage } from "ai";
import { z } from "zod";
import {
  applyAnthropicCacheBreakpoints,
  buildDeltaPagePointer,
  buildNativeModelMessages,
  buildNativeSystemPrompt,
  ensureToolResultPairing,
  isAnthropicRoutedModel,
  sortToolsDeterministically,
} from "@/lib/agent/nativeContextBuilder";

describe("nativeContextBuilder", () => {
  describe("ensureToolResultPairing", () => {
    it("synthesizes interrupted tool-result for orphan tool-calls without dropping assistant messages", () => {
      const messages: ModelMessage[] = [
        { role: "user", content: [{ type: "text", text: "Check jobs" }] },
        {
          role: "assistant",
          content: [
            {
              type: "tool-call",
              toolCallId: "tc-1",
              toolName: "list_jobs",
              input: {},
            },
            {
              type: "tool-call",
              toolCallId: "tc-2",
              toolName: "get_resume",
              input: {},
            },
          ],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "tc-1",
              toolName: "list_jobs",
              output: { type: "json", value: { jobs: [] } },
            },
          ],
        },
        { role: "user", content: [{ type: "text", text: "continue" }] },
      ];

      const repaired = ensureToolResultPairing(messages);
      expect(repaired).toHaveLength(4);
      expect(repaired[1]?.role).toBe("assistant");
      expect(repaired[2]?.role).toBe("tool");
      const toolParts = repaired[2]?.content as Array<{
        type: string;
        toolCallId: string;
        output?: { type: string; value?: { status?: string } };
      }>;
      expect(toolParts.map((p) => p.toolCallId)).toEqual(["tc-1", "tc-2"]);
      expect(toolParts[1]?.output?.value?.status).toBe("interrupted");
    });

    it("strips orphan tool-result messages and mismatched toolCallIds", () => {
      const messages: ModelMessage[] = [
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "orphan-head",
              toolName: "get_job",
              output: { type: "json", value: {} },
            },
          ],
        },
        { role: "user", content: [{ type: "text", text: "hello" }] },
        {
          role: "assistant",
          content: [
            { type: "tool-call", toolCallId: "tc-real", toolName: "list_jobs", input: {} },
          ],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "tc-real",
              toolName: "list_jobs",
              output: { type: "json", value: { ok: true } },
            },
            {
              type: "tool-result",
              toolCallId: "tc-ghost",
              toolName: "get_resume",
              output: { type: "json", value: {} },
            },
          ],
        },
      ];

      const repaired = ensureToolResultPairing(messages);
      expect(repaired).toHaveLength(3);
      expect(repaired[0]?.role).toBe("user");
      const toolParts = repaired[2]?.content as Array<{ toolCallId: string }>;
      expect(toolParts).toHaveLength(1);
      expect(toolParts[0]?.toolCallId).toBe("tc-real");
    });

    it("preserves active tool-approval-request and tool-approval-response pairs", () => {
      const messages: ModelMessage[] = [
        { role: "user", content: [{ type: "text", text: "add job" }] },
        {
          role: "assistant",
          content: [
            { type: "tool-call", toolCallId: "tc-app", toolName: "add_job", input: { company: "Acme" } },
            { type: "tool-approval-request", approvalId: "ap-1", toolCallId: "tc-app" },
          ],
        },
        {
          role: "tool",
          content: [
            { type: "tool-approval-response", approvalId: "ap-1", approved: true },
          ],
        },
      ];

      const repaired = ensureToolResultPairing(messages);
      expect(repaired).toHaveLength(3);
      const toolParts = repaired[2]?.content as Array<{ type: string; approvalId?: string }>;
      expect(toolParts).toEqual([
        { type: "tool-approval-response", approvalId: "ap-1", approved: true },
      ]);
    });
  });

  describe("buildDeltaPagePointer", () => {
    it("emits lightweight XML pointer on change and suppresses identical consecutive turns", () => {
      const first = buildDeltaPagePointer({
        pageContext: { jobId: "job-123", route: "/dashboard/myjobs/job-123" },
        conversationContext: {
          version: 1,
          items: [
            {
              kind: "job",
              entityId: "job-123",
              labelSnapshot: "Staff Backend Engineer",
              source: "AUTO",
            },
          ],
        },
        metadata: { company: "Acme", status: "APPLIED", version: 2, chars: 1840 },
      });

      expect(first.pointerKey).toBe("job:job-123:2");
      expect(first.block).toContain('<opened-page location="job"');
      expect(first.block).toContain('jobId="job-123"');
      expect(first.block).toContain('title="Staff Backend Engineer"');
      expect(first.block).toContain('jdVersion="2"');
      expect(first.block).toContain('jdChars="1840"');

      const same = buildDeltaPagePointer({
        pageContext: { jobId: "job-123", route: "/dashboard/myjobs/job-123" },
        previousPointerKey: first.pointerKey,
        metadata: { version: 2 },
      });
      expect(same.block).toBeNull();

      const versionChanged = buildDeltaPagePointer({
        pageContext: { jobId: "job-123", route: "/dashboard/myjobs/job-123" },
        previousPointerKey: first.pointerKey,
        metadata: { version: 3 },
      });
      expect(versionChanged.pointerKey).toBe("job:job-123:3");
      expect(versionChanged.block).toContain('jdVersion="3"');
    });
  });

  describe("sortToolsDeterministically & Anthropic breakpoints", () => {
    it("sorts tools lexicographically regardless of insertion order", () => {
      const dummy = tool({
        description: "d",
        inputSchema: z.object({}),
        execute: async () => ({}),
      });
      const sorted = sortToolsDeterministically({
        z_tool: dummy,
        a_tool: dummy,
        m_tool: dummy,
      } as ToolSet);
      expect(Object.keys(sorted)).toEqual(["a_tool", "m_tool", "z_tool"]);
    });

    it("marks messages[last] or messages[last-1] for Anthropic models", () => {
      expect(isAnthropicRoutedModel({ modelName: "anthropic/claude-3.7-sonnet" })).toBe(true);
      expect(isAnthropicRoutedModel({ modelName: "deepseek-chat" })).toBe(false);

      const msgs: ModelMessage[] = [
        { role: "user", content: "first" },
        { role: "assistant", content: "reply" },
        { role: "user", content: "second" },
      ];
      const normal = applyAnthropicCacheBreakpoints(msgs);
      expect(normal[2]?.providerOptions).toMatchObject({
        anthropic: { cacheControl: { type: "ephemeral" } },
      });
      expect(normal[1]?.providerOptions).toBeUndefined();

      const forked = applyAnthropicCacheBreakpoints(msgs, { skipCacheWrite: true });
      expect(forked[1]?.providerOptions).toMatchObject({
        anthropic: { cacheControl: { type: "ephemeral" } },
      });
      expect(forked[2]?.providerOptions).toBeUndefined();
    });
  });

  describe("buildNativeSystemPrompt & buildNativeModelMessages", () => {
    it("builds native system prompt with frozen memory block and honest text-only mode", () => {
      const withTools = buildNativeSystemPrompt({
        baseSystemPrompt: "Base prompt.",
        longTermMemoryLine: "<memory>No overtime</memory>",
        toolsEnabled: true,
      });
      expect(withTools).toContain("parallel in a single step");
      expect(withTools).toContain("<memory>No overtime</memory>");

      const noTools = buildNativeSystemPrompt({
        baseSystemPrompt: "Base prompt.",
        toolsEnabled: false,
      });
      expect(noTools).toContain("text-only mode with no Vocatrya business tools");
    });

    it("preserves reasoning parts and injects delta page pointer only on change", async () => {
      const messages: UIMessage[] = [
        { id: "u1", role: "user", parts: [{ type: "text", text: "analyze job" }] },
        {
          id: "a1",
          role: "assistant",
          parts: [
            { type: "reasoning", text: "Thinking through JD requirements..." },
            { type: "text", text: "Here is my analysis." },
          ],
        },
        { id: "u2", role: "user", parts: [{ type: "text", text: "follow up" }] },
      ];

      const built = await buildNativeModelMessages({
        systemPrompt: "Sys",
        messages,
        pageContext: { jobId: "j-1", route: "/dashboard/myjobs/j-1" },
        previousPagePointerKey: null,
      });
      const assistantMsg = built.modelMessages.find((m) => m.role === "assistant");
      expect(JSON.stringify(assistantMsg?.content)).toContain("Thinking through JD requirements");
      expect(
        built.modelMessages.some(
          (m) => typeof m.content === "string" && m.content.includes('<opened-page location="job"'),
        ),
      ).toBe(true);

      const secondTurn = await buildNativeModelMessages({
        systemPrompt: "Sys",
        messages,
        pageContext: { jobId: "j-1", route: "/dashboard/myjobs/j-1" },
        previousPagePointerKey: built.pointerKey,
      });
      expect(
        secondTurn.modelMessages.some(
          (m) => typeof m.content === "string" && m.content.includes("<opened-page"),
        ),
      ).toBe(false);
    });
  });
});
