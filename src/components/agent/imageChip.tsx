"use client";

import { ImageIcon, Loader2Icon, XIcon } from "lucide-react";
import type { AgentImagePartData } from "@/models/agent.model";
import { agentImagePlaceholder, type AgentImageChip } from "@/lib/agent/agentImages";
import { useI18n, type TranslateFn } from "@/i18n";

export function imageChipLabel(
  chip: Pick<AgentImageChip, "name" | "status">,
  t: TranslateFn,
): string {
  if (chip.status === "reading") return t("agent.imageReading", { name: chip.name });
  if (chip.status === "error") return t("agent.imageErrorLabel", { name: chip.name });
  return t("agent.imageAttached", { name: chip.name });
}

function errorCopyKey(code: string | undefined): string {
  switch (code) {
    case "IMAGE_TOO_LARGE":
      return "agent.imageTooLarge";
    case "TOO_MANY":
      return "agent.imageTooMany";
    case "UNSUPPORTED_FORMAT":
      return "agent.imageUnsupported";
    case "CONVERSATION_LIMIT":
      return "agent.imageConversationLimit";
    default:
      return "agent.imageReadFailed";
  }
}

// The unsent image card in the composer card row (Step-4 1B): a real
// thumbnail from the local data URL while it is still just a draft —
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
  return (
    <span
      data-testid="agent-image-chip"
      data-status={chip.status}
      className="inline-flex shrink-0 items-center gap-1.5 rounded-full border bg-muted/40 px-2 py-0.5 text-xs"
      title={isError ? t(errorCopyKey(chip.errorCode)) : undefined}
    >
      {chip.status === "reading" ? (
        <Loader2Icon className="size-3 animate-spin text-muted-foreground" />
      ) : chip.status === "ready" && chip.dataUrl ? (
        // Local data-URL preview: no remote fetch and no optimization
        // pipeline applies, so plain <img> is the right element.
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={chip.dataUrl}
          alt=""
          className="size-4 rounded-sm object-cover"
        />
      ) : (
        <ImageIcon className={isError ? "size-3 text-destructive" : "size-3 text-muted-foreground"} />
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
// transcript (Step-4 1B): name only — persisted parts carry no bytes, so
// reopening a conversation can never re-render the image itself.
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
