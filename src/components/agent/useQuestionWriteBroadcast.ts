"use client";
import { useEffect, useRef } from "react";
import type { UIMessage } from "ai";
import {
  dispatchQuestionsChanged,
  readQuestionsChangedOutcome,
} from "@/lib/questions/questionsChangedEvent";

/**
 * AWR-S1.5 streaming-write producer: when a `questions_write` tool part
 * settles with a persisted change, notify same-window consumers (the question
 * list and focus practice views) so they can resync the affected rows by id.
 * Durable-proposal executions settle outside this stream; when this window is
 * rendering their proposal card, the card republishes the authoritative
 * outcome into the same event. Anything outside that window remains covered by
 * focus-regain revalidation until S2's notification backbone lands.
 */
export function useQuestionWriteBroadcast(messages: UIMessage[]): void {
  // Terminal states are immutable, so one dispatch per tool call is exact.
  const dispatchedRef = useRef(new Set<string>());

  useEffect(() => {
    const merged = { updated: new Set<string>(), created: new Set<string>() };
    let dirty = false;
    for (const message of messages) {
      for (const part of message.parts ?? []) {
        const candidate = part as {
          type?: unknown;
          state?: unknown;
          output?: unknown;
          toolCallId?: unknown;
        };
        if (candidate.type !== "tool-questions_write") continue;
        if (candidate.state !== "output-available") continue;
        const toolCallId = typeof candidate.toolCallId === "string" ? candidate.toolCallId : "";
        if (!toolCallId || dispatchedRef.current.has(toolCallId)) continue;
        dispatchedRef.current.add(toolCallId);
        const outcome = readQuestionsChangedOutcome(candidate.output);
        if (!outcome) continue;
        for (const id of outcome.updatedQuestionIds) merged.updated.add(id);
        for (const id of outcome.createdQuestionIds) merged.created.add(id);
        dirty = true;
      }
    }
    if (dirty) {
      dispatchQuestionsChanged({
        updatedQuestionIds: [...merged.updated],
        createdQuestionIds: [...merged.created],
      });
    }
  }, [messages]);
}
