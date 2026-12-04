import "server-only";

import { createHash } from "node:crypto";
import type { ModelMessage, ToolSet, UIMessage } from "ai";

/**
 * Process-local hot-prefix snapshot for §4.4 cache-sharing forked summaries.
 *
 * This is not conversation state and is never persisted into messages[]: it
 * only remembers the exact system/tools/model-message prefix already sent for
 * a turn so a soon-after compaction can fork from that warm prefix. A restart
 * or stale transcript conservatively misses the fork and uses the independent
 * summary channel.
 */
export type ConversationSummaryForkSnapshot = {
  connectionId: string;
  provider: string;
  backendKind: string;
  modelName: string;
  system: string;
  tools: ToolSet;
  modelMessages: ModelMessage[];
  sourceMessageCount: number;
  sourceMessagesHash: string;
  capturedAtMs: number;
};

const snapshots = new Map<string, ConversationSummaryForkSnapshot>();
const MAX_TRACKED_CONVERSATIONS = 50;

export function conversationSummaryForkSourceHash(messages: UIMessage[]): string {
  return createHash("sha256").update(JSON.stringify(messages)).digest("hex");
}

function schemaOnlyTools(tools: ToolSet): ToolSet {
  const out: ToolSet = {};
  for (const [name, definition] of Object.entries(tools)) {
    const clone: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(definition as Record<string, unknown>)) {
      // Tool serialization is schema/description driven. Dropping function-valued
      // fields removes execute/approval closures (and their request/writer captures)
      // without changing the upstream tools schema bytes.
      if (typeof value !== "function") clone[key] = value;
    }
    out[name] = clone as ToolSet[string];
  }
  return out;
}

export function rememberConversationSummaryForkSnapshot(input: {
  conversationId?: string;
  connectionId: string;
  provider: string;
  backendKind: string;
  modelName: string;
  system: string;
  tools: ToolSet;
  modelMessages: ModelMessage[];
  sourceMessages: UIMessage[];
  nowMs?: number;
}): void {
  if (!input.conversationId) return;
  if (snapshots.size >= MAX_TRACKED_CONVERSATIONS && !snapshots.has(input.conversationId)) {
    const oldest = snapshots.keys().next().value;
    if (oldest) snapshots.delete(oldest);
  }
  snapshots.set(input.conversationId, {
    connectionId: input.connectionId,
    provider: input.provider,
    backendKind: input.backendKind,
    modelName: input.modelName,
    system: input.system,
    tools: schemaOnlyTools(input.tools),
    // Model messages are treated as immutable after assembly; retain the
    // array without deep-copying large media/tool payloads on the hot path.
    modelMessages: [...input.modelMessages],
    sourceMessageCount: input.sourceMessages.length,
    sourceMessagesHash: conversationSummaryForkSourceHash(input.sourceMessages),
    capturedAtMs: input.nowMs ?? Date.now(),
  });
}

export function conversationSummaryForkSnapshot(
  conversationId: string,
): ConversationSummaryForkSnapshot | null {
  return snapshots.get(conversationId) ?? null;
}

export function forgetConversationSummaryForkSnapshot(conversationId: string): void {
  snapshots.delete(conversationId);
}

export function resetConversationSummaryForkSnapshotsForTests(): void {
  snapshots.clear();
}
