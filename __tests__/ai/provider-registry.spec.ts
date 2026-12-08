import { PROVIDER_REGISTRY, AI_PROVIDERS } from "@/lib/ai/provider-registry";

describe("AI_PROVIDERS", () => {
  it("includes openrouter", () => {
    expect(AI_PROVIDERS).toContain("openrouter");
  });

  it("contains exactly 5 providers", () => {
    expect(AI_PROVIDERS).toHaveLength(5);
  });

  it("contains ollama, openai, deepseek, openrouter, gemini", () => {
    expect(AI_PROVIDERS).toEqual(
      expect.arrayContaining([
        "ollama",
        "openai",
        "deepseek",
        "openrouter",
        "gemini",
      ]),
    );
  });
});

describe("PROVIDER_REGISTRY – openrouter entry", () => {
  const entry = PROVIDER_REGISTRY.openrouter;

  it("exists in the registry", () => {
    expect(entry).toBeDefined();
  });

  it("has id 'openrouter'", () => {
    expect(entry.id).toBe("openrouter");
  });

  it("has displayName 'OpenRouter'", () => {
    expect(entry.displayName).toBe("OpenRouter");
  });

  it("uses api-key credential type", () => {
    expect(entry.credentialType).toBe("api-key");
  });

  it("is categorized as cloud", () => {
    expect(entry.category).toBe("cloud");
  });

  it("uses OPENROUTER_API_KEY env var", () => {
    expect(entry.envVar).toBe("OPENROUTER_API_KEY");
  });

  it("has correct modelsEndpoint", () => {
    expect(entry.modelsEndpoint).toBe("openrouter/models");
  });

  it("does not require a running check", () => {
    expect(entry.requiresRunningCheck).toBe(false);
  });

  it("does not support keepAlive", () => {
    expect(entry.supportsKeepAlive).toBe(false);
  });

  it("has password input type", () => {
    expect(entry.keyConfig.inputType).toBe("password");
  });

  it("marks key as sensitive", () => {
    expect(entry.keyConfig.sensitive).toBe(true);
  });

  it("placeholder starts with sk-or-", () => {
    expect(entry.keyConfig.placeholder).toMatch(/^sk-or-/);
  });

  it("has no defaultCredential", () => {
    expect(entry.defaultCredential).toBeUndefined();
  });

  describe("parseModelsResponse", () => {
    it("filters to models supporting tools and sorts alphabetically", () => {
      const data = {
        data: [
          { id: "mistral/mistral-7b", supported_parameters: ["tools"] },
          { id: "anthropic/claude-2", supported_parameters: ["tools"] },
          { id: "openai/gpt-4", supported_parameters: ["tools"] },
          { id: "no-tools/model", supported_parameters: ["temperature"] },
        ],
      };
      expect(entry.parseModelsResponse!(data)).toEqual([
        "anthropic/claude-2",
        "mistral/mistral-7b",
        "openai/gpt-4",
      ]);
    });

    it("returns empty array when data property is missing", () => {
      expect(entry.parseModelsResponse!({})).toEqual([]);
    });

    it("returns empty array when data.data is empty", () => {
      expect(entry.parseModelsResponse!({ data: [] })).toEqual([]);
    });

    it("returns a single tool-capable model correctly", () => {
      const data = {
        data: [{ id: "openai/gpt-4o", supported_parameters: ["tools"] }],
      };
      expect(entry.parseModelsResponse!(data)).toEqual(["openai/gpt-4o"]);
    });

    it("sorts multiple tool-capable models alphabetically", () => {
      const data = {
        data: [
          { id: "z-model", supported_parameters: ["tools"] },
          { id: "a-model", supported_parameters: ["tools"] },
          { id: "m-model", supported_parameters: ["tools"] },
        ],
      };
      expect(entry.parseModelsResponse!(data)).toEqual([
        "a-model",
        "m-model",
        "z-model",
      ]);
    });

    it("handles models with slash-separated provider/name format", () => {
      const data = {
        data: [
          { id: "google/gemini-pro", supported_parameters: ["tools"] },
          { id: "anthropic/claude-3-opus", supported_parameters: ["tools"] },
          { id: "meta-llama/llama-3-8b", supported_parameters: ["tools"] },
        ],
      };
      const result = entry.parseModelsResponse!(data);
      expect(result).toEqual([
        "anthropic/claude-3-opus",
        "google/gemini-pro",
        "meta-llama/llama-3-8b",
      ]);
    });
  });
});
