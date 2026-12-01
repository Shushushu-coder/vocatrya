import { isStaticToolUIPart, type UIMessage } from "ai";
import {
  isAgentFilePart,
  isAgentImagePart,
  isAgentMediaPart,
  isAgentNativeSearchPart,
  isAgentNativeToolPart,
  isAgentPastePart,
} from "@/models/agent.model";

export type PreToolInputCue =
  | "image"
  | "audio"
  | "video"
  | "attachments"
  | "file"
  | "link";

const HTTP_URL_RE = /https?:\/\/[^\s<>()]+/i;

export const PRE_TOOL_WAIT_LABEL_KEYS: Record<PreToolInputCue, string> = {
  image: "agent.waitingImage",
  audio: "agent.waitingAudio",
  video: "agent.waitingVideo",
  attachments: "agent.waitingAttachments",
  file: "agent.waitingFile",
  link: "agent.waitingLink",
};

export const PRE_TOOL_STEP_LABEL_KEYS: Record<PreToolInputCue, string> = {
  image: "agent.unifiedStepReadingImage",
  audio: "agent.unifiedStepReadingAudio",
  video: "agent.unifiedStepReadingVideo",
  attachments: "agent.unifiedStepReadingAttachments",
  file: "agent.unifiedStepReadingFile",
  link: "agent.unifiedStepReadingLink",
};

function hasAssistantProgress(message: UIMessage): boolean {
  for (const part of message.parts) {
    if (part.type === "text" && part.text.trim().length > 0) return true;
    if (isStaticToolUIPart(part)) return true;
    if (isAgentNativeToolPart(part)) return true;
    if (isAgentNativeSearchPart(part)) return true;
  }
  return false;
}

function findCurrentTurnUserMessage(messages: UIMessage[]): UIMessage | null {
  if (messages.length === 0) return null;
  const last = messages[messages.length - 1];
  if (last.role === "user") return last;
  if (last.role !== "assistant") return null;
  // Once any tool, search, or assistant text has landed, we are past the
  // pre-tool window — fall back to neutral waiting copy so post-tool closing
  // prose never falsely repeats media/link reading copy.
  if (hasAssistantProgress(last)) return null;
  for (let i = messages.length - 2; i >= 0; i -= 1) {
    if (messages[i].role === "user") return messages[i];
  }
  return null;
}

/**
 * Deterministic pre-tool waiting cue derived strictly from observable facts in
 * the active user turn (attached media/files or shared HTTP(S) URLs). Never
 * guesses business intent from plain text.
 */
export function detectPreToolInputCue(
  messages: UIMessage[],
): PreToolInputCue | null {
  const userMessage = findCurrentTurnUserMessage(messages);
  if (!userMessage) return null;

  let hasImage = false;
  let hasAudio = false;
  let hasVideo = false;
  let hasFile = false;
  let hasLink = false;

  for (const part of userMessage.parts) {
    if (isAgentImagePart(part)) {
      hasImage = true;
      continue;
    }
    if (isAgentMediaPart(part)) {
      if (part.data.kind === "audio") hasAudio = true;
      else if (part.data.kind === "video") hasVideo = true;
      continue;
    }
    if (isAgentFilePart(part)) {
      hasFile = true;
      continue;
    }
    if (part.type === "file") {
      const mediaType =
        typeof (part as { mediaType?: unknown }).mediaType === "string"
          ? (part as { mediaType: string }).mediaType
          : "";
      if (mediaType.startsWith("image/")) hasImage = true;
      else if (mediaType.startsWith("audio/")) hasAudio = true;
      else if (mediaType.startsWith("video/")) hasVideo = true;
      else hasFile = true;
      continue;
    }
    if (part.type === "text" && HTTP_URL_RE.test(part.text)) {
      hasLink = true;
    } else if (isAgentPastePart(part) && HTTP_URL_RE.test(part.data.text)) {
      hasLink = true;
    }
  }

  const attachmentKindCount =
    Number(hasImage) + Number(hasAudio) + Number(hasVideo) + Number(hasFile);
  if (attachmentKindCount >= 2) return "attachments";
  if (hasImage) return "image";
  if (hasAudio) return "audio";
  if (hasVideo) return "video";
  if (hasFile) return "file";
  if (hasLink) return "link";
  return null;
}
