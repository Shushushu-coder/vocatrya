import { buildAgentTools } from "@/lib/agent/tools";
import {
  findNativeBusinessTool,
  NATIVE_BUSINESS_CORE_TOOLS,
  NATIVE_BUSINESS_CORE_WRITE_TOOLS,
  NATIVE_BUSINESS_TOOLS_MAX,
  nativeBusinessAllowedTools,
} from "@/lib/agent/nativeBusinessMcp.server";
import {
  LOCAL_PROPOSAL_WRITE_TOOLS,
  validateLocalProposalInput,
} from "@/lib/agent/localProposalWrite";
import {
  agentToolApproval,
  effectiveAgentToolNames,
} from "@/lib/agent/toolPermissions";
import { AGENT_ROLES, type AgentRole } from "@/lib/agent/agentRoles";
import type { PermissionMode } from "@/lib/agent/preferences";
import { resolveTurnExecutionPlan } from "@/lib/agent/turnExecutionPlan";
import {
  NOTION_ALL_TOOL_NAMES,
  NOTION_WRITE_TOOL_NAMES,
} from "@/lib/extensions/notion/constants";
import {
  FEISHU_ALL_TOOL_NAMES,
  FEISHU_WRITE_TOOL_NAMES,
} from "@/lib/extensions/feishu/constants";

const PERMISSIONS: PermissionMode[] = ["ask", "rules", "full"];
const CANONICAL_MATRIX = [
  { freshNativeFull: false, canonicalJobs: false },
  { freshNativeFull: false, canonicalJobs: true },
  { freshNativeFull: true, canonicalJobs: true },
] as const;

function zodShapeKeys(schema: unknown): string[] {
  const anySchema = schema as {
    shape?: Record<string, unknown>;
    _def?: { shape?: Record<string, unknown> | (() => Record<string, unknown>) };
  };
  const raw = anySchema?._def?.shape;
  const shape = typeof raw === "function" ? raw() : raw ?? anySchema?.shape;
  return Object.keys(shape ?? {}).sort();
}

function apiToolsFor(input: {
  agentRole: AgentRole | null;
  freshNativeFull: boolean;
  canonicalJobs: boolean;
  permissionMode: PermissionMode;
}) {
  return buildAgentTools({
    userId: "contract-user",
    messages: [],
    model: {} as never,
    provider: "CONTRACT",
    modelName: "contract-model",
    writer: { write: () => undefined, merge: () => undefined } as never,
    freshNativeFull: input.freshNativeFull,
    canonicalJobs: input.canonicalJobs,
    agentRole: input.agentRole,
    permissionMode: input.permissionMode,
    notionTools: [...NOTION_ALL_TOOL_NAMES],
    feishuTools: [...FEISHU_ALL_TOOL_NAMES],
    unified: true,
    pastConversationsSearchEnabled: true,
    longTermMemoryEnabled: true,
  });
}

describe("agent harness boundary contract", () => {
  it("keeps every role/permission/native-surface combination inside the 48-tool ceiling", () => {
    for (const agentRole of [...AGENT_ROLES, null] as const) {
      for (const permissionMode of PERMISSIONS) {
        void permissionMode;
        for (const mode of CANONICAL_MATRIX) {
          const base = {
            agentRole,
            freshNativeFull: mode.freshNativeFull,
            notionTools: [...NOTION_ALL_TOOL_NAMES],
            feishuTools: [...FEISHU_ALL_TOOL_NAMES],
            unified: true,
            pastConversationsSearchEnabled: true,
            longTermMemoryEnabled: true,
          };
          expect(effectiveAgentToolNames(base).length).toBeLessThanOrEqual(NATIVE_BUSINESS_TOOLS_MAX);
          expect(nativeBusinessAllowedTools(base).length).toBeLessThanOrEqual(NATIVE_BUSINESS_TOOLS_MAX);
        }
      }
    }
  });

  it("intersects the native bridge with the same effectiveAgentToolNames authority", () => {
    for (const agentRole of AGENT_ROLES) {
      for (const mode of CANONICAL_MATRIX) {
        const base = {
          agentRole,
          freshNativeFull: mode.freshNativeFull,
          notionTools: [...NOTION_ALL_TOOL_NAMES],
          feishuTools: [...FEISHU_ALL_TOOL_NAMES],
          unified: true,
          pastConversationsSearchEnabled: true,
          longTermMemoryEnabled: true,
        };
        const effective = effectiveAgentToolNames(base);
        for (const name of nativeBusinessAllowedTools(base)) {
          // query_workspace_sql is the one documented bridge primitive also
          // offered to legacy NULL-role native tickets; named roles already
          // receive it through effectiveAgentToolNames.
          expect(effective.includes(name) || name === "query_workspace_sql").toBe(true);
        }
      }
    }
  });

  it("locks Codex and single-turn account business paths to the same visible/ceiling authority", () => {
    for (const agentRole of [...AGENT_ROLES, null] as const) {
      for (const mode of CANONICAL_MATRIX) {
        const base = {
          freshNativeFull: mode.freshNativeFull,
          canonicalJobs: mode.canonicalJobs,
          agentRole,
          voca: agentRole === null,
          permissionMode: "ask" as const,
          notionTools: [...NOTION_ALL_TOOL_NAMES],
          feishuTools: [...FEISHU_ALL_TOOL_NAMES],
          unified: true,
          pastConversationsSearchEnabled: true,
          longTermMemoryEnabled: true,
        };
        const codex = resolveTurnExecutionPlan({ ...base, executionPath: "NATIVE_CODEX_V1" });
        const account = resolveTurnExecutionPlan({ ...base, executionPath: "ACCOUNT_BUSINESS_MCP_V1" });
        expect(account.allowedToolNames).toEqual(codex.allowedToolNames);
        expect(account.unlockableToolNames).toEqual(codex.unlockableToolNames);
        expect(account.toolApprovalMap).toEqual(codex.toolApprovalMap);
        for (const name of account.allowedToolNames) {
          expect(account.unlockableToolNames).toContain(name);
        }
      }
    }
  });

  it("locks overlapping API and native input-schema top-level keys", () => {
    for (const mode of CANONICAL_MATRIX) {
      const apiTools = apiToolsFor({
        agentRole: "pilot",
        freshNativeFull: mode.freshNativeFull,
        canonicalJobs: mode.canonicalJobs,
        permissionMode: "ask",
      });
      const names = [
        ...NATIVE_BUSINESS_CORE_TOOLS,
        ...NATIVE_BUSINESS_CORE_WRITE_TOOLS,
        ...NOTION_WRITE_TOOL_NAMES,
        ...FEISHU_WRITE_TOOL_NAMES,
      ];
      for (const name of new Set(names)) {
        const apiTool = (apiTools as Record<string, { inputSchema?: unknown }>)[name];
        const nativeTool = findNativeBusinessTool({
          token: "contract-ticket",
          userId: "contract-user",
          conversationId: "contract-conversation",
          requestId: "contract-request",
          allowedTools: [name],
          unlockableTools: [name],
          unlockedToolGroups: [],
          permissionMode: "ask",
          agentRole: "pilot",
          turnKey: "contract-request",
          freshNativeFull: mode.freshNativeFull,
          canonicalJobs: mode.canonicalJobs,
          connectionId: null,
          model: null,
          provider: null,
          pageJobId: null,
          pageResumeId: null,
          stepId: null,
          unified: true,
          forceTodayPlanSuggestOnly: false,
          taskExtraTools: null,
          pastConversationsSearchEnabled: true,
          longTermMemoryEnabled: true,
          mintedProposalIds: new Set<string>(),
          todayPlanReceipts: new Map(),
          expiresAt: Date.now() + 60_000,
        }, name);
        if (!apiTool || !nativeTool) continue;
        const apiKeys = zodShapeKeys(apiTool.inputSchema);
        const nativeKeys = zodShapeKeys(nativeTool.inputSchema);
        if (name === "add_job") {
          // The API path additionally exposes transcript-anchor spans because
          // it owns live UIMessage history. The native bridge deliberately
          // projects the same base schema without those two API-only keys;
          // any other key drift fails here.
          expect(apiKeys.filter((key) => key !== "jobDescriptionStart" && key !== "jobDescriptionEnd")).toEqual(nativeKeys);
        } else {
          expect(nativeKeys).toEqual(apiKeys);
        }
      }
    }
  });

  it("fails closed when a non-readonly native tool lacks an explicit approval class", () => {
    const writeTools = [
      ...NATIVE_BUSINESS_CORE_WRITE_TOOLS,
      ...NOTION_WRITE_TOOL_NAMES,
      ...FEISHU_WRITE_TOOL_NAMES,
    ];
    const explicitNone = new Set(["review_resume", "match_job"]);
    for (const name of writeTools) {
      for (const mode of CANONICAL_MATRIX) {
        for (const permissionMode of PERMISSIONS) {
          const approval = agentToolApproval(name, mode.freshNativeFull, permissionMode);
          if (name === "match_job" && mode.freshNativeFull) {
            expect(approval).toBe("always");
          } else if (explicitNone.has(name)) {
            expect(approval).toBe("none");
          } else if (name === "add_job" || name === "today_plan") {
            expect(approval === "conditional" || approval === "none").toBe(true);
          } else {
            expect(approval).toBe("always");
          }
        }
      }
    }
  });

  it("keeps the local durable proposal write layer inside the native write surface", () => {
    const nativeWrites = new Set([
      ...NATIVE_BUSINESS_CORE_WRITE_TOOLS,
      ...NOTION_WRITE_TOOL_NAMES,
      ...FEISHU_WRITE_TOOL_NAMES,
    ]);
    expect(LOCAL_PROPOSAL_WRITE_TOOLS.length).toBeGreaterThan(0);
    for (const name of LOCAL_PROPOSAL_WRITE_TOOLS) {
      expect(nativeWrites.has(name)).toBe(true);
      expect(validateLocalProposalInput(name, {})).not.toBeNull();
    }
    // review_resume intentionally remains direct-write; Notion/Feishu writes
    // remain detached-external proposals rather than local durable proposals.
    expect(LOCAL_PROPOSAL_WRITE_TOOLS).not.toContain("review_resume");
    for (const name of [...NOTION_WRITE_TOOL_NAMES, ...FEISHU_WRITE_TOOL_NAMES]) {
      expect(LOCAL_PROPOSAL_WRITE_TOOLS).not.toContain(name);
    }
  });
});
