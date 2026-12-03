import { createHash } from "node:crypto";
import { asSchema, type ModelMessage, type ToolSet } from "ai";

export type TurnPrefixMetrics = {
  systemChars: number;
  toolChars: number;
  messageChars: number;
  prefixChanged: boolean;
  systemHash: string;
  toolsHash: string;
  systemChanged: boolean;
  toolsChanged: boolean;
  cacheBreakWarning: boolean;
};

type PrefixState = {
  prefixHash: string;
  systemHash: string;
  toolsHash: string;
  lastCacheReadTokens?: number;
  lastTurnAtMs: number;
};

// Providers reuse KV cache only while leading prefix bytes (tools[] + system)
// stay identical across requests. Keyed by conversation when supplied, otherwise
// by user. Process-local diagnostic state.
const lastPrefixState = new Map<string, PrefixState>();

const CACHE_TTL_DIAGNOSTIC_MS = 60 * 60_000;

function sha1(value: string): string {
  return createHash("sha1").update(value).digest("hex");
}

function canonicalJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalJson);
  if (!value || typeof value !== "object") return value;
  const obj = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(obj).sort()) {
    sorted[key] = canonicalJson(obj[key]);
  }
  return sorted;
}

// Deterministic tool material: sorted lexicographically by tool name with
// canonical JSON schema key ordering so equivalent toolsets hash identically.
function toolMaterial(tools: ToolSet): string {
  return Object.entries(tools)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, tool]) => {
      const schema = JSON.stringify(
        canonicalJson(asSchema(tool.inputSchema).jsonSchema),
      );
      return `${name}\n${tool.description ?? ""}\n${schema}`;
    })
    .join("\n");
}

export function measureTurnPrefix(args: {
  userId: string;
  conversationId?: string;
  system: string;
  tools: ToolSet;
  modelMessages: ModelMessage[];
  cacheReadInputTokens?: number;
  nowMs?: number;
}): TurnPrefixMetrics {
  const material = toolMaterial(args.tools);
  const systemHash = sha1(args.system);
  const toolsHash = sha1(material);
  const prefixHash = sha1(`${systemHash}\n${toolsHash}`);
  const nowMs = args.nowMs ?? Date.now();
  const key = args.conversationId
    ? `${args.userId}:${args.conversationId}`
    : args.userId;
  const previous = lastPrefixState.get(key);

  const systemChanged =
    previous !== undefined && previous.systemHash !== systemHash;
  const toolsChanged =
    previous !== undefined && previous.toolsHash !== toolsHash;
  const prefixChanged =
    previous !== undefined && previous.prefixHash !== prefixHash;

  const withinTtl =
    previous !== undefined && nowMs - previous.lastTurnAtMs < CACHE_TTL_DIAGNOSTIC_MS;
  const cacheReadDropped =
    withinTtl &&
    typeof args.cacheReadInputTokens === "number" &&
    typeof previous?.lastCacheReadTokens === "number" &&
    previous.lastCacheReadTokens > 0 &&
    args.cacheReadInputTokens < previous.lastCacheReadTokens * 0.5;

  const cacheBreakWarning = Boolean((withinTtl && prefixChanged) || cacheReadDropped);

  lastPrefixState.set(key, {
    prefixHash,
    systemHash,
    toolsHash,
    lastCacheReadTokens:
      args.cacheReadInputTokens ?? previous?.lastCacheReadTokens,
    lastTurnAtMs: nowMs,
  });

  return {
    systemChars: args.system.length,
    toolChars: material.length,
    messageChars: JSON.stringify(args.modelMessages).length,
    prefixChanged,
    systemHash,
    toolsHash,
    systemChanged,
    toolsChanged,
    cacheBreakWarning,
  };
}
