"use client";

import { useEffect, useRef, useState, type ChangeEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  AlertCircle,
  CheckCircle2,
  Clock3,
  FileText,
  FileUp,
  Lock,
  X,
} from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import { useI18n } from "@/i18n";
import { importItemRef } from "@/lib/career/resumeImportSelection";
import { APP_CONSTANTS } from "@/lib/constants";
import { cn } from "@/lib/utils";
import {
  CanonicalResumeImportReview,
  type CanonicalImportPreview,
} from "./CanonicalResumeImportReview";

type Phase = "idle" | "uploading" | "extracting" | "parsing" | "preparing" | "saving";
type ProcessingPhase = Exclude<Phase, "idle" | "saving">;
type FileKind = "pdf" | "docx";

type ImportErrorState = {
  code: string;
  source: "file" | "upload" | "save";
  retryable?: boolean;
  actualSize?: number;
  limitSize?: number;
};

const PROCESSING_STAGES: ProcessingPhase[] = ["uploading", "extracting", "parsing", "preparing"];
const STREAM_STAGES = new Set<ProcessingPhase>(["extracting", "parsing", "preparing"]);

// AI environment failures (connection/runtime/capability not ready) are not
// file problems — collapsing them into AI_PARSE_FAILED advises retrying a file
// that can never pass on this runtime. They surface as their own category.
const AI_UNAVAILABLE_CODES = [
  "ASSIGNED_CONNECTION_UNAVAILABLE", "AUTH_NOT_CONFIRMED", "BACKEND_UNAVAILABLE",
  "BYOK_CREDENTIAL_UNAVAILABLE", "CAPABILITY_UNSUPPORTED",
  "CONNECTION_DISCONNECTED", "CONNECTION_ERROR",
  "MANAGED_AUTH_REQUIRED", "MANAGED_BINDING_UNAVAILABLE",
  "MANAGED_EXECUTION_NOT_IMPLEMENTED", "MANAGED_PROVENANCE_INVALID",
  "MANAGED_RUNTIME_UNAVAILABLE", "MODEL_DISABLED", "MODEL_UNAVAILABLE",
  "PERMISSION_BOUNDARY_NOT_READY", "REAUTH_REQUIRED", "RUNTIME_BROKEN",
  "RUNTIME_NOT_AVAILABLE", "RUNTIME_NOT_INSTALLED",
  "STRUCTURED_OUTPUT_NATIVE_SCHEMA_VIOLATION", "STRUCTURED_OUTPUT_NOT_VERIFIED",
  "STRUCTURED_OUTPUT_UNSUPPORTED", "UNSUPPORTED_BACKEND",
  "UNSUPPORTED_PROVIDER_RUNTIME_COMBINATION",
];

const KNOWN_ERROR_CODES = [
  "UNSUPPORTED_FORMAT", "NO_TEXT", "NO_CONTENT", "TOO_SHORT", "TOO_LONG",
  "FILE_TOO_LARGE", "CORRUPTED", "SAVE_FAILED", "AI_NOT_CONFIGURED",
  "EXTRACTION_FAILED", "ENCRYPTED", "DECOMPRESSION_BOMB",
  "IMPORT_EXCLUSION_INVALID", "IMPORT_EXCLUSION_EMPTY",
  "IMPORT_CONFIRMATION_IMMUTABLE", "RATE_LIMITED",
  "AI_EXECUTION_TIMEOUT", "STRUCTURED_OUTPUT_TRUNCATED",
  "IMPORT_VALIDATION_FAILED", "QUOTA_EXCEEDED", "NOT_ENTITLED",
];

const AI_OUTPUT_INVALID_CODES = [
  "STRUCTURED_OUTPUT_PARSE_FAILED",
  "STRUCTURED_OUTPUT_SCHEMA_FAILED",
  "STRUCTURED_OUTPUT_RETRY_EXHAUSTED",
];

const AI_SETTINGS_ACTION_KEYS = new Set<string>([
  "AI_UNAVAILABLE",
  "AI_NOT_CONFIGURED",
  "AI_EXECUTION_TIMEOUT",
  "STRUCTURED_OUTPUT_TRUNCATED",
  "AI_OUTPUT_INVALID",
  "IMPORT_VALIDATION_FAILED",
  "QUOTA_EXCEEDED",
  "NOT_ENTITLED",
]);

function formatFileSize(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  const mb = bytes / (1024 * 1024);
  return `${mb >= 10 ? mb.toFixed(0) : mb.toFixed(1)} MB`;
}

async function sniffUploadKind(file: File): Promise<FileKind | null> {
  try {
    const header = new Uint8Array(await file.slice(0, 4).arrayBuffer());
    if (header[0] === 0x25 && header[1] === 0x50 && header[2] === 0x44 && header[3] === 0x46) return "pdf";
    if (header[0] === 0x50 && header[1] === 0x4b && header[2] === 0x03 && header[3] === 0x04) return "docx";
  } catch {
    // Older embedded browsers may not implement Blob.arrayBuffer; fall back to
    // the extension below and leave magic-byte enforcement to the server.
  }
  const name = file.name.toLowerCase();
  if (name.endsWith(".pdf")) return "pdf";
  if (name.endsWith(".docx")) return "docx";
  return null;
}

async function readImportResponse(
  response: Response,
  onStage: (stage: ProcessingPhase) => void,
): Promise<CanonicalImportPreview> {
  const contentType = typeof response.headers?.get === "function"
    ? response.headers.get("content-type") ?? ""
    : "";

  if (response.body && contentType.includes("application/x-ndjson")) {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let preview: CanonicalImportPreview | null = null;

    const handleLine = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let event: { type?: string; stage?: string; code?: string; preview?: CanonicalImportPreview };
      try {
        event = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (event.type === "stage" && STREAM_STAGES.has(event.stage as ProcessingPhase)) {
        onStage(event.stage as ProcessingPhase);
        return;
      }
      if (event.type === "error") throw new Error(event.code ?? "AI_PARSE_FAILED");
      if (event.type === "preview" && event.preview) preview = event.preview;
    };

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) handleLine(line);
    }
    handleLine(buffer);
    if (preview) return preview;
    throw new Error("AI_PARSE_FAILED");
  }

  // Compatibility fallback for tests and for any older local backend that still
  // answers with one JSON payload instead of the progress stream.
  const result = await response.json();
  if (!response.ok) throw new Error(result.code ?? "AI_PARSE_FAILED");
  return result;
}

function errorKeyFor(code: string): string {
  if (KNOWN_ERROR_CODES.includes(code)) return code;
  if (AI_OUTPUT_INVALID_CODES.includes(code)) return "AI_OUTPUT_INVALID";
  if (AI_UNAVAILABLE_CODES.includes(code)) return "AI_UNAVAILABLE";
  return "AI_PARSE_FAILED";
}

function FileSummaryCard({
  file,
  kind,
  onRemove,
}: {
  file: File;
  kind: FileKind | null;
  onRemove?: () => void;
}) {
  const { t } = useI18n();
  return (
    <div className="flex items-center gap-3 rounded-lg border bg-muted/30 px-3 py-2">
      <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-background text-muted-foreground">
        <FileText className="h-4 w-4" />
      </div>
      <div className="min-w-0 flex-1">
        <div className="truncate text-sm font-medium">{file.name}</div>
        <div className="mt-0.5 text-xs text-muted-foreground">
          {kind ? t(`canonicalImport.fileType.${kind}`) : t("canonicalImport.fileType.unknown")}
          {" · "}
          {formatFileSize(file.size)}
        </div>
      </div>
      {onRemove && (
        <Button type="button" size="icon" variant="ghost" className="h-8 w-8 shrink-0" onClick={onRemove}>
          <X className="h-4 w-4" />
          <span className="sr-only">{t("canonicalImport.removeFile")}</span>
        </Button>
      )}
    </div>
  );
}

export function CanonicalResumeImport() {
  const { t } = useI18n();
  const router = useRouter();
  const inputRef = useRef<HTMLInputElement>(null);
  const busy = useRef(false);
  const controller = useRef<AbortController | null>(null);
  // Durable import identity: one opaque id per logical import, reused by every
  // retry of the same upload so the server replays one operation.
  const requestId = useRef<string | null>(null);
  const selectionSeq = useRef(0);
  const startedAt = useRef(0);

  const [open, setOpen] = useState(false);
  const [phase, setPhase] = useState<Phase>("idle");
  const [file, setFile] = useState<File | null>(null);
  const [fileKind, setFileKind] = useState<FileKind | null>(null);
  const [preview, setPreview] = useState<CanonicalImportPreview | null>(null);
  const [excluded, setExcluded] = useState<ReadonlySet<string>>(new Set());
  const [excludeProfile, setExcludeProfile] = useState(false);
  const [error, setError] = useState<ImportErrorState | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);

  const active = phase !== "idle";
  const processing = phase !== "idle" && phase !== "saving";
  const totalItems = preview?.parsed.sections.reduce((count, section) => count + section.items.length, 0) ?? 0;
  const allExcluded = totalItems > 0 && excluded.size >= totalItems;
  const errorKey = error ? errorKeyFor(error.code) : null;
  const aiError = errorKey === "AI_UNAVAILABLE" || errorKey === "AI_NOT_CONFIGURED";
  const showAiSettingsAction = errorKey !== null && AI_SETTINGS_ACTION_KEYS.has(errorKey);
  const canRetryUpload = Boolean(error && error.retryable !== false && file && error.source !== "save");

  useEffect(() => {
    if (!processing) return;
    const update = () => setElapsedSeconds(Math.max(0, Math.floor((Date.now() - startedAt.current) / 1000)));
    update();
    const timer = window.setInterval(update, 1000);
    return () => window.clearInterval(timer);
  }, [processing]);

  useEffect(() => () => {
    controller.current?.abort();
  }, []);

  const resetImport = () => {
    selectionSeq.current += 1;
    controller.current?.abort();
    requestId.current = null;
    setFile(null);
    setFileKind(null);
    setPreview(null);
    setError(null);
    setExcluded(new Set());
    setExcludeProfile(false);
    setDragActive(false);
    setElapsedSeconds(0);
    setPhase("idle");
  };

  const closeAndReset = () => {
    resetImport();
    setOpen(false);
  };

  const openFilePicker = () => {
    if (!active) inputRef.current?.click();
  };

  const acceptFile = async (selected: File) => {
    const seq = ++selectionSeq.current;
    setError(null);
    setPreview(null);
    setExcluded(new Set());
    setExcludeProfile(false);
    setFile(selected);
    setFileKind(null);
    // A new file selection is a new logical import — mint a fresh requestId;
    // only an explicit retry reuses the current one.
    requestId.current = crypto.randomUUID();

    const limit = APP_CONSTANTS.RESUME_IMPORT_MAX_FILE_SIZE_BYTES;
    if (selected.size > limit) {
      setError({
        code: "FILE_TOO_LARGE",
        source: "file",
        retryable: false,
        actualSize: selected.size,
        limitSize: limit,
      });
      return;
    }

    const kind = await sniffUploadKind(selected);
    if (seq !== selectionSeq.current) return;
    if (!kind) {
      setError({ code: "UNSUPPORTED_FORMAT", source: "file", retryable: false });
      return;
    }
    setFileKind(kind);
  };

  const onFileInputChange = (event: ChangeEvent<HTMLInputElement>) => {
    const selected = event.target.files?.[0];
    if (selected) void acceptFile(selected);
    event.target.value = "";
  };

  const removeFile = () => {
    selectionSeq.current += 1;
    requestId.current = null;
    setFile(null);
    setFileKind(null);
    setError(null);
  };

  const upload = async (uploadFile: File) => {
    if (busy.current) return;
    busy.current = true;
    startedAt.current = Date.now();
    setElapsedSeconds(0);
    setError(null);
    setPreview(null);
    setPhase("uploading");
    const abort = new AbortController();
    controller.current = abort;
    try {
      const form = new FormData();
      form.set("file", uploadFile);
      form.set("requestId", requestId.current ?? (requestId.current = crypto.randomUUID()));
      form.set("stream", "1");
      const response = await fetch("/api/profile/resume-import", {
        method: "POST",
        body: form,
        signal: abort.signal,
      });
      const result = await readImportResponse(response, (stage) => {
        if (!abort.signal.aborted) setPhase(stage);
      });
      if (!abort.signal.aborted) {
        setPreview(result);
        setExcluded(new Set());
        setExcludeProfile(false);
      }
    } catch (reason) {
      if (!abort.signal.aborted) {
        setError({
          code: reason instanceof Error ? reason.message : "AI_PARSE_FAILED",
          source: "upload",
        });
      }
    } finally {
      busy.current = false;
      if (!abort.signal.aborted) setPhase("idle");
    }
  };

  const toggleItem = (ref: string) => setExcluded((previous) => {
    const next = new Set(previous);
    if (next.has(ref)) next.delete(ref); else next.add(ref);
    return next;
  });

  const selectAll = () => setExcluded(new Set());
  const selectNone = () => {
    if (!preview) return;
    setExcluded(new Set(preview.parsed.sections.flatMap((section, sectionIndex) =>
      section.items.map((_, itemIndex) => importItemRef(sectionIndex, itemIndex)))));
  };

  const confirm = async () => {
    if (!preview || busy.current) return;
    busy.current = true;
    setPhase("saving");
    setError(null);
    try {
      const response = await fetch("/api/profile/resume-import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          approval: preview.approval,
          excludedItemRefs: [...excluded].sort(),
          excludeProfileImport: excludeProfile,
        }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.code ?? "SAVE_FAILED");
      setOpen(false);
      router.push(`/dashboard/profile/resumes/${result.variantId}`);
    } catch (reason) {
      // Selection errors get their own copy; everything else stays SAVE_FAILED.
      const code = reason instanceof Error ? reason.message : "";
      setError({
        code: ["IMPORT_EXCLUSION_INVALID", "IMPORT_EXCLUSION_EMPTY", "IMPORT_CONFIRMATION_IMMUTABLE"].includes(code) ? code : "SAVE_FAILED",
        source: "save",
      });
    } finally {
      busy.current = false;
      setPhase("idle");
    }
  };

  const handleOpenChange = (nextOpen: boolean) => {
    if (nextOpen) {
      setOpen(true);
      return;
    }
    // A confirm is short-lived and already durable; do not make its outcome
    // ambiguous by closing mid-write. Upload cancellation remains immediate.
    if (phase === "saving") return;
    closeAndReset();
  };

  const currentStageIndex = PROCESSING_STAGES.indexOf(phase as ProcessingPhase);
  const dialogTitle = preview
    ? t("canonicalImport.review")
    : processing
      ? t("canonicalImport.processingTitle")
      : t("canonicalImport.open");
  const dialogDescription = preview
    ? t("canonicalImport.reviewDescription")
    : processing
      ? t("canonicalImport.processingDescription")
      : t("canonicalImport.importDescription");
  const limitText = formatFileSize(APP_CONSTANTS.RESUME_IMPORT_MAX_FILE_SIZE_BYTES);
  const validationErrorKey = errorKey === "IMPORT_VALIDATION_FAILED" && fileKind
    ? `${errorKey}_${fileKind.toUpperCase()}`
    : errorKey;
  const errorMessage = validationErrorKey
    ? validationErrorKey === "FILE_TOO_LARGE" && error?.actualSize && error?.limitSize
      ? t("canonicalImport.errors.FILE_TOO_LARGE_DETAIL", {
          size: formatFileSize(error.actualSize),
          limit: formatFileSize(error.limitSize),
        })
      : t(`canonicalImport.errors.${validationErrorKey}`)
    : null;

  return (
    <>
      <Button variant="outline" onClick={() => setOpen(true)}>
        <FileUp className="h-4 w-4" />
        {t("canonicalImport.open")}
      </Button>
      <Dialog open={open} onOpenChange={handleOpenChange}>
        <DialogContent
          data-testid="canonical-resume-import"
          className="flex max-h-[88vh] w-[calc(100vw-2rem)] max-w-4xl flex-col gap-0 overflow-hidden p-0"
        >
          <DialogHeader className="border-b px-5 py-4 pr-12">
            <DialogTitle>{dialogTitle}</DialogTitle>
            <DialogDescription>{dialogDescription}</DialogDescription>
          </DialogHeader>

          <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
            <input
              ref={inputRef}
              type="file"
              accept=".pdf,.docx"
              aria-label={t("canonicalImport.choose")}
              className="hidden"
              disabled={active}
              onChange={onFileInputChange}
              data-testid="canonical-resume-file-input"
            />

            {!preview && !processing && (
              <div className="space-y-4">
                {!file ? (
                  <div
                    role="button"
                    tabIndex={0}
                    className={cn(
                      "flex min-h-44 cursor-pointer flex-col items-center justify-center rounded-lg border-2 border-dashed px-6 py-8 text-center transition-colors",
                      "hover:border-primary/60 hover:bg-primary/5 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2",
                      dragActive ? "border-primary bg-primary/10" : "border-border bg-muted/20",
                    )}
                    onClick={openFilePicker}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        openFilePicker();
                      }
                    }}
                    onDragEnter={(event) => {
                      event.preventDefault();
                      setDragActive(true);
                    }}
                    onDragOver={(event) => {
                      event.preventDefault();
                      setDragActive(true);
                    }}
                    onDragLeave={() => setDragActive(false)}
                    onDrop={(event) => {
                      event.preventDefault();
                      setDragActive(false);
                      const dropped = event.dataTransfer.files?.[0];
                      if (dropped) void acceptFile(dropped);
                    }}
                  >
                    <div className="mb-3 flex h-11 w-11 items-center justify-center rounded-full bg-primary/10 text-primary">
                      <FileUp className="h-5 w-5" />
                    </div>
                    <p className="font-medium">{t("canonicalImport.dropzoneTitle")}</p>
                    <p className="mt-1 text-sm text-muted-foreground">
                      {t("canonicalImport.dropzoneHint", { limit: limitText })}
                    </p>
                    <p className="mt-3 flex items-center gap-1.5 text-xs text-muted-foreground">
                      <Lock className="h-3.5 w-3.5" />
                      {t("canonicalImport.privacyNote")}
                    </p>
                  </div>
                ) : (
                  <FileSummaryCard file={file} kind={fileKind} onRemove={removeFile} />
                )}

                {error && errorMessage && (
                  <Alert variant="destructive">
                    <AlertCircle className="h-4 w-4" />
                    <AlertTitle>{t("canonicalImport.errorTitle")}</AlertTitle>
                    <AlertDescription>
                      <p>{errorMessage}</p>
                      {aiError && <p>{t("canonicalImport.aiErrorHint")}</p>}
                      <div className="mt-3 flex flex-wrap gap-2">
                        {canRetryUpload && file && (
                          <Button type="button" size="sm" variant="outline" onClick={() => void upload(file)}>
                            {t("common.retry")}
                          </Button>
                        )}
                        {error.source !== "save" && (
                          <Button type="button" size="sm" variant="outline" onClick={openFilePicker}>
                            {t("canonicalImport.chooseAnother")}
                          </Button>
                        )}
                        {showAiSettingsAction && (
                          <Button type="button" size="sm" variant="outline" asChild>
                            <Link href="/dashboard/settings?section=ai-services">{t("canonicalImport.openAiSettings")}</Link>
                          </Button>
                        )}
                      </div>
                      {canRetryUpload && (
                        <p className="mt-2 text-xs opacity-85">
                          {t("canonicalImport.retryBillingHint")}
                        </p>
                      )}
                    </AlertDescription>
                  </Alert>
                )}

                {file && (
                  <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
                    <Button type="button" variant="ghost" onClick={closeAndReset}>
                      {t("common.cancel")}
                    </Button>
                    {!error && (
                      <Button
                        type="button"
                        disabled={!fileKind || active}
                        onClick={() => void upload(file)}
                      >
                        {t("canonicalImport.start")}
                      </Button>
                    )}
                  </div>
                )}
              </div>
            )}

            {processing && file && (
              <div className="space-y-4">
                <FileSummaryCard file={file} kind={fileKind} />
                <section className="rounded-lg border bg-muted/20 p-4">
                  <ol className="space-y-3">
                    {PROCESSING_STAGES.map((stage, index) => {
                      const complete = currentStageIndex > index;
                      const current = currentStageIndex === index;
                      return (
                        <li key={stage} className="flex items-center gap-3">
                          {complete ? (
                            <CheckCircle2 className="h-5 w-5 shrink-0 text-success" />
                          ) : current ? (
                            <Spinner role="presentation" className="h-5 w-5 shrink-0 text-primary" />
                          ) : (
                            <span className="flex h-5 w-5 shrink-0 items-center justify-center">
                              <span className="h-2 w-2 rounded-full bg-muted-foreground/30" />
                            </span>
                          )}
                          <div className="min-w-0">
                            <div className={cn("text-sm", current ? "font-medium" : complete ? "text-muted-foreground" : "text-muted-foreground/70")}>
                              {t(`canonicalImport.stage.${stage}`)}
                            </div>
                            {current && (
                              <div className="mt-0.5 text-xs text-muted-foreground">
                                {t(`canonicalImport.stageDescription.${stage}`)}
                              </div>
                            )}
                          </div>
                        </li>
                      );
                    })}
                  </ol>
                  <div className="mt-4 flex flex-wrap items-center gap-x-3 gap-y-1 border-t pt-3 text-xs text-muted-foreground">
                    <p role="status" className="font-medium text-foreground">
                      {t(`canonicalImport.stage.${phase}`)}
                    </p>
                    <span className="flex items-center gap-1">
                      <Clock3 className="h-3.5 w-3.5" />
                      {t("canonicalImport.elapsed", { seconds: elapsedSeconds })}
                    </span>
                  </div>
                  <p className="mt-2 text-xs text-muted-foreground">{t("canonicalImport.processingHint")}</p>
                  <div className="mt-4 flex justify-end">
                    <Button type="button" variant="ghost" onClick={closeAndReset}>
                      {t("common.cancel")}
                    </Button>
                  </div>
                </section>
              </div>
            )}

            {preview && (
              <div className="space-y-4">
                {error && errorMessage && (
                  <Alert variant="destructive">
                    <AlertCircle className="h-4 w-4" />
                    <AlertTitle>{t("canonicalImport.errorTitle")}</AlertTitle>
                    <AlertDescription>{errorMessage}</AlertDescription>
                  </Alert>
                )}
                <CanonicalResumeImportReview
                  preview={preview}
                  excluded={excluded}
                  excludeProfile={excludeProfile}
                  active={active}
                  onToggleItem={toggleItem}
                  onExcludeProfileChange={setExcludeProfile}
                  onSelectAll={selectAll}
                  onSelectNone={selectNone}
                />
              </div>
            )}
          </div>

          {preview && (
            <div className="border-t bg-background px-5 py-3">
              <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0 text-sm text-muted-foreground">
                  {phase === "saving" ? (
                    <p role="status" className="flex items-center gap-2 text-foreground">
                      <Spinner role="presentation" className="h-4 w-4" />
                      {t("canonicalImport.saving")}
                    </p>
                  ) : (
                    <span>
                      {t("canonicalImport.footerSelection", {
                        count: totalItems - excluded.size,
                        total: totalItems,
                      })}
                    </span>
                  )}
                </div>
                <div className="flex justify-end gap-2">
                  <Button type="button" variant="ghost" onClick={closeAndReset} disabled={phase === "saving"}>
                    {t("common.cancel")}
                  </Button>
                  <Button type="button" onClick={() => void confirm()} disabled={active || allExcluded}>
                    {phase === "saving" && <Spinner role="presentation" className="h-4 w-4" />}
                    {t("canonicalImport.confirm")}
                  </Button>
                </div>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
