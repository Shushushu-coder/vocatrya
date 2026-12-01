// @vitest-environment node
import type { UIMessage } from "ai";
import {
  clearManagedPreflightCache,
  getCachedManagedBinding,
  getCachedManagedCatalog,
  invalidateManagedPreflightCacheForUser,
  MANAGED_BINDING_CACHE_TTL_MS,
  MANAGED_CATALOG_CACHE_TTL_MS,
  setCachedManagedBinding,
  setCachedManagedCatalog,
} from "@/lib/ai/managed-preflight-cache";
import { prepareCareerDialogueTurn } from "@/lib/agent/careerDialogueTurn";
import { executeByokConnectionText } from "@/lib/ai/byok-execution";
import { executeManagedText } from "@/lib/ai/managed-dispatch";

const userMsg = (text: string): UIMessage =>
  ({ id: "u-1", role: "user", parts: [{ type: "text", text }] }) as UIMessage;

describe("managed preflight cache & same-turn catalog dedup", () => {
  beforeEach(() => {
    clearManagedPreflightCache();
  });

  it("caches catalog and bindings within TTL and invalidates per user", () => {
    const now = 1_000_000;
    const snap = {
      revision: "rev-1",
      models: [
        {
          modelKey: "vocatrya-fast",
          displayName: "Fast",
          enabled: true,
          available: true,
          capabilities: { text: true, streaming: true, structuredOutput: true, tools: false },
        },
      ],
    };
    setCachedManagedCatalog("u1", snap, now);
    expect(getCachedManagedCatalog("u1", now + 5_000)).toEqual(snap);
    expect(getCachedManagedCatalog("u1", now + MANAGED_CATALOG_CACHE_TTL_MS + 1)).toBeNull();

    const bindInput = {
      userId: "u1",
      connectionId: "conn-m",
      model: "vocatrya-fast",
      business: "CAREER_DIALOGUE",
      resourceKey: "conversation:c1",
    };
    const prov = {
      schemaVersion: 1 as const,
      managedBindingId: "b1",
      requestedModelKey: "vocatrya-fast",
      upstreamModelId: "up-1",
      mappingRevision: "r1",
      adapterContractRevision: "managed-gateway-v1",
    };
    setCachedManagedBinding(bindInput, prov, now);
    expect(getCachedManagedBinding(bindInput, now + 10_000)).toEqual(prov);
    expect(getCachedManagedBinding(bindInput, now + MANAGED_BINDING_CACHE_TTL_MS + 1)).toBeNull();

    setCachedManagedCatalog("u1", snap, now);
    setCachedManagedBinding(bindInput, prov, now);
    invalidateManagedPreflightCacheForUser("u1");
    expect(getCachedManagedCatalog("u1", now)).toBeNull();
    expect(getCachedManagedBinding(bindInput, now)).toBeNull();
  });

  it("skips duplicate catalog fetch in prepareCareerDialogueTurn when structuredVerified is true", async () => {
    const catalog = vi.fn(async () => ({
      revision: "rev-1",
      models: [
        {
          modelKey: "vocatrya-fast",
          displayName: "Fast",
          enabled: true,
          available: true,
          capabilities: { text: true, streaming: true, structuredOutput: true, tools: false },
        },
      ],
    }));

    const res = await prepareCareerDialogueTurn({
      messages: [userMsg("帮我添加这个职位")],
      connection: { backendKind: "MANAGED_GATEWAY", provider: "VOCATRYA" },
      managed: {
        userId: "u1",
        model: "vocatrya-fast",
        managedClient: { catalog } as never,
        structuredVerified: true,
      },
    });
    expect(res.ok).toBe(true);
    expect(catalog).not.toHaveBeenCalled();

    const resUnverified = await prepareCareerDialogueTurn({
      messages: [userMsg("帮我添加这个职位")],
      connection: { backendKind: "MANAGED_GATEWAY", provider: "VOCATRYA" },
      managed: {
        userId: "u1",
        model: "vocatrya-fast",
        managedClient: { catalog } as never,
      },
    });
    expect(resUnverified.ok).toBe(true);
    expect(catalog).toHaveBeenCalledTimes(1);
  });

  it("invalidates managed preflight cache when hosted provenance mismatches", async () => {
    const snap = {
      revision: "rev-1",
      models: [
        {
          modelKey: "vocatrya-fast",
          displayName: "Fast",
          enabled: true,
          available: true,
          capabilities: { text: true, streaming: true, structuredOutput: true, tools: false },
        },
      ],
    };
    setCachedManagedCatalog("u-prov", snap);
    expect(getCachedManagedCatalog("u-prov")).toEqual(snap);

    const expectedProv = {
      schemaVersion: 1 as const,
      managedBindingId: "b-1",
      requestedModelKey: "vocatrya-fast",
      upstreamModelId: "up-1",
      mappingRevision: "r1",
      adapterContractRevision: "managed-gateway-v1",
    };
    const fakeClient = {
      generateText: vi.fn(async () => ({
        text: "ok",
        provenance: { ...expectedProv, mappingRevision: "r2" },
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      })),
    };

    await expect(
      executeManagedText(
        {
          userId: "u-prov",
          model: "vocatrya-fast",
          prompt: "hello",
          operationId: "op-prov-1",
          managedAiProvenance: expectedProv,
        },
        fakeClient as never,
      ),
    ).rejects.toMatchObject({ code: "MANAGED_PROVENANCE_INVALID" });

    expect(getCachedManagedCatalog("u-prov")).toBeNull();
  });

  it("passes disableReasoning providerOptions for deepseek, ollama, google and openai in BYOK", async () => {
    const generate = vi.fn(async () => ({ text: "ok", finishReason: "stop" }));
    const db = {
      apiKey: {
        findFirst: vi.fn(async () => ({ id: "k1", encryptedKey: "sk-test", iv: "" })),
        update: vi.fn(async () => ({})),
      },
    };
    await executeByokConnectionText(
      {
        userId: "u1",
        connection: { id: "c1", provider: "DEEPSEEK", credentialRef: "k1" },
        model: "deepseek-reasoner",
        prompt: "route",
        disableReasoning: true,
        maxOutputTokens: 160,
      },
      { dbClient: db as never, generateTextImpl: generate as never },
    );
    expect(generate).toHaveBeenCalledWith(
      expect.objectContaining({
        maxOutputTokens: 160,
        providerOptions: {
          google: { thinkingConfig: { thinkingBudget: 0 } },
          openai: { reasoningEffort: "low" },
          deepseek: { thinking: { type: "disabled" } },
          ollama: { think: false },
        },
      }),
    );
  });
});
