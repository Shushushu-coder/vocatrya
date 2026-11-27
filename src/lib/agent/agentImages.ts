import { APP_CONSTANTS } from "@/lib/constants";
import type { AgentImagePartData } from "@/models/agent.model";

// Shared (client-safe) helpers for native-session image inputs (Step-4 1B
// frozen contract). The wire part carries a transient `dataUrl` inside
// `data`; the server re-validates and strips it at admission so persisted
// messages, backups and cross-role sync only ever hold the metadata.
//
// Attach surface is strictly the user's own pick/drag/paste — there is no
// disk scan and no sensitive-document intake path, and bytes are never
// staged to a local file or path anywhere along the chain.

export const AGENT_IMAGE_MEDIA_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
]);

// Hidden-input accept list + client pre-check. The server does not trust
// either — it sniffs magic bytes on the decoded payload at admission.
export const AGENT_IMAGE_ACCEPT = ".png,.jpg,.jpeg,.webp,image/png,image/jpeg,image/webp";

export const AGENT_IMAGE_DATA_URL_RE =
  /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/;

export type AgentImageChip = {
  id: string;
  name: string;
  mediaType: string;
  size: number;
  /** base64 data URL — chip preview + wire payload, never persisted. */
  dataUrl?: string;
  status: "reading" | "ready" | "error";
  errorCode?: string;
};

// Magic-byte sniff on decoded image bytes — the ground truth the frozen
// contract demands (a png-declared URL carrying jpeg bytes is rejected,
// and non-image bytes disguised as an image never reach Codex).
export function sniffAgentImageMediaType(
  bytes: Uint8Array,
): "image/png" | "image/jpeg" | "image/webp" | null {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  ) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) return "image/webp";
  return null;
}

// Decodes a strict `data:image/(png|jpeg|webp);base64,` URL. Returns the
// declared MIME plus the decoded bytes, or null for anything else —
// remote http(s), file://, fileId, detail, and every other variant are
// rejected by the regex itself.
export function decodeAgentImageDataUrl(
  dataUrl: string,
): { mediaType: AgentImagePartData["mediaType"]; bytes: Uint8Array } | null {
  const match = AGENT_IMAGE_DATA_URL_RE.exec(dataUrl);
  if (!match) return null;
  let bytes: Uint8Array;
  try {
    bytes = Uint8Array.from(atob(match[2]), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
  if (!bytes.length || bytes.length > APP_CONSTANTS.AGENT_IMAGE_MAX_BYTES) return null;
  if (sniffAgentImageMediaType(bytes) !== `image/${match[1]}`) return null;
  return { mediaType: `image/${match[1]}` as AgentImagePartData["mediaType"], bytes };
}

// The transcript/cross-role placeholder an image part renders as: text
// only — the receiving native role got the bytes; everywhere else sees
// this line.
export function agentImagePlaceholder(name: string): string {
  return `(attached image: ${name})`;
}

export function imageChipToPartData(chip: AgentImageChip): AgentImagePartData | null {
  if (chip.status !== "ready" || typeof chip.dataUrl !== "string") return null;
  return {
    id: chip.id,
    name: chip.name,
    mediaType: chip.mediaType as AgentImagePartData["mediaType"],
    size: chip.size,
    dataUrl: chip.dataUrl,
  };
}

// The persisted shape — transient wire bytes stripped. Admission rewrites
// every admitted image part through this before the message is written.
export function imagePartMetadata(data: AgentImagePartData): AgentImagePartData {
  return { id: data.id, name: data.name, mediaType: data.mediaType, size: data.size };
}
