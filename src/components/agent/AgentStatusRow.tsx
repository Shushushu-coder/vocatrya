"use client";

import { Loader2 } from "lucide-react";

// One row for every "the model is busy" moment in the transcript.
// D2 (AGENT_PROGRESS_TRANSPARENCY_PROPOSAL): no fixed 15s "slower than usual"
// warning — multi-step image/media understanding and tool calls routinely
// exceed 15s, and the composer stop control remains available throughout.
export function AgentStatusRow({ label }: { label: string }) {
  return (
    <div className="px-1 py-1">
      <div className="flex items-center gap-2 text-sm text-muted-foreground">
        <Loader2 className="h-3.5 w-3.5 animate-spin" />
        <span>{label}</span>
      </div>
    </div>
  );
}
