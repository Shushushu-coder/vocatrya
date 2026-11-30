// Shared (client- and server-safe) multimodal attachment contract for
// images, audio, and video across all AI execution paths (BYOK, Managed,
// Codex Native, Codex App-Orchestrated, Devin, Claude, Grok, Cursor,
// OpenCode, Antigravity).
//
// Wire payloads carry a transient base64 data URL; admission validates
// magic bytes and size bounds and strips bytes before persisting history.

export type AIMediaKind = "image" | "audio" | "video";

export type AIMediaAttachment = {
  type: AIMediaKind;
  mediaType: string;
  /** Strict `data:<mime>;base64,<payload>` URL — wire-only, never persisted. */
  dataUrl: string;
  name?: string;
};

export const AI_IMAGE_MEDIA_TYPES = new Set<string>([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

export const AI_AUDIO_MEDIA_TYPES = new Set<string>([
  "audio/mpeg",
  "audio/wav",
  "audio/ogg",
  "audio/webm",
  "audio/flac",
  "audio/mp4",
  "audio/aac",
]);

export const AI_VIDEO_MEDIA_TYPES = new Set<string>([
  "video/mp4",
  "video/webm",
  "video/quicktime",
  "video/mpeg",
  "video/x-matroska",
]);

export const AI_ALL_MEDIA_TYPES = new Set<string>([
  ...AI_IMAGE_MEDIA_TYPES,
  ...AI_AUDIO_MEDIA_TYPES,
  ...AI_VIDEO_MEDIA_TYPES,
]);

const MIME_ALIASES: Record<string, string> = {
  "image/jpg": "image/jpeg",
  "audio/mp3": "audio/mpeg",
  "audio/x-mpeg": "audio/mpeg",
  "audio/x-wav": "audio/wav",
  "audio/wave": "audio/wav",
  "audio/x-pn-wav": "audio/wav",
  "audio/x-m4a": "audio/mp4",
  "audio/m4a": "audio/mp4",
  "audio/x-aac": "audio/aac",
  "audio/x-flac": "audio/flac",
  "video/x-m4v": "video/mp4",
  "video/matroska": "video/x-matroska",
};

const EXT_TO_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  opus: "audio/ogg",
  flac: "audio/flac",
  m4a: "audio/mp4",
  aac: "audio/aac",
  mp4: "video/mp4",
  m4v: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  mpeg: "video/mpeg",
  mpg: "video/mpeg",
  mkv: "video/x-matroska",
};

const MIME_TO_EXT: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "audio/mpeg": ".mp3",
  "audio/wav": ".wav",
  "audio/ogg": ".ogg",
  "audio/webm": ".webm",
  "audio/flac": ".flac",
  "audio/mp4": ".m4a",
  "audio/aac": ".aac",
  "video/mp4": ".mp4",
  "video/webm": ".webm",
  "video/quicktime": ".mov",
  "video/mpeg": ".mpeg",
  "video/x-matroska": ".mkv",
};

export const AGENT_IMAGE_ACCEPT =
  ".png,.jpg,.jpeg,.webp,.gif,image/png,image/jpeg,image/webp,image/gif";
export const AGENT_AUDIO_ACCEPT =
  ".mp3,.wav,.ogg,.flac,.m4a,.aac,audio/mpeg,audio/wav,audio/ogg,audio/webm,audio/flac,audio/mp4,audio/aac";
export const AGENT_VIDEO_ACCEPT =
  ".mp4,.webm,.mov,.mpeg,.mpg,.mkv,video/mp4,video/webm,video/quicktime,video/mpeg,video/x-matroska";
export const AGENT_MEDIA_ACCEPT = `${AGENT_IMAGE_ACCEPT},${AGENT_AUDIO_ACCEPT},${AGENT_VIDEO_ACCEPT}`;

export const AI_MEDIA_DATA_URL_RE =
  /^data:([a-z]+\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/]+={0,2})$/;

export function normalizeMediaType(
  rawMime?: string | null,
  filename?: string | null,
): string | null {
  const cleaned = (rawMime ?? "").split(";")[0].trim().toLowerCase();
  if (cleaned) {
    const mapped = MIME_ALIASES[cleaned] ?? cleaned;
    if (AI_ALL_MEDIA_TYPES.has(mapped)) return mapped;
  }
  if (typeof filename === "string") {
    const ext = filename.split(".").pop()?.trim().toLowerCase() ?? "";
    if (ext && EXT_TO_MIME[ext]) return EXT_TO_MIME[ext];
  }
  return null;
}

export function mediaKindOf(mediaType: string): AIMediaKind | null {
  if (AI_IMAGE_MEDIA_TYPES.has(mediaType)) return "image";
  if (AI_AUDIO_MEDIA_TYPES.has(mediaType)) return "audio";
  if (AI_VIDEO_MEDIA_TYPES.has(mediaType)) return "video";
  return null;
}

export function mediaExtensionFor(mediaType: string): string {
  return MIME_TO_EXT[mediaType] ?? ".bin";
}

export function isMediaFileLike(file: { type?: string; name?: string }): boolean {
  return normalizeMediaType(file.type, file.name) !== null;
}

// Magic-byte sniffing across image, audio, and video containers.
// Container formats shared across MIME subtypes (ISO BMFF `ftyp`, EBML
// Matroska/WebM) validate against the declared MIME so a disguised
// non-media file (HTML, JS, EXE, ZIP) always fails closed.
export function sniffMediaType(
  bytes: Uint8Array,
  declaredMime?: string,
): string | null {
  if (bytes.length < 3) return null;

  // Images
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61
  ) {
    return "image/gif";
  }

  // WAV: RIFF....WAVE
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x41 && bytes[10] === 0x56 && bytes[11] === 0x45
  ) {
    return "audio/wav";
  }

  // OGG: OggS
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x4f && bytes[1] === 0x67 && bytes[2] === 0x67 && bytes[3] === 0x53
  ) {
    return "audio/ogg";
  }

  // FLAC: fLaC
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x66 && bytes[1] === 0x4c && bytes[2] === 0x61 && bytes[3] === 0x43
  ) {
    return "audio/flac";
  }

  // MP3: ID3 tag or MPEG-1/2 Layer III frame sync
  if (
    (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) ||
    (bytes[0] === 0xff && (bytes[1] === 0xfb || bytes[1] === 0xf3 || bytes[1] === 0xf2 || bytes[1] === 0xfa))
  ) {
    return "audio/mpeg";
  }

  // AAC ADTS: FF F1 or FF F9
  if (bytes[0] === 0xff && (bytes[1] === 0xf1 || bytes[1] === 0xf9)) {
    return "audio/aac";
  }

  // ISO Base Media File Format (MP4, M4A, MOV): offset 4..7 == "ftyp"
  if (
    bytes.length >= 12 &&
    bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70
  ) {
    if (declaredMime === "audio/mp4") return "audio/mp4";
    if (declaredMime === "video/quicktime") return "video/quicktime";
    if (declaredMime === "video/mp4") return "video/mp4";
    // Infer from major brand when no declaredMime is supplied
    const brand = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
    if (brand === "qt  ") return "video/quicktime";
    if (brand === "M4A " || brand === "M4B ") return "audio/mp4";
    return "video/mp4";
  }

  // EBML (WebM / Matroska): 1A 45 DF A3
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3
  ) {
    if (declaredMime === "audio/webm") return "audio/webm";
    if (declaredMime === "video/x-matroska") return "video/x-matroska";
    return "video/webm";
  }

  // MPEG Program Stream / Video Sequence header: 00 00 01 BA or 00 00 01 B3
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0x01 &&
    (bytes[3] === 0xba || bytes[3] === 0xb3)
  ) {
    return "video/mpeg";
  }

  return null;
}

export function decodeBase64Bytes(base64: string): Uint8Array | null {
  try {
    if (typeof Buffer !== "undefined") {
      return new Uint8Array(Buffer.from(base64, "base64"));
    }
    const binary = atob(base64);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

export function decodeMediaDataUrl(
  dataUrl: string,
  maxBytes: number,
): {
  kind: AIMediaKind;
  mediaType: string;
  base64: string;
  bytes: Uint8Array;
} | null {
  const match = AI_MEDIA_DATA_URL_RE.exec(dataUrl);
  if (!match) return null;
  const declared = match[1];
  if (!AI_ALL_MEDIA_TYPES.has(declared)) return null;
  const kind = mediaKindOf(declared);
  if (!kind) return null;
  const bytes = decodeBase64Bytes(match[2]);
  if (!bytes || !bytes.length || bytes.length > maxBytes) return null;
  if (sniffMediaType(bytes, declared) !== declared) return null;
  return { kind, mediaType: declared, base64: match[2], bytes };
}

export function mediaPlaceholder(kind: AIMediaKind, name: string): string {
  if (kind === "audio") return `(attached audio: ${name})`;
  if (kind === "video") return `(attached video: ${name})`;
  return `(attached image: ${name})`;
}
