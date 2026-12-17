"use client";
import { useEffect, useRef } from "react";
import type { UIMessage } from "ai";
import {
  dispatchDecksChanged,
  readDecksChangedOutcome,
} from "@/lib/decks/decksChangedEvent";

/**
 * DECK-STUDIO-S3 streaming-write producer: when a `deck_write` tool part
 * settles with a persisted change, notify same-window consumers (the deck
 * editor canvas) so they can resync the affected deck by id. Durable-proposal
 * executions settle outside this stream; the shared operation-proposal state
 * layer republishes their authoritative outcome into the same event, deduped
 * by durable proposal identity and revision.
 */
export function useDeckWriteBroadcast(messages: UIMessage[]): void {
  // Terminal states are immutable, so one dispatch per tool call is exact.
  const dispatchedRef = useRef(new Set<string>());

  useEffect(() => {
    const merged = new Set<string>();
    for (const message of messages) {
      for (const part of message.parts ?? []) {
        const candidate = part as {
          type?: unknown;
          state?: unknown;
          output?: unknown;
          toolCallId?: unknown;
        };
        if (candidate.type !== "tool-deck_write") continue;
        if (candidate.state !== "output-available") continue;
        const toolCallId = typeof candidate.toolCallId === "string" ? candidate.toolCallId : "";
        if (!toolCallId || dispatchedRef.current.has(toolCallId)) continue;
        dispatchedRef.current.add(toolCallId);
        const outcome = readDecksChangedOutcome(candidate.output);
        if (!outcome) continue;
        for (const id of outcome.updatedDeckIds) merged.add(id);
      }
    }
    if (merged.size > 0) {
      dispatchDecksChanged({ updatedDeckIds: [...merged] });
    }
  }, [messages]);
}
