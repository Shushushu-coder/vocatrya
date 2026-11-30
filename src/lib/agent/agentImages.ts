import { APP_CONSTANTS } from "@/lib/constants";
import {
  AGENT_IMAGE_ACCEPT,
  AGENT_MEDIA_ACCEPT,
  AI_AUDIO_MEDIA_TYPES,
  AI_IMAGE_MEDIA_TYPES,
  AI_VIDEO_MEDIA_TYPES,
  decodeMediaDataUrl,
  mediaKindOf,
  mediaPlaceholder,
  normalizeMediaType,
  sniffMediaType,
  type AIMediaKind,
} from "@/lib/ai/media";
import type { AgentImagePartData, AgentMediaPartData } from "@/models/agent.model";

// Shared (client-safe) helpers for multimodal inputs (images, audio, video).
// The wire part carries a transient `dataUrl` inside `data`; the server
// re-validates magic bytes and strips it at admission so persisted messages,
// backups and cross-role sync only ever hold the metadata.

export const AGENT_IMAGE_MEDIA_TYPES = AI_IMAGE_MEDIA_TYPES;
export const AGENT_AUDIO_MEDIA_TYPES = AI_AUDIO_MEDIA_TYPES;
export const AGENT_VIDEO_MEDIA_TYPES = AI_VIDEO_MEDIA_TYPES;

export { AGENT_IMAGE_ACCEPT, AGENT_MEDIA_ACCEPT, normalizeMediaType, mediaKindOf };

export const AGENT_IMAGE_DATA_URL_RE =
  /^data:image\/(png|jpeg|webp|gif);base64,([A-Za-z0-9+/]+={0,2})$/;

export type AgentImageChip = {
  id: string;
  name: string;
  /** Defaults to "image" for backward compatibility with existing callers. */
  kind?: AIMediaKind;
  mediaType: string;
  size: number;
  /** base64 data URL — chip preview + wire payload, never persisted. */
  dataUrl?: string;
  status: "reading" | "ready" | "error";
  errorCode?: string;
};

export function sniffAgentImageMediaType(
  bytes: Uint8Array,
): AgentImagePartData["mediaType"] | null {
  const sniffed = sniffMediaType(bytes);
  if (
    sniffed === "image/png" ||
    sniffed === "image/jpeg" ||
    sniffed === "image/webp" ||
    sniffed === "image/gif"
  ) {
    return sniffed;
  }
  return null;
}

export function decodeAgentImageDataUrl(
  dataUrl: string,
): { mediaType: AgentImagePartData["mediaType"]; bytes: Uint8Array } | null {
  const decoded = decodeMediaDataUrl(dataUrl, APP_CONSTANTS.AGENT_IMAGE_MAX_BYTES);
  if (!decoded || decoded.kind !== "image") return null;
  return {
    mediaType: decoded.mediaType as AgentImagePartData["mediaType"],
    bytes: decoded.bytes,
  };
}

export function decodeAgentMediaDataUrl(
  dataUrl: string,
): { kind: AIMediaKind; mediaType: string; bytes: Uint8Array } | null {
  const maxBytes = dataUrl.startsWith("data:image/")
    ? APP_CONSTANTS.AGENT_IMAGE_MAX_BYTES
    : APP_CONSTANTS.AGENT_MEDIA_MAX_BYTES;
  const decoded = decodeMediaDataUrl(dataUrl, maxBytes);
  if (!decoded) return null;
  return { kind: decoded.kind, mediaType: decoded.mediaType, bytes: decoded.bytes };
}

export function agentImagePlaceholder(name: string): string {
  return mediaPlaceholder("image", name);
}

export function agentMediaPlaceholder(kind: AIMediaKind, name: string): string {
  return mediaPlaceholder(kind, name);
}

export function imageChipToPartData(chip: AgentImageChip): AgentImagePartData | null {
  if (chip.status !== "ready" || typeof chip.dataUrl !== "string") return null;
  if ((chip.kind ?? "image") !== "image") return null;
  return {
    id: chip.id,
    name: chip.name,
    mediaType: chip.mediaType as AgentImagePartData["mediaType"],
    size: chip.size,
    dataUrl: chip.dataUrl,
  };
}

export function mediaChipToPartData(chip: AgentImageChip): AgentMediaPartData | null {
  if (chip.status !== "ready" || typeof chip.dataUrl !== "string") return null;
  if (chip.kind !== "audio" && chip.kind !== "video") return null;
  return {
    id: chip.id,
    name: chip.name,
    kind: chip.kind,
    mediaType: chip.mediaType,
    size: chip.size,
    dataUrl: chip.dataUrl,
  };
}

export function imagePartMetadata(data: AgentImagePartData): AgentImagePartData {
  return { id: data.id, name: data.name, mediaType: data.mediaType, size: data.size };
}

export function mediaPartMetadata(data: AgentMediaPartData): AgentMediaPartData {
  return {
    id: data.id,
    name: data.name,
    kind: data.kind,
    mediaType: data.mediaType,
    size: data.size,
  };
}
