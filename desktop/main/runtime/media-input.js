// Multimodal attachment sanitizer, temp-dir stager, and protocol block
// builders for desktop managed runtimes.
//
// Security boundaries:
// - Strictly validates `data:<mime>;base64,<payload>` URLs and magic bytes
//   before bytes ever touch a CLI protocol or temp workDir.
// - Never trusts caller filenames for disk paths — staged files use fixed
//   generated names inside the Vocatrya-owned per-turn workDir (deleted in
//   connection-service's finally block).
// - Zero shell usage, zero console output, zero host filesystem paths.
const fs = require("node:fs");
const path = require("node:path");

const MAX_MEDIA_PER_REQUEST = 4;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_MEDIA_BYTES = 20 * 1024 * 1024;
const MAX_DATA_URL_CHARS = 28 * 1024 * 1024;
const MEDIA_REQUEST_MAX_BODY_BYTES = 48 * 1024 * 1024;

const IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);
const AUDIO_MIMES = new Set([
  "audio/mpeg",
  "audio/wav",
  "audio/ogg",
  "audio/webm",
  "audio/flac",
  "audio/mp4",
  "audio/aac",
]);
const VIDEO_MIMES = new Set([
  "video/mp4",
  "video/webm",
  "video/quicktime",
  "video/mpeg",
  "video/x-matroska",
]);

const MIME_TO_EXT = Object.freeze({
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
});

const DATA_URL_RE = /^data:([a-z]+\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/]+={0,2})$/;

function kindOfMime(mime) {
  if (IMAGE_MIMES.has(mime)) return "image";
  if (AUDIO_MIMES.has(mime)) return "audio";
  if (VIDEO_MIMES.has(mime)) return "video";
  return null;
}

function sniffMediaBytes(bytes, declaredMime) {
  if (!bytes || bytes.length < 3) return null;
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  ) return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) return "image/webp";
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61
  ) return "image/gif";
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x41 && bytes[10] === 0x56 && bytes[11] === 0x45
  ) return "audio/wav";
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x4f && bytes[1] === 0x67 && bytes[2] === 0x67 && bytes[3] === 0x53
  ) return "audio/ogg";
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x66 && bytes[1] === 0x4c && bytes[2] === 0x61 && bytes[3] === 0x43
  ) return "audio/flac";
  if (
    (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) ||
    (bytes[0] === 0xff && (bytes[1] === 0xfb || bytes[1] === 0xf3 || bytes[1] === 0xf2 || bytes[1] === 0xfa))
  ) return "audio/mpeg";
  if (bytes[0] === 0xff && (bytes[1] === 0xf1 || bytes[1] === 0xf9)) return "audio/aac";
  if (
    bytes.length >= 12 &&
    bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70
  ) {
    if (declaredMime === "audio/mp4" || declaredMime === "video/quicktime" || declaredMime === "video/mp4") {
      return declaredMime;
    }
    return "video/mp4";
  }
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3
  ) {
    if (declaredMime === "audio/webm" || declaredMime === "video/x-matroska") {
      return declaredMime;
    }
    return "video/webm";
  }
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0x01 &&
    (bytes[3] === 0xba || bytes[3] === 0xb3)
  ) return "video/mpeg";
  return null;
}

// Validates wire attachments `{type, mediaType, dataUrl, name?}` and returns
// normalized descriptors `{type, mediaType, dataUrl, base64, bytes, ext, name}`,
// or null on any violation (fail closed).
function sanitizeMediaAttachments(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > MAX_MEDIA_PER_REQUEST) return null;
  const items = [];
  for (const raw of value) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const keys = Object.keys(raw);
    if (!keys.every((k) => k === "type" || k === "mediaType" || k === "dataUrl" || k === "name")) {
      return null;
    }
    const declared = raw.mediaType;
    if (typeof declared !== "string") return null;
    const expectedKind = kindOfMime(declared);
    if (!expectedKind || raw.type !== expectedKind) return null;
    if (typeof raw.dataUrl !== "string" || raw.dataUrl.length > MAX_DATA_URL_CHARS) return null;
    const match = DATA_URL_RE.exec(raw.dataUrl);
    if (!match || match[1] !== declared) return null;
    const bytes = Buffer.from(match[2], "base64");
    const limit = expectedKind === "image" ? MAX_IMAGE_BYTES : MAX_MEDIA_BYTES;
    if (!bytes.length || bytes.length > limit) return null;
    if (sniffMediaBytes(bytes, declared) !== declared) return null;
    const name =
      typeof raw.name === "string" && raw.name.length > 0 && raw.name.length <= 255
        ? raw.name
        : `attachment${MIME_TO_EXT[declared] || ".bin"}`;
    items.push({
      type: expectedKind,
      mediaType: declared,
      dataUrl: raw.dataUrl,
      base64: match[2],
      bytes,
      ext: MIME_TO_EXT[declared] || ".bin",
      name,
    });
  }
  return items;
}

// Stages validated media bytes into a dedicated `media/` subfolder inside the
// Vocatrya-owned temp workDir (which is deleted in finally). Filenames are
// always generated (`attachment-0.png`, ...), never caller-supplied paths.
function stageMediaFiles(workingDirectory, attachments, { mkdirSyncImpl = fs.mkdirSync, writeFileSyncImpl = fs.writeFileSync } = {}) {
  if (!Array.isArray(attachments) || attachments.length === 0) return [];
  const mediaDir = path.join(workingDirectory, "media");
  mkdirSyncImpl(mediaDir, { recursive: true });
  const paths = [];
  for (let i = 0; i < attachments.length; i += 1) {
    const item = attachments[i];
    const ext = item.ext || MIME_TO_EXT[item.mediaType] || ".bin";
    const filePath = path.join(mediaDir, `attachment-${i}${ext}`);
    const data = item.bytes || Buffer.from(item.base64, "base64");
    writeFileSyncImpl(filePath, data);
    paths.push(filePath);
  }
  return paths;
}

// Builds standard ACP `session/prompt` ContentBlock[] from prompt text and
// validated attachments, respecting the peer's advertised promptCapabilities.
function buildAcpPromptBlocks(prompt, attachments, promptCapabilities) {
  const blocks = [{ type: "text", text: prompt }];
  if (!Array.isArray(attachments) || attachments.length === 0) return blocks;
  const caps = promptCapabilities && typeof promptCapabilities === "object" ? promptCapabilities : {};
  for (let i = 0; i < attachments.length; i += 1) {
    const item = attachments[i];
    if (item.type === "image" && caps.image !== false) {
      blocks.push({
        type: "image",
        mimeType: item.mediaType,
        data: item.base64,
      });
    } else if (item.type === "audio" && caps.audio === true) {
      blocks.push({
        type: "audio",
        mimeType: item.mediaType,
        data: item.base64,
      });
    } else if (caps.embeddedContext === true) {
      blocks.push({
        type: "resource",
        resource: {
          uri: `file:///attachment-${i}${item.ext || ".bin"}`,
          mimeType: item.mediaType,
          blob: item.base64,
        },
      });
    } else if (item.type === "image") {
      // Fallback: still send image block if capabilities were omitted.
      blocks.push({
        type: "image",
        mimeType: item.mediaType,
        data: item.base64,
      });
    }
  }
  return blocks;
}

// Builds Anthropic stream-json user message line for `claude -p --input-format stream-json`.
function buildClaudeStreamJsonUserLine(prompt, attachments) {
  const content = [{ type: "text", text: prompt }];
  if (Array.isArray(attachments)) {
    for (const item of attachments) {
      if (item.type === "image") {
        content.push({
          type: "image",
          source: {
            type: "base64",
            media_type: item.mediaType,
            data: item.base64,
          },
        });
      }
    }
  }
  return `${JSON.stringify({
    type: "user",
    message: { role: "user", content },
  })}\n`;
}

module.exports = {
  AUDIO_MIMES,
  IMAGE_MIMES,
  MAX_DATA_URL_CHARS,
  MAX_IMAGE_BYTES,
  MAX_MEDIA_BYTES,
  MAX_MEDIA_PER_REQUEST,
  MEDIA_REQUEST_MAX_BODY_BYTES,
  MIME_TO_EXT,
  VIDEO_MIMES,
  buildAcpPromptBlocks,
  buildClaudeStreamJsonUserLine,
  kindOfMime,
  sanitizeMediaAttachments,
  sniffMediaBytes,
  stageMediaFiles,
};
