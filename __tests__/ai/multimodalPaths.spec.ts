import { describe, expect, it, vi } from "vitest";
import {
  decodeMediaDataUrl,
  normalizeMediaType,
  sniffMediaType,
  type AIMediaAttachment,
} from "@/lib/ai/media";
import { buildByokModelInput } from "@/lib/ai/byok-execution";
import { ManagedGatewayRuntime } from "../../services/managed-ai/src/gateway";
import { AgentChatRequestSchema } from "@/models/agent.schema";

const PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const PNG_URL = `data:image/png;base64,${PNG_B64}`;

const WAV_B64 = Buffer.from([
  0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45,
]).toString("base64");
const WAV_URL = `data:audio/wav;base64,${WAV_B64}`;

const MP4_B64 = Buffer.from([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32,
]).toString("base64");
const MP4_URL = `data:video/mp4;base64,${MP4_B64}`;

const ATTACHMENTS: AIMediaAttachment[] = [
  { type: "image", mediaType: "image/png", dataUrl: PNG_URL, name: "post.png" },
  { type: "audio", mediaType: "audio/wav", dataUrl: WAV_URL, name: "memo.wav" },
  { type: "video", mediaType: "video/mp4", dataUrl: MP4_URL, name: "demo.mp4" },
];

describe("multimodal media contract", () => {
  it("normalizes and sniffs image, audio, and video types", () => {
    expect(normalizeMediaType("audio/mp3", "a.mp3")).toBe("audio/mpeg");
    expect(normalizeMediaType("", "clip.mov")).toBe("video/quicktime");
    expect(decodeMediaDataUrl(PNG_URL, 5 * 1024 * 1024)?.kind).toBe("image");
    expect(decodeMediaDataUrl(WAV_URL, 20 * 1024 * 1024)?.kind).toBe("audio");
    expect(decodeMediaDataUrl(MP4_URL, 20 * 1024 * 1024)?.kind).toBe("video");
    expect(sniffMediaType(new Uint8Array(Buffer.from("not media")))).toBeNull();
  });

  it("builds multimodal AI SDK messages for BYOK across image, audio, and video", () => {
    expect(buildByokModelInput("hello")).toEqual({ prompt: "hello" });

    const out = buildByokModelInput("analyze", ATTACHMENTS);
    expect("messages" in out).toBe(true);
    if ("messages" in out) {
      const content = out.messages[0].content as Array<Record<string, unknown>>;
      expect(content).toHaveLength(4);
      expect(content[0]).toEqual({ type: "text", text: "analyze" });
      expect(content[1]).toMatchObject({ type: "image", mediaType: "image/png" });
      expect(content[2]).toMatchObject({ type: "file", mediaType: "audio/wav", filename: "memo.wav" });
      expect(content[3]).toMatchObject({ type: "file", mediaType: "video/mp4", filename: "demo.mp4" });
    }
  });

  it("sends OpenAI-compatible multimodal content parts through ManagedGatewayRuntime", async () => {
    let capturedBody: Record<string, unknown> | null = null;
    const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body ?? "{}"));
      return new Response(
        JSON.stringify({
          model: "gpt-4o",
          choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 2 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const gateway = new ManagedGatewayRuntime(
      { baseUrl: "https://example.invalid/v1", apiKey: "test-key" },
      fetchMock as unknown as typeof fetch,
    );
    const binding = {
      id: "bind_1",
      hostedUserId: "u1",
      business: "CAREER_DIALOGUE",
      resourceKey: "conv:1",
      modelKey: "gpt-4o",
      upstreamModelId: "gpt-4o",
      allowedModelAliases: [],
      mappingRevision: "r1",
      adapterContractRevision: "managed-gateway-v1",
      maxInputTokens: 100000,
      maxOutputTokens: 2048,
      createdAt: new Date().toISOString(),
    };
    await gateway.generateText(binding, {
      bindingId: "bind_1",
      modelKey: "gpt-4o",
      prompt: "describe all",
      attachments: ATTACHMENTS,
      operationId: "op1",
      invocationKey: "op1:0",
      attemptIndex: 0,
    });

    const messages = (capturedBody as unknown as { messages: Array<{ content: unknown }> }).messages;
    expect(Array.isArray(messages[0].content)).toBe(true);
    const parts = messages[0].content as Array<Record<string, unknown>>;
    expect(parts[0]).toEqual({ type: "text", text: "describe all" });
    expect(parts[1]).toEqual({ type: "image_url", image_url: { url: PNG_URL } });
    expect(parts[2]).toEqual({ type: "input_audio", input_audio: { data: WAV_B64, format: "wav" } });
    expect(parts[3]).toEqual({ type: "video_url", video_url: { url: MP4_URL } });
  });

  it("accepts transient wire attachments on regenerate and retry_step schemas and rejects retired reanswer", () => {
    const base = { conversationId: "conv-1", expectedRevision: 2, requestId: "req-1" };
    expect(
      AgentChatRequestSchema.safeParse({
        ...base,
        operation: "regenerate",
        targetMessageId: "a1",
        attachments: [ATTACHMENTS[0]],
      }).success,
    ).toBe(true);
    // VOCA-S3 retired the 3-role reanswer operation from AgentChatRequestSchema.
    expect(
      AgentChatRequestSchema.safeParse({
        ...base,
        operation: "reanswer",
        targetMessageId: "a1",
        role: "insight",
        attachments: [ATTACHMENTS[0]],
      }).success,
    ).toBe(false);
    expect(
      AgentChatRequestSchema.safeParse({
        ...base,
        operation: "retry_step",
        turnId: "t1",
        stepIndex: 0,
        attachments: [ATTACHMENTS[0]],
      }).success,
    ).toBe(true);
    // Rejects unknown extra keys on wire attachments (strict contract)
    expect(
      AgentChatRequestSchema.safeParse({
        ...base,
        operation: "regenerate",
        targetMessageId: "a1",
        attachments: [{ ...ATTACHMENTS[0], extra: "nope" }],
      }).success,
    ).toBe(false);
  });
});
