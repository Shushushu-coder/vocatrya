"use client";

import { FileAudioIcon, FileVideoIcon, ImageIcon, Loader2Icon, XIcon } from "lucide-react";
import type { AgentImagePartData, AgentMediaPartData } from "@/models/agent.model";
import {
  agentImagePlaceholder,
  agentMediaPlaceholder,
  type AgentImageChip,
} from "@/lib/agent/agentImages";
import { useI18n, type TranslateFn } from "@/i18n";

export function imageChipLabel(
  chip: Pick<AgentImageChip, "name" | "status" | "kind">,
  t: TranslateFn,
): string {
  if (chip.status === "reading") return t("agent.imageReading", { name: chip.name });
  if (chip.status === "error") return t("agent.imageErrorLabel", { name: chip.name });
  if (chip.kind === "audio") return t("agent.audioAttached", { name: chip.name });
  if (chip.kind === "video") return t("agent.videoAttached", { name: chip.name });
  return t("agent.imageAttached", { name: chip.name });
}

function errorCopyKey(code: string | undefined): string {
  switch (code) {
    case "IMAGE_TOO_LARGE":
      return "agent.imageTooLarge";
    case "MEDIA_TOO_LARGE":
      return "agent.mediaTooLarge";
    case "TOO_MANY":
      return "agent.imageTooMany";
    case "UNSUPPORTED_FORMAT":
      return "agent.mediaUnsupported";
    case "CONVERSATION_LIMIT":
      return "agent.imageConversationLimit";
    default:
      return "agent.imageReadFailed";
  }
}

// The unsent image/audio/video card in the composer card row: renders a real
// thumbnail for images and a media icon for audio/video while in draft —
// removing clears the chip only; the draft text is untouched.
export function AgentImageChipCard({
  chip,
  onRemove,
}: {
  chip: AgentImageChip;
  onRemove: () => void;
}) {
  const { t } = useI18n();
  const isError = chip.status === "error";
  const kind = chip.kind ?? "image";
  const iconClass = isError
    ? "size-3 text-destructive"
    : "size-3 text-muted-foreground";
  return (
    <span
      data-testid="agent-image-chip"
      data-kind={kind}
      data-status={chip.status}
      className="inline-flex shrink-0 items-center gap-1.5 rounded-full border bg-muted/40 px-2 py-0.5 text-xs"
      title={isError ? t(errorCopyKey(chip.errorCode)) : undefined}
    >
      {chip.status === "reading" ? (
        <Loader2Icon className="size-3 animate-spin text-muted-foreground" />
      ) : kind === "image" && chip.status === "ready" && chip.dataUrl ? (
        // Local data-URL preview: no remote fetch and no optimization
        // pipeline applies, so plain <img> is the right element.
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={chip.dataUrl}
          alt=""
          className="size-4 rounded-sm object-cover"
        />
      ) : kind === "audio" ? (
        <FileAudioIcon className={iconClass} />
      ) : kind === "video" ? (
        <FileVideoIcon className={iconClass} />
      ) : (
        <ImageIcon className={iconClass} />
      )}
      <span className={isError ? "max-w-40 truncate text-destructive" : "max-w-40 truncate"}>
        {imageChipLabel(chip, t)}
      </span>
      <button
        type="button"
        aria-label={t("agent.imageRemove", { name: chip.name })}
        className="rounded-full p-0.5 hover:bg-muted"
        onClick={onRemove}
      >
        <XIcon className="h-3 w-3" />
      </button>
    </span>
  );
}

// The read-only placeholder a persisted data-image part renders inside the
// transcript: name only — persisted parts carry no bytes.
export function AgentImagePartCard({ data }: { data: AgentImagePartData }) {
  const { t } = useI18n();
  return (
    <span
      data-testid="agent-image-part"
      className="inline-flex max-w-[85%] shrink-0 items-center gap-1 rounded-full border bg-muted/40 px-2 py-0.5 text-xs"
      title={agentImagePlaceholder(data.name)}
    >
      <ImageIcon className="size-3 shrink-0 text-muted-foreground" />
      <span className="truncate">
        {t("agent.imageAttached", { name: data.name })}
      </span>
    </span>
  );
}

// The read-only placeholder a persisted data-media (audio/video) part renders
// inside the transcript.
export function AgentMediaPartCard({ data }: { data: AgentMediaPartData }) {
  const { t } = useI18n();
  const isVideo = data.kind === "video";
  return (
    <span
      data-testid="agent-media-part"
      data-kind={data.kind}
      className="inline-flex max-w-[85%] shrink-0 items-center gap-1 rounded-full border bg-muted/40 px-2 py-0.5 text-xs"
      title={agentMediaPlaceholder(data.kind, data.name)}
    >
      {isVideo ? (
        <FileVideoIcon className="size-3 shrink-0 text-muted-foreground" />
      ) : (
        <FileAudioIcon className="size-3 shrink-0 text-muted-foreground" />
      )}
      <span className="truncate">
        {t(isVideo ? "agent.videoAttached" : "agent.audioAttached", {
          name: data.name,
        })}
      </span>
    </span>
  );
}
