import "server-only";
import { createHash } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import prisma from "@/lib/db";
import { assertResumeV1Writable } from "@/lib/career/capabilities";
import { extractText, sniffFileType } from "@/lib/ai/import/extract-text";
import { preprocessText } from "@/lib/ai/tools/preprocessing";
import { checkRateLimit } from "@/lib/ai/rate-limiter";
import { APP_CONSTANTS } from "@/lib/constants";
import { CANONICAL_IMPORT_PROMPT } from "@/lib/ai/resume-import/canonicalPrompt";
import {
  extractImportValidationCode,
  extractImportValidationDiagnostic,
  safeImportName,
  sanitizeImportValidationDiagnostic,
  validateResumeImport,
  validateResumeImportWithReport,
  type ParsedResumeImport,
  type ResumeImportValidationDiagnostic,
} from "@/lib/career/resumeImportContract";
import { canonicalImportJsonSchema } from "@/lib/ai/resume-import/canonicalSchema";
import { inspectResumeImport, persistResumeImport } from "@/lib/career/canonicalResumeImport";
import { importPreviewRefs } from "@/lib/career/resumeImportSelection";
import { issueImportApproval, readImportApproval } from "@/lib/career/resumeImportApproval";
import {
  executeDurableResumeImport,
  markResumeImportConfirmed,
  RESUME_IMPORT_REQUEST_ID_PATTERN,
} from "@/lib/career/resumeImportAttempt";
import { AIBusinessError } from "@/lib/ai/connections";

const schema = canonicalImportJsonSchema();
const fail = (code: string, status = 422) => NextResponse.json({ code }, { status });

type ImportStage = "extracting" | "parsing" | "preparing";

type ImportPreviewPayload = {
  parsed: ParsedResumeImport;
  rawText: string;
  name: string;
  summary: { created: number; reused: number; conflicts: string[] };
  approval: string;
  previewRefs: string[];
  uncoveredSegments?: string[];
};

type ImportStreamEvent =
  | { type: "stage"; stage: ImportStage }
  | { type: "preview"; preview: ImportPreviewPayload }
  | { type: "error"; code: string };

class ImportFailure extends Error {
  code: string;
  status: number;
  detailCode?: string;
  diagnostic?: ResumeImportValidationDiagnostic;

  constructor(code: string, status = 422, detailCode?: string, diagnostic?: ResumeImportValidationDiagnostic) {
    super(code);
    this.code = code;
    this.status = status;
    this.detailCode = detailCode;
    this.diagnostic = diagnostic
      ? sanitizeImportValidationDiagnostic(diagnostic) ?? undefined
      : undefined;
  }
}

/** Same mapping the sibling canonical route applies to structured failures. */
function structuredErrorStatus(code: string): number {
  if (code === "RUNTIME_NOT_AVAILABLE" || code === "BACKEND_UNAVAILABLE" ||
      code === "MANAGED_RUNTIME_UNAVAILABLE" || code === "MANAGED_BINDING_UNAVAILABLE" ||
      code === "MANAGED_AUTH_REQUIRED") return 503;
  if (code === "AI_EXECUTION_TIMEOUT") return 504;
  if (code === "AI_REQUEST_TOO_LARGE") return 413;
  if (code === "IMPORT_VALIDATION_FAILED") return 422;
  return 502;
}

function asImportFailure(error: unknown): ImportFailure {
  if (error instanceof ImportFailure) return error;
  if (error instanceof AIBusinessError) {
    return new ImportFailure(error.code, structuredErrorStatus(error.code));
  }
  const validationCode = extractImportValidationCode(error);
  if (validationCode) {
    return new ImportFailure(
      "IMPORT_VALIDATION_FAILED",
      422,
      validationCode,
      extractImportValidationDiagnostic(error) ?? undefined,
    );
  }
  return new ImportFailure("AI_PARSE_FAILED", 502);
}

/**
 * Emit sanitized structured diagnostics to stderr (captured by backend-stderr.log).
 * Never logs filenames, raw resume text, model outputs, or any user PII.
 */
function logImportDiagnostic(meta: {
  stage: ImportStage | "preflight";
  errorCode: string;
  detailCode?: string;
  diagnostic?: ResumeImportValidationDiagnostic;
  fileKind: "pdf" | "docx" | null;
  fileSize: number;
  rawTextLength?: number;
  resolvedModel?: string;
}) {
  if (process.env.NODE_ENV === "test") return;
  console.error("[resume-import] failed", JSON.stringify(meta));
}

async function createImportPreview({
  req,
  userId,
  file,
  requestId,
  onStage,
}: {
  req: NextRequest;
  userId: string;
  file: File;
  requestId: string;
  onStage?: (stage: ImportStage) => void;
}): Promise<ImportPreviewPayload> {
  let stage: ImportStage | "preflight" = "preflight";
  let fileKind: "pdf" | "docx" | null = null;
  let rawTextLength: number | undefined;
  let resolvedModel: string | undefined;

  const toLoggedFailure = (error: unknown): ImportFailure => {
    const failure = asImportFailure(error);
    logImportDiagnostic({
      stage,
      errorCode: failure.code,
      detailCode: failure.detailCode,
      diagnostic: failure.diagnostic,
      fileKind,
      fileSize: file.size,
      rawTextLength,
      resolvedModel,
    });
    return failure;
  };

  if (file.size > APP_CONSTANTS.RESUME_IMPORT_MAX_FILE_SIZE_BYTES) {
    throw toLoggedFailure(new ImportFailure("FILE_TOO_LARGE", 413));
  }

  const bytes = Buffer.from(await file.arrayBuffer());
  const type = sniffFileType(bytes);
  fileKind = type;
  // Browser MIME types are OS-dependent (Windows can hand us an empty or
  // generic type for a valid DOCX). The magic bytes are the trust boundary;
  // extraction still validates the document before any AI work starts.
  if (!type) throw toLoggedFailure(new ImportFailure("UNSUPPORTED_FORMAT"));

  // Bytes remain in memory: no upload paths, File rows, or temp-file cleanup.
  stage = "extracting";
  onStage?.("extracting");
  const extracted = await extractText(bytes);
  if (!extracted.success) throw toLoggedFailure(new ImportFailure(extracted.error.code));
  if (extracted.data.truncated) throw toLoggedFailure(new ImportFailure("TOO_LONG"));
  const rawText = extracted.data.text;
  rawTextLength = rawText.length;
  const validation = await preprocessText(rawText);
  if (!validation.success) throw toLoggedFailure(new ImportFailure(validation.error.code));

  stage = "parsing";
  onStage?.("parsing");
  let result: Awaited<ReturnType<typeof executeDurableResumeImport>>;
  try {
    // The durable attempt row exists before the first model call: the
    // request id doubles as the ResumeVariant id (idempotent confirm), a
    // Managed resolution binds `resume-version:<id>` and the operation
    // replays under that identity instead of double-billing a retry.
    result = await executeDurableResumeImport(prisma, {
      userId,
      requestId,
      requestSha: createHash("sha256").update(rawText).digest("hex"),
      execution: {
        prompt: `${CANONICAL_IMPORT_PROMPT}\n\n<resume_source>\n${rawText}\n</resume_source>`,
        schema, schemaName: "canonical_resume_import",
        timeoutMs: APP_CONSTANTS.AI_RESUME_IMPORT_TIMEOUT_MS,
        signal: AbortSignal.any([req.signal, AbortSignal.timeout(APP_CONSTANTS.AI_RESUME_IMPORT_TIMEOUT_MS)]),
      },
      // Validate BEFORE caching EXECUTED so a bad model payload never poisons
      // Retry into replaying the same invalid response forever.
      validate: (value) => validateResumeImport(value, rawText),
    });
  } catch (error) {
    throw toLoggedFailure(error);
  }

  // Managed RESUME / GLOBAL_DEFAULT assignment. Broken explicit assignments never fall back.
  // The stable business code propagates verbatim — degrading quota/auth/managed
  // failures to AI_PARSE_FAILED would hide the real cause from the client.
  if (result.kind !== "ok") {
    resolvedModel = result.resolvedModel;
    if (result.code === "NOT_CONFIGURED") throw toLoggedFailure(new ImportFailure("AI_NOT_CONFIGURED", 502));
    throw toLoggedFailure(new ImportFailure(
      result.code,
      structuredErrorStatus(result.code),
      result.detailCode,
      result.validationDiagnostic,
    ));
  }
  resolvedModel = result.resolvedModel;

  stage = "preparing";
  onStage?.("preparing");
  try {
    const report = validateResumeImportWithReport(result.value, rawText);
    const parsed = report.parsed;
    const name = safeImportName(file.name);
    const summary = await inspectResumeImport(prisma, userId, parsed);
    const approval = issueImportApproval({ userId, name, rawText, parsed,
      resolvedConnectionId: result.resolvedConnectionId, resolvedModel: result.resolvedModel,
      managedAiProvenance: result.managedAiProvenance }, result.attemptId);
    return {
      parsed,
      rawText,
      name,
      summary,
      approval,
      previewRefs: importPreviewRefs(parsed),
      ...(report.uncoveredSegments.length > 0 ? { uncoveredSegments: report.uncoveredSegments } : {}),
    };
  } catch (error) {
    throw toLoggedFailure(error);
  }
}

function streamImportPreview(args: {
  req: NextRequest;
  userId: string;
  file: File;
  requestId: string;
}): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false;
      const send = (event: ImportStreamEvent) => {
        if (closed || args.req.signal.aborted) return;
        try {
          controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
        } catch {
          closed = true;
        }
      };
      try {
        const preview = await createImportPreview({
          ...args,
          onStage: (stage) => send({ type: "stage", stage }),
        });
        send({ type: "preview", preview });
      } catch (error) {
        if (!args.req.signal.aborted) {
          send({ type: "error", code: asImportFailure(error).code });
        }
      } finally {
        if (!closed) {
          try { controller.close(); } catch { /* Client disconnected mid-stream. */ }
        }
      }
    },
  });
  return new Response(stream, {
    headers: {
      "content-type": "application/x-ndjson; charset=utf-8",
      "cache-control": "no-store, no-transform",
    },
  });
}

/** Same route owns preview and confirm so the ephemeral signing key has one runtime owner. */
export async function POST(req: NextRequest) {
  const session = await auth();
  const userId = session?.user?.id;
  if (!userId) return fail("UNAUTHENTICATED", 401);
  try { await assertResumeV1Writable(prisma); }
  catch { return fail("IMPORT_NOT_ENABLED", 403); }

  if (req.headers.get("content-type")?.includes("application/json")) {
    try {
      const { approval, excludedItemRefs, excludeProfileImport } = await req.json();
      const input = readImportApproval(approval, userId);
      const variant = await persistResumeImport(prisma, userId, {
        ...input,
        selection: { excludedItemRefs, excludeProfileImport },
      });
      await markResumeImportConfirmed(prisma, userId, input.requestId);
      return NextResponse.json({ variantId: variant.id });
    } catch (error) {
      if (error instanceof AIBusinessError) {
        return fail(error.code, structuredErrorStatus(error.code));
      }
      // Selection errors are caller-correctable 4xx, not generic save conflicts.
      const code = error instanceof Error ? error.message : "";
      if (code === "IMPORT_EXCLUSION_INVALID" || code === "IMPORT_EXCLUSION_EMPTY") {
        return fail(code, 422);
      }
      if (code === "IMPORT_CONFIRMATION_IMMUTABLE") return fail(code, 409);
      return fail("SAVE_FAILED", 409);
    }
  }
  if (!checkRateLimit(userId).allowed) return fail("RATE_LIMITED", 429);
  // Refuse oversized requests before parsing multipart where length is available.
  const length = Number(req.headers.get("content-length") ?? 0);
  if (length > APP_CONSTANTS.RESUME_IMPORT_MAX_FILE_SIZE_BYTES + 65536) return fail("FILE_TOO_LARGE", 413);
  let file: File;
  let requestId: string;
  let progressStream = false;
  try {
    const form = await req.formData();
    const uploaded = form.get("file");
    if (!(uploaded instanceof File)) return fail("UNSUPPORTED_FORMAT");
    file = uploaded;
    progressStream = form.get("stream") === "1";
    // Durable import identity (P1-01): the client mints this opaque id
    // before the first request and reuses it on transport retries, so the
    // same logical import always resolves to the same durable attempt.
    const supplied = form.get("requestId");
    if (typeof supplied !== "string" || !RESUME_IMPORT_REQUEST_ID_PATTERN.test(supplied)) {
      return fail("IMPORT_REQUEST_ID_REQUIRED", 400);
    }
    requestId = supplied;
  } catch { return fail("UNSUPPORTED_FORMAT"); }

  if (progressStream) {
    return streamImportPreview({ req, userId, file, requestId });
  }

  try {
    return NextResponse.json(await createImportPreview({ req, userId, file, requestId }));
  } catch (error) {
    const failure = asImportFailure(error);
    return fail(failure.code, failure.status);
  }
}
