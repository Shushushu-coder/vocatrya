// @vitest-environment node
import type { UIMessage } from "ai";
import { describe, expect, it } from "vitest";
import {
  AGENT_ACTIVE_SKILL_METADATA_KEY,
  BUILT_IN_SKILLS,
  DECLARATIVE_SKILLS,
  activeSkillActivationFromMessages,
  declarativeSkillById,
  inlineSkillForSlashToken,
  parseLeadingBuiltInSkillCommand,
  parseLeadingSkillCommand,
  skillMatchesSlashFilter,
} from "@/lib/agent/skills/registry";
import { RESUME_EVIDENCE_SKILL_ID } from "@/lib/agent/skills/resumeEvidence/contract";
import {
  contextWithActiveSkill,
  parseConversationContext,
  serializeConversationContext,
} from "@/lib/agent/conversationContext";
import { buildAgentTools } from "@/lib/agent/tools";
import { buildNativeModelMessages } from "@/lib/agent/nativeContextBuilder";
import {
  buildCareerDialogueSummaryPrompt,
  projectConversationSummaryInput,
} from "@/lib/agent/conversationSummaryPrompt";
import { AgentChatRequestSchema } from "@/models/agent.schema";

function userMessage(text: string, metadata?: Record<string, unknown>): UIMessage {
  return {
    id: `u-${text}`,
    role: "user",
    parts: [{ type: "text", text }],
    ...(metadata ? { metadata } : {}),
  } as UIMessage;
}

describe("declarative inline skill registry", () => {
  it("declares only specialized inline skills while execution stays Voca default", () => {
    expect(DECLARATIVE_SKILLS.map((skill) => skill.id)).toEqual([
      "career-advisor",
      "interview-coach",
      "deck-builder",
    ]);
    expect(BUILT_IN_SKILLS.map((skill) => skill.id)).toEqual([
      "career-advisor",
      "interview-coach",
      "deck-builder",
      RESUME_EVIDENCE_SKILL_ID,
    ]);
    for (const skill of DECLARATIVE_SKILLS) {
      expect(skill.mode).toBe("inline");
      expect(skill.instructions.length).toBeGreaterThan(300);
    }
    expect(declarativeSkillById("action-pilot")).toBeNull();
    expect(declarativeSkillById("career-advisor")?.recommendedToolGroups).toEqual(["resume_profile"]);
    expect(declarativeSkillById("interview-coach")?.recommendedToolGroups).toEqual(["questions"]);
    expect(declarativeSkillById("deck-builder")?.recommendedToolGroups).toEqual([
      "decks",
      "resume_profile",
      "questions",
    ]);
    expect(declarativeSkillById("deck-builder")?.i18nKey).toBe("deckBuilder");
  });

  it("resolves slash commands and Chinese fuzzy keywords across inline and enabled built-in skills", () => {
    expect(parseLeadingSkillCommand("/advisor 帮我分析方向")?.skill.id).toBe("career-advisor");
    expect(parseLeadingSkillCommand("/pilot 今天做什么")).toBeNull();
    expect(parseLeadingSkillCommand("/coach 模拟面试")?.skill.id).toBe("interview-coach");
    expect(parseLeadingSkillCommand("/deck 帮我做项目汇报")?.skill.id).toBe("deck-builder");
    expect(parseLeadingSkillCommand("/ppt 项目汇报")?.skill.id).toBe("deck-builder");
    expect(parseLeadingSkillCommand("/sop 流程梳理")?.skill.id).toBe("deck-builder");
    expect(inlineSkillForSlashToken("/职业顾问")?.id).toBe("career-advisor");
    expect(inlineSkillForSlashToken("/执行助手")).toBeNull();
    expect(inlineSkillForSlashToken("/面试教练")?.id).toBe("interview-coach");
    expect(inlineSkillForSlashToken("/流程图")?.id).toBe("deck-builder");
    expect(inlineSkillForSlashToken("resumeEvidence")).toBeNull();
    expect(parseLeadingBuiltInSkillCommand("/evidence")?.skill.id).toBe(RESUME_EVIDENCE_SKILL_ID);
    expect(parseLeadingBuiltInSkillCommand("/简历证据")?.skill.id).toBe(RESUME_EVIDENCE_SKILL_ID);
    expect(skillMatchesSlashFilter(declarativeSkillById("career-advisor")!, "adv", "Career advisor")).toBe(true);
    expect(skillMatchesSlashFilter(declarativeSkillById("career-advisor")!, "职业", "职业顾问")).toBe(true);
    expect(skillMatchesSlashFilter(declarativeSkillById("deck-builder")!, "deck", "Deck Builder")).toBe(true);
    expect(parseLeadingSkillCommand("/unknown hello")).toBeNull();
  });
});

describe("active skill state and tail injection", () => {
  it("round-trips activeSkillId including the explicit-null close marker", () => {
    const base = { version: 1 as const, items: [] };
    const mounted = contextWithActiveSkill(base, "career-advisor");
    const parsedMounted = parseConversationContext(serializeConversationContext(mounted));
    expect(parsedMounted.activeSkillId).toBe("career-advisor");
    const closed = contextWithActiveSkill(mounted, null);
    const parsedClosed = parseConversationContext(serializeConversationContext(closed));
    expect(parsedClosed.activeSkillId).toBeNull();

    const retiredPilot = parseConversationContext(
      JSON.stringify({ version: 1, items: [], activeSkillId: "action-pilot" }),
    );
    expect(retiredPilot.activeSkillId).toBeNull();
  });

  it("injects the active inline skill SOP as a tail user block without rewriting history", async () => {
    const message = userMessage("继续", {
      [AGENT_ACTIVE_SKILL_METADATA_KEY]: { skillId: "interview-coach" },
    });
    const result = await buildNativeModelMessages({
      systemPrompt: "BASE SYSTEM",
      messages: [message],
      freshNativeFull: true,
      agentRole: "pilot",
    });
    const tail = result.modelMessages.at(-1);
    expect(tail).toMatchObject({ role: "user" });
    expect(String((tail as { content?: unknown }).content)).toContain('<active-skill id="interview-coach">');
    expect(String((tail as { content?: unknown }).content)).toContain("# Interview Coach Skill");
    expect(JSON.stringify(result.modelMessages.slice(0, -1))).not.toContain("Interview Coach SOP");
  });

  it("falls back to persisted conversation activeSkillId and emits an explicit close tail block", async () => {
    const mounted = await buildNativeModelMessages({
      systemPrompt: "BASE SYSTEM",
      messages: [userMessage("继续")],
      conversationContext: { version: 1, items: [], activeSkillId: "career-advisor" },
      freshNativeFull: true,
      agentRole: "pilot",
    });
    expect(String((mounted.modelMessages.at(-1) as { content?: unknown }).content)).toContain(
      '<active-skill id="career-advisor">',
    );

    const closed = await buildNativeModelMessages({
      systemPrompt: "BASE SYSTEM",
      messages: [userMessage("关闭", {
        [AGENT_ACTIVE_SKILL_METADATA_KEY]: { skillId: null },
      })],
      conversationContext: { version: 1, items: [], activeSkillId: "career-advisor" },
      freshNativeFull: true,
      agentRole: "pilot",
    });
    expect((closed.modelMessages.at(-1) as { content?: unknown }).content).toBe('<active-skill status="closed" />');
  });
});

describe("load_skill API in-memory path", () => {
  it("returns the Markdown SOP and monotonically unlocks only recommended groups in the same turn", async () => {
    const unlockState = { unlockedToolGroups: [] as string[] };
    const tools = buildAgentTools({
      userId: "skill-user",
      messages: [],
      model: {} as never,
      provider: "TEST",
      modelName: "test-model",
      writer: { write: () => undefined, merge: () => undefined } as never,
      freshNativeFull: true,
      canonicalJobs: true,
      agentRole: "pilot",
      permissionMode: "full",
      unified: true,
      notionTools: [],
      feishuTools: [],
      toolGroupUnlockState: unlockState as never,
    });
    const execute = tools.load_skill.execute as unknown as (
      input: unknown,
      options: { toolCallId: string; messages: []; abortSignal: undefined },
    ) => Promise<Record<string, unknown>>;
    const result = await execute(
      { skillId: "career-advisor" },
      { toolCallId: "load-advisor", messages: [], abortSignal: undefined },
    );
    expect(result).toMatchObject({
      status: "loaded",
      skillId: "career-advisor",
      mode: "inline",
      slashCommand: "/advisor",
      persisted: false,
    });
    expect(String(result.instructions)).toContain("# Career Advisor Skill");
    expect(result.addedGroups).toEqual(["resume_profile"]);
    expect(unlockState.unlockedToolGroups).toEqual(["resume_profile"]);
    const again = await execute(
      { skillId: "interview-coach" },
      { toolCallId: "load-coach", messages: [], abortSignal: undefined },
    );
    expect(again.skillId).toBe("interview-coach");
    expect(unlockState.unlockedToolGroups).toEqual(["questions", "resume_profile"]);
    const deck = await execute(
      { skillId: "deck-builder" },
      { toolCallId: "load-deck", messages: [], abortSignal: undefined },
    );
    expect(deck).toMatchObject({
      status: "loaded",
      skillId: "deck-builder",
      mode: "inline",
      slashCommand: "/deck",
    });
    expect(String(deck.instructions)).toContain("[待补充量化指标]");
    expect(deck.addedGroups).toEqual(["decks"]);
    expect(unlockState.unlockedToolGroups).toEqual(["questions", "resume_profile", "decks"]);
  });
});

describe("summary compaction projection", () => {
  it("projects the latest mounted skill id into the compaction input and instructs the summarizer to preserve it", () => {
    const messages = [
      userMessage("先挂载"),
      {
        id: "a-load",
        role: "assistant",
        parts: [{
          type: "tool-load_skill",
          toolCallId: "call-1",
          state: "output-available",
          input: { skillId: "career-advisor" },
          output: { status: "loaded", skillId: "career-advisor" },
        }],
      } as UIMessage,
      userMessage("继续分析"),
    ];
    const projection = projectConversationSummaryInput(messages);
    expect(projection).toContain("Active inline skill: career-advisor.");
    const prompt = buildCareerDialogueSummaryPrompt(projection);
    expect(prompt).toContain("preserve its exact skill id");
    expect(prompt).toContain("career-advisor");
  });

  it("lets a later explicit close metadata override an earlier load_skill output", () => {
    const messages = [
      {
        id: "a-load",
        role: "assistant",
        parts: [{
          type: "tool-load_skill",
          toolCallId: "call-1",
          state: "output-available",
          input: { skillId: "career-advisor" },
          output: { status: "loaded", skillId: "career-advisor" },
        }],
      } as UIMessage,
      userMessage("关闭", {
        [AGENT_ACTIVE_SKILL_METADATA_KEY]: { skillId: null },
      }),
    ];
    expect(projectConversationSummaryInput(messages)).toContain("Active inline skill: none (cleared by the user).");
    expect(activeSkillActivationFromMessages(messages)).toEqual({ skillId: null });
  });
});

describe("AgentChatRequestSchema active-skill metadata wire contract", () => {
  const baseRequest = {
    conversationId: "conv-1",
    expectedRevision: 0,
    requestId: "req-1",
    operation: "send" as const,
  };

  it("accepts send requests carrying valid vocatryaActiveSkill mount or clear metadata", () => {
    for (const skill of DECLARATIVE_SKILLS) {
      const mounted = AgentChatRequestSchema.safeParse({
        ...baseRequest,
        newMessage: {
          id: `u-${skill.id}`,
          role: "user",
          parts: [{ type: "text", text: "帮我看一下这份简历" }],
          metadata: {
            [AGENT_ACTIVE_SKILL_METADATA_KEY]: { skillId: skill.id },
          },
        },
      });
      expect(mounted.success, skill.id).toBe(true);
    }

    const cleared = AgentChatRequestSchema.safeParse({
      ...baseRequest,
      newMessage: {
        id: "u-2",
        role: "user",
        parts: [{ type: "text", text: "普通对话" }],
        metadata: {
          [AGENT_ACTIVE_SKILL_METADATA_KEY]: { skillId: null },
        },
      },
    });
    expect(cleared.success).toBe(true);

    const legacyPilot = AgentChatRequestSchema.safeParse({
      ...baseRequest,
      newMessage: {
        id: "u-legacy-pilot",
        role: "user",
        parts: [{ type: "text", text: "继续" }],
        metadata: {
          [AGENT_ACTIVE_SKILL_METADATA_KEY]: { skillId: "action-pilot" },
        },
      },
    });
    expect(legacyPilot.success).toBe(true);
    if (legacyPilot.success && legacyPilot.data.operation === "send") {
      expect(legacyPilot.data.newMessage.metadata?.vocatryaActiveSkill?.skillId).toBeNull();
    }
  });

  it("rejects unknown skill IDs and arbitrary extra metadata keys fail-closed", () => {
    const unknownSkill = AgentChatRequestSchema.safeParse({
      ...baseRequest,
      newMessage: {
        id: "u-3",
        role: "user",
        parts: [{ type: "text", text: "hi" }],
        metadata: {
          [AGENT_ACTIVE_SKILL_METADATA_KEY]: { skillId: "resumeEvidence" },
        },
      },
    });
    expect(unknownSkill.success).toBe(false);

    const extraKey = AgentChatRequestSchema.safeParse({
      ...baseRequest,
      newMessage: {
        id: "u-4",
        role: "user",
        parts: [{ type: "text", text: "hi" }],
        metadata: {
          [AGENT_ACTIVE_SKILL_METADATA_KEY]: { skillId: "career-advisor" },
          unexpected: true,
        },
      },
    });
    expect(extraKey.success).toBe(false);
  });
});
