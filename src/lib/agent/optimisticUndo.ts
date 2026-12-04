export type AgentOptimisticUndoMeta = {
  version: 1;
  toolName: string;
  action: string;
  status: "available" | "undone";
  entityKind: "job" | "job_note" | "task" | "reminder" | "questions" | "user_memory";
  entityId?: string;
  entityIds?: string[];
  canonical?: boolean;
  previousStatus?: string;
  previousPercentComplete?: number;
  category?: string;
  key?: string;
  content?: string;
  source?: string;
  previousContent?: string;
  previousSource?: string;
  created?: boolean;
  operationId?: string;
  label?: string;
  undoneAt?: string;
};

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

/** Build the auditable undo receipt embedded in a low-risk optimistic write
 * result. The metadata is deliberately data-only: the server action re-checks
 * ownership, current entity state and transcript ownership before rollback. */
export function optimisticUndoMetaOf(
  toolName: string,
  input: unknown,
  output: unknown,
): AgentOptimisticUndoMeta | null {
  const result = record(output);
  if (!result) return null;
  const raw = record(input) ?? {};
  const action =
    text(raw.action) ??
    (toolName === "job_note_write" ? "add" : toolName === "reminder_write" ? "create" : "");
  const base = {
    version: 1 as const,
    toolName,
    action,
    status: "available" as const,
  };
  if (toolName === "add_job" && result.created === true && text(result.jobId)) {
    return {
      ...base,
      action: "create",
      entityKind: "job",
      entityId: text(result.jobId),
      canonical: Boolean(result.jobOpportunityId),
      label: [text(result.company), text(result.title)].filter(Boolean).join(" · ") || undefined,
    };
  }
  if (toolName === "job_note_write" && result.saved === true && action === "add" && text(result.noteId)) {
    return { ...base, entityKind: "job_note", entityId: text(result.noteId), canonical: result.canonical === true, label: text(result.jobTitle) };
  }
  if (toolName === "task_write" && result.saved === true && text(result.taskId)) {
    if (action === "create") {
      return { ...base, entityKind: "task", entityId: text(result.taskId), label: text(result.title) };
    }
    if ((action === "complete" || action === "cancel") && text(result.previousStatus)) {
      return {
        ...base,
        entityKind: "task",
        entityId: text(result.taskId),
        previousStatus: text(result.previousStatus),
        ...(typeof result.previousPercentComplete === "number" ? { previousPercentComplete: result.previousPercentComplete } : {}),
        label: text(result.title),
      };
    }
  }
  if (toolName === "reminder_write" && result.saved === true && action === "create" && text(result.reminderId)) {
    return { ...base, entityKind: "reminder", entityId: text(result.reminderId), label: text(result.title) };
  }
  if (toolName === "questions_write" && result.saved === true && action === "create" && Array.isArray(result.items)) {
    const entityIds = result.items
      .map((item) => record(item))
      .filter((item) => item?.status === "created")
      .map((item) => text(item?.questionId))
      .filter((id): id is string => Boolean(id));
    if (entityIds.length > 0) {
      return { ...base, entityKind: "questions", entityIds, label: `${entityIds.length}` };
    }
  }
  if (
    toolName === "user_memory" &&
    result.saved === true &&
    text(result.memoryId) &&
    text(result.category) &&
    text(result.key) &&
    text(result.content)
  ) {
    return {
      ...base,
      entityKind: "user_memory",
      entityId: text(result.memoryId),
      category: text(result.category),
      key: text(result.key),
      content: text(result.content),
      source: text(result.source),
      previousContent: text(result.previousContent),
      previousSource: text(result.previousSource),
      created: result.created === true,
      label: text(result.key),
    };
  }
  return null;
}

export function optimisticUndoMetaFromOutput(output: unknown): AgentOptimisticUndoMeta | null {
  const undo = record(record(output)?.undo);
  if (!undo || undo.version !== 1 || typeof undo.toolName !== "string") return null;
  if (undo.status !== "available" && undo.status !== "undone") return null;
  return undo as unknown as AgentOptimisticUndoMeta;
}
