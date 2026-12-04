vi.mock("@/auth", () => ({
  auth: vi.fn(),
}));

vi.mock("@/lib/api-key-resolver", () => ({
  resolveApiKey: vi.fn(),
}));

// NextResponse.json uses Response.json() internally; provide a working implementation
vi.mock("next/server", () => ({
  NextResponse: {
    json: (data: unknown, init?: { status?: number }) => ({
      status: init?.status ?? 200,
      json: async () => data,
    }),
  },
}));

import { GET } from "@/app/api/ai/openrouter/models/route";
import { auth } from "@/auth";
import { resolveApiKey } from "@/lib/api-key-resolver";

const makeReq = (url = "http://localhost/api/ai/openrouter/models") =>
  ({ nextUrl: new URL(url) }) as never;

describe("GET /api/ai/openrouter/models", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns 401 when no API key is configured", async () => {
    (auth as any).mockResolvedValue({ user: { id: "user-1" } });
    (resolveApiKey as any).mockResolvedValue(null);

    const response = await GET(makeReq());
    const data = await response.json();

    expect(response.status).toBe(401);
    expect(data.error).toContain("OpenRouter API key not configured");
  });

  it("returns model data on successful fetch", async () => {
    (auth as any).mockResolvedValue({ user: { id: "user-1" } });
    (resolveApiKey as any).mockResolvedValue("sk-or-valid");

    const mockModels = {
      data: [
        { id: "openai/gpt-4o", supported_parameters: ["tools", "temperature"] },
        { id: "google/gemini-flash", supported_parameters: ["tools"] },
      ],
    };
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => mockModels,
    });

    const response = await GET(makeReq());
    const data = await response.json();

    expect(response.status).toBe(200);
    expect(data).toEqual(mockModels);
    expect(global.fetch).toHaveBeenCalledWith(
      "https://openrouter.ai/api/v1/models",
      expect.objectContaining({
        headers: { Authorization: "Bearer sk-or-valid" },
        signal: expect.any(AbortSignal),
      }),
    );
  });

  it("filters out OpenRouter models that do not support tools by default", async () => {
    (auth as any).mockResolvedValue({ user: { id: "user-1" } });
    (resolveApiKey as any).mockResolvedValue("sk-or-valid");
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        data: [
          { id: "openai/gpt-4o", supported_parameters: ["tools"] },
          { id: "legacy/no-tools-model", supported_parameters: ["temperature"] },
          { id: "legacy/missing-params" },
        ],
      }),
    });

    const response = await GET(makeReq());
    const data = await response.json();

    expect(response.status).toBe(200);
    expect(data.data).toEqual([
      { id: "openai/gpt-4o", supported_parameters: ["tools"] },
    ]);
  });

  it("returns all models when includeUnsupported=1 is requested", async () => {
    (auth as any).mockResolvedValue({ user: { id: "user-1" } });
    (resolveApiKey as any).mockResolvedValue("sk-or-valid");
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        data: [
          { id: "openai/gpt-4o", supported_parameters: ["tools"] },
          { id: "legacy/no-tools-model", supported_parameters: ["temperature"] },
        ],
      }),
    });

    const response = await GET(makeReq("http://localhost/api/ai/openrouter/models?includeUnsupported=1"));
    const data = await response.json();

    expect(response.status).toBe(200);
    expect(data.data).toHaveLength(2);
  });

  it("passes the resolved API key as a Bearer token", async () => {
    (auth as any).mockResolvedValue({ user: { id: "user-1" } });
    (resolveApiKey as any).mockResolvedValue("sk-or-my-key");
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ data: [] }),
    });

    await GET(makeReq());

    expect(global.fetch).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        headers: { Authorization: "Bearer sk-or-my-key" },
      }),
    );
  });

  it("returns the upstream status code when OpenRouter fetch fails", async () => {
    (auth as any).mockResolvedValue({ user: { id: "user-1" } });
    (resolveApiKey as any).mockResolvedValue("sk-or-valid");
    global.fetch = vi.fn().mockResolvedValue({ ok: false, status: 503 });

    const response = await GET(makeReq());
    const data = await response.json();

    expect(response.status).toBe(503);
    expect(data.error).toBe("Failed to fetch OpenRouter models");
  });

  it("returns 500 on unexpected fetch error", async () => {
    (auth as any).mockResolvedValue({ user: { id: "user-1" } });
    (resolveApiKey as any).mockResolvedValue("sk-or-valid");
    global.fetch = vi.fn().mockRejectedValue(new Error("Network failure"));

    const response = await GET(makeReq());

    expect(response.status).toBe(500);
  });

  it("handles missing session by passing undefined userId to resolveApiKey", async () => {
    (auth as any).mockResolvedValue(null);
    (resolveApiKey as any).mockResolvedValue(undefined);

    const response = await GET(makeReq());

    expect(response.status).toBe(401);
    expect(resolveApiKey).toHaveBeenCalledWith(undefined, "openrouter");
  });

  it("resolves the API key using the authenticated user's id", async () => {
    (auth as any).mockResolvedValue({ user: { id: "user-42" } });
    (resolveApiKey as any).mockResolvedValue(null);

    await GET(makeReq());

    expect(resolveApiKey).toHaveBeenCalledWith("user-42", "openrouter");
  });
});
