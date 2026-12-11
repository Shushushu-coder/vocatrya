// @vitest-environment node
import { describe, it, expect, beforeEach, vi } from "vitest";
import { AIBusinessError, BYOK_BACKEND_KIND } from "@/lib/ai/connections";
import {
  parseConversationContext,
  serializeConversationContext,
} from "@/lib/agent/conversationContext";
import { agentErrorEnvelope } from "@/lib/agent/errors";
import {
  humanizeChatTransportError,
  readAgentChatError,
} from "@/lib/agent/chatTransport";

const mock = vi.hoisted(() => ({
  resolveBusinessAIConfig: vi.fn(),
  nativeReadinessReport: vi.fn(),
  checkStreamingTurnReadiness: vi.fn(),
  findConnection: vi.fn(),
}));

vi.mock("@/lib/ai/assignments", () => ({
  resolveBusinessAIConfig: (...a: unknown[]) => mock.resolveBusinessAIConfig(...a),
}));
vi.mock("@/lib/agent/nativeSession.server", () => ({
  ACCOUNT_BUSINESS_MCP_PATH: "ACCOUNT_BUSINESS_MCP_V1",
  APP_PATH: "APP_ORCHESTRATED",
  NATIVE_PATH: "NATIVE_CODEX_V1",
  nativeReadinessReport: (...a: unknown[]) => mock.nativeReadinessReport(...a),
}));
vi.mock("@/lib/ai/streaming-execution", () => ({
  checkStreamingTurnReadiness: (...a: unknown[]) =>
    mock.checkStreamingTurnReadiness(...a),
}));

import { resolveUnifiedStepConfig } from "@/lib/agent/unifiedModelResolver.server";

const fakeDb = {
  aIConnection: {
    findFirst: (...a: unknown[]) => mock.findConnection(...a),
  },
} as never;

describe("1A — Codex default native path in Unified Multi-Agent Chat", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mock.checkStreamingTurnReadiness.mockResolvedValue(undefined);
    mock.resolveBusinessAIConfig.mockResolvedValue({
      status: "RESOLVED",
      source: "GLOBAL_DEFAULT",
      connectionId: "conn-codex",
      model: "gpt-6-luna",
      provider: "OPENAI",
      backendKind: "CODEX_RUNTIME",
    });
    mock.findConnection.mockResolvedValue({
      id: "conn-codex",
      status: "CONNECTED",
      backendKind: "CODEX_RUNTIME",
      provider: "OPENAI",
      displayName: "Codex Account",
      authType: "ACCOUNT_LOGIN",
      credentialRef: null,
      runtimeProfileRef: "rp_11111111-1111-4111-8111-111111111111",
      accountIdentity: "user@example.com",
      archivedAt: null,
    });
  });

  it("defaults Codex ACCOUNT_LOGIN roles to NATIVE_CODEX_V1 without opt-in flags", async () => {
    mock.nativeReadinessReport.mockResolvedValue({
      ok: true,
      connection: { id: "conn-codex" },
      runtimeVersion: "0.170.0",
      configHash: "abc",
    });
    const target = await resolveUnifiedStepConfig(
      "u1",
      { role: "pilot", objective: "Add job" },
      { conversationId: "c1" },
      fakeDb,
    );
    expect(target.executionPath).toBe("NATIVE_CODEX_V1");
    expect(mock.nativeReadinessReport).toHaveBeenCalledWith(
      "u1",
      "conn-codex",
      "gpt-6-luna",
      fakeDb,
    );
    expect(mock.checkStreamingTurnReadiness).not.toHaveBeenCalled();
  });

  it("fails closed with NATIVE_SESSION_UNAVAILABLE and details when Codex runtime is unready — never silently downgrades", async () => {
    const details = {
      reason: "RUNTIME_VERSION_MISMATCH",
      runtimeVersion: "0.160.0",
      requiredVersion: "0.165.0",
      model: "gpt-6-luna",
      models: ["gpt-6-luna"],
      verifiedVersions: ["0.170.0"],
    };
    mock.nativeReadinessReport.mockResolvedValue({ ok: false, details });

    await expect(
      resolveUnifiedStepConfig(
        "u1",
        { role: "insight", objective: "Review resume" },
        { conversationId: "c1" },
        fakeDb,
      ),
    ).rejects.toMatchObject({
      code: "NATIVE_SESSION_UNAVAILABLE",
      details,
    });
    expect(mock.checkStreamingTurnReadiness).not.toHaveBeenCalled();
  });

  it("surfaces REAUTH_REQUIRED and CONNECTION_DISCONNECTED honestly instead of downgrading", async () => {
    mock.findConnection.mockResolvedValueOnce({
      id: "conn-codex",
      status: "REAUTH_REQUIRED",
      backendKind: "CODEX_RUNTIME",
      provider: "OPENAI",
      displayName: "Codex Account",
      authType: "ACCOUNT_LOGIN",
      credentialRef: null,
      runtimeProfileRef: "rp_11111111-1111-4111-8111-111111111111",
      accountIdentity: "user@example.com",
      archivedAt: null,
    });
    await expect(
      resolveUnifiedStepConfig(
        "u1",
        { role: "pilot", objective: "Hi" },
        { conversationId: "c1" },
        fakeDb,
      ),
    ).rejects.toMatchObject({ code: "REAUTH_REQUIRED" });
    expect(mock.nativeReadinessReport).not.toHaveBeenCalled();
    expect(mock.checkStreamingTurnReadiness).not.toHaveBeenCalled();
  });

  it("fails Codex legacy/app-orchestrated opt-out explicitly instead of silently running without tools", async () => {
    await expect(
      resolveUnifiedStepConfig(
        "u1",
        { role: "pilot", objective: "Fallback check" },
        { conversationId: "c1", forceAppOrchestrated: true },
        fakeDb,
      ),
    ).rejects.toMatchObject({
      code: "NATIVE_SESSION_UNAVAILABLE",
      details: {
        reason: "APP_ORCHESTRATED_UNSUPPORTED",
        connectionDisplayName: "Codex Account",
      },
    });
    expect(mock.nativeReadinessReport).not.toHaveBeenCalled();
    expect(mock.checkStreamingTurnReadiness).not.toHaveBeenCalled();
  });

  it("keeps BYOK and non-Codex connections on APP_ORCHESTRATED in mixed-role conversations", async () => {
    mock.resolveBusinessAIConfig.mockResolvedValue({
      status: "RESOLVED",
      source: "BUSINESS_ASSIGNMENT",
      connectionId: "conn-deepseek",
      model: "deepseek-chat",
      provider: "DEEPSEEK",
      backendKind: BYOK_BACKEND_KIND,
    });
    mock.findConnection.mockResolvedValue({
      id: "conn-deepseek",
      status: "CONNECTED",
      backendKind: BYOK_BACKEND_KIND,
      provider: "DEEPSEEK",
      displayName: "DeepSeek BYOK",
      authType: "API_KEY",
      credentialRef: "11111111-1111-4111-8111-111111111111",
      runtimeProfileRef: null,
      accountIdentity: null,
      archivedAt: null,
    });
    const target = await resolveUnifiedStepConfig(
      "u1",
      { role: "reflect", objective: "Debrief interview" },
      { conversationId: "c1" },
      fakeDb,
    );
    expect(target.executionPath).toBe("APP_ORCHESTRATED");
    expect(mock.nativeReadinessReport).not.toHaveBeenCalled();
    expect(mock.checkStreamingTurnReadiness).toHaveBeenCalledTimes(1);
  });

  it("routes non-Codex ACCOUNT_LOGIN connections to the single-turn business MCP path", async () => {
    mock.resolveBusinessAIConfig.mockResolvedValue({
      status: "RESOLVED",
      source: "GLOBAL_DEFAULT",
      connectionId: "conn-devin",
      model: "swe-2",
      provider: "DEVIN",
      backendKind: "DEVIN_RUNTIME",
    });
    mock.findConnection.mockResolvedValue({
      id: "conn-devin",
      status: "CONNECTED",
      backendKind: "DEVIN_RUNTIME",
      provider: "DEVIN",
      displayName: "Devin Workstation",
      authType: "ACCOUNT_LOGIN",
      credentialRef: null,
      runtimeProfileRef: "rp_22222222-2222-4222-8222-222222222222",
      accountIdentity: "devin@example.com",
      archivedAt: null,
    });

    const target = await resolveUnifiedStepConfig(
      "u1",
      { role: "voca", objective: "Create today's plan" },
      { conversationId: "c-devin" },
      fakeDb,
    );

    expect(target.executionPath).toBe("ACCOUNT_BUSINESS_MCP_V1");
    expect(target.connectionDisplayName).toBe("Devin Workstation");
    expect(mock.nativeReadinessReport).not.toHaveBeenCalled();
    expect(mock.checkStreamingTurnReadiness).toHaveBeenCalledWith(
      expect.objectContaining({
        model: "swe-2",
        requireBusinessMcp: true,
      }),
    );
  });

  it("annotates business-turn preflight failures with the safe connection display name", async () => {
    mock.resolveBusinessAIConfig.mockResolvedValue({
      status: "RESOLVED",
      source: "GLOBAL_DEFAULT",
      connectionId: "conn-devin",
      model: "swe-2",
      provider: "DEVIN",
      backendKind: "DEVIN_RUNTIME",
    });
    mock.findConnection.mockResolvedValue({
      id: "conn-devin",
      status: "CONNECTED",
      backendKind: "DEVIN_RUNTIME",
      provider: "DEVIN",
      displayName: "Devin Workstation",
      authType: "ACCOUNT_LOGIN",
      credentialRef: null,
      runtimeProfileRef: "rp_22222222-2222-4222-8222-222222222222",
      accountIdentity: "devin@example.com",
      archivedAt: null,
    });
    mock.checkStreamingTurnReadiness.mockRejectedValue(
      new AIBusinessError("TOOL_BRIDGE_UNAVAILABLE", "bridge missing"),
    );

    await expect(
      resolveUnifiedStepConfig(
        "u1",
        { role: "voca", objective: "Create today's plan" },
        { conversationId: "c-devin" },
        fakeDb,
      ),
    ).rejects.toMatchObject({
      code: "TOOL_BRIDGE_UNAVAILABLE",
      details: { connectionDisplayName: "Devin Workstation" },
    });
  });

  it("persists forceAppOrchestrated through conversation context serialization and preserves error details over transport", () => {
    const raw = serializeConversationContext({
      version: 1,
      items: [],
      permissionMode: "rules",
      forceAppOrchestrated: true,
    });
    expect(parseConversationContext(raw)).toEqual({
      version: 1,
      items: [],
      permissionMode: "rules",
      forceAppOrchestrated: true,
    });

    const err = new AIBusinessError(
      "NATIVE_SESSION_UNAVAILABLE",
      "unavailable",
      undefined,
      { reason: "RUNTIME_NOT_READY", requiredVersion: "0.165.0" },
    );
    const wire = JSON.stringify(agentErrorEnvelope(err));
    const humanized = humanizeChatTransportError(new Error(wire));
    expect(readAgentChatError(humanized)).toMatchObject({
      code: "NATIVE_SESSION_UNAVAILABLE",
      details: { reason: "RUNTIME_NOT_READY", requiredVersion: "0.165.0" },
    });
  });

  it("routes explicit Codex model-picker selection to NATIVE_CODEX_V1 even when Settings default is BYOK", async () => {
    mock.resolveBusinessAIConfig.mockResolvedValue({
      status: "RESOLVED",
      source: "GLOBAL_DEFAULT",
      connectionId: "conn-deepseek",
      model: "deepseek-chat",
      provider: "DEEPSEEK",
      backendKind: BYOK_BACKEND_KIND,
    });
    mock.nativeReadinessReport.mockResolvedValue({
      ok: true,
      connection: { id: "conn-codex" },
      runtimeVersion: "0.165.0",
      configHash: "abc",
    });

    const target = await resolveUnifiedStepConfig(
      "u1",
      { role: "pilot", objective: "List jobs" },
      {
        conversationId: "c-explicit-codex",
        explicitSelection: { connectionId: "conn-codex", model: "gpt-5.4" },
      },
      fakeDb,
    );

    expect(mock.resolveBusinessAIConfig).not.toHaveBeenCalled();
    expect(target.connectionId).toBe("conn-codex");
    expect(target.model).toBe("gpt-5.4");
    expect(target.executionPath).toBe("NATIVE_CODEX_V1");
    expect(target.configSource).toBe("explicit");
    expect(mock.nativeReadinessReport).toHaveBeenCalledWith(
      "u1",
      "conn-codex",
      "gpt-5.4",
      fakeDb,
    );
    expect(mock.checkStreamingTurnReadiness).not.toHaveBeenCalled();
  });

  it("fails closed with NATIVE_SESSION_UNAVAILABLE when explicit Codex selection is unready", async () => {
    mock.nativeReadinessReport.mockResolvedValue({
      ok: false,
      details: { reason: "RUNTIME_NOT_READY", requiredVersion: "0.165.0" },
    });

    await expect(
      resolveUnifiedStepConfig(
        "u1",
        { role: "pilot", objective: "List jobs" },
        {
          conversationId: "c-explicit-codex-unready",
          explicitSelection: { connectionId: "conn-codex", model: "gpt-5.4" },
        },
        fakeDb,
      ),
    ).rejects.toMatchObject({ code: "NATIVE_SESSION_UNAVAILABLE" });
    expect(mock.resolveBusinessAIConfig).not.toHaveBeenCalled();
    expect(mock.checkStreamingTurnReadiness).not.toHaveBeenCalled();
  });

  it("honors explicit BYOK model-picker selection over Settings default", async () => {
    mock.findConnection.mockResolvedValue({
      id: "conn-deepseek",
      status: "CONNECTED",
      backendKind: BYOK_BACKEND_KIND,
      provider: "DEEPSEEK",
      displayName: "DeepSeek BYOK",
      authType: "API_KEY",
      credentialRef: "11111111-1111-4111-8111-111111111111",
      runtimeProfileRef: null,
      accountIdentity: null,
      archivedAt: null,
    });

    const target = await resolveUnifiedStepConfig(
      "u1",
      { role: "insight", objective: "Deep review" },
      {
        conversationId: "c-explicit-byok",
        explicitSelection: { connectionId: "conn-deepseek", model: "deepseek-reasoner" },
      },
      fakeDb,
    );

    expect(mock.resolveBusinessAIConfig).not.toHaveBeenCalled();
    expect(target.connectionId).toBe("conn-deepseek");
    expect(target.model).toBe("deepseek-reasoner");
    expect(target.executionPath).toBe("APP_ORCHESTRATED");
    expect(target.configSource).toBe("explicit");
    expect(mock.checkStreamingTurnReadiness).toHaveBeenCalledTimes(1);
  });
});
