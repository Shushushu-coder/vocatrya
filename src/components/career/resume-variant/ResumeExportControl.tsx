"use client";
import { useEffect, useRef, useState } from "react";
import { ChevronDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { findReusableResumeExport } from "@/actions/resumeVariant.actions";
import { useI18n } from "@/i18n";

type Artifact = { id: string; fileName: string };
type Stage = "exportLookingUp" | "exportRendering" | "exportSaving" | "exportDownloading";

function safeFileBaseName(value: string | undefined): string {
  const base = (value?.trim() || "resume").replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").replace(/[. ]+$/g, "");
  return base || "resume";
}

function downloadBlob(blob: Blob, fileName: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

function contentDispositionFileName(header: string | null): string | null {
  if (!header) return null;
  const encoded = /filename\*=UTF-8''([^;]+)/i.exec(header)?.[1];
  if (encoded) {
    try { return decodeURIComponent(encoded); } catch { /* fall through */ }
  }
  return /filename="([^"]+)"/i.exec(header)?.[1] ?? null;
}

export function ResumeExportControl({ versionId, status, archived, fileBaseName, beforeExport, onBusyChange }: {
  versionId: string;
  status: string;
  archived: boolean;
  fileBaseName?: string;
  beforeExport?: () => Promise<boolean>;
  onBusyChange?: (busy: boolean) => void;
}) {
  const { t } = useI18n();
  const [desktop, setDesktop] = useState(false);
  const [stage, setStage] = useState<Stage | null>(null);
  const [error, setError] = useState<string | null>(null);
  const busy = useRef(false);
  useEffect(() => { setDesktop(typeof window.vocatryaResume?.printToPDF === "function"); }, []);

  const exportPersistent = async (selectedFormat: "PDF" | "DOCX", bridge: NonNullable<typeof window.vocatryaResume> | undefined) => {
    setStage("exportLookingUp");
    const reusable = selectedFormat === "PDF" ? await findReusableResumeExport(versionId) : { success: true as const, data: null };
    if (!reusable.success) throw new Error("exportLookupFailed");
    let artifact = reusable.data as Artifact | null;
    if (!artifact) {
      if (archived) throw new Error("exportArchivedUnavailable");
      setStage("exportRendering");
      if (selectedFormat === "DOCX") {
        const response = await fetch(`/api/profile/resume-artifacts?versionId=${encodeURIComponent(versionId)}&format=DOCX`, { method: "POST" });
        if (!response.ok) throw new Error("exportRenderFailed");
        artifact = await response.json() as Artifact;
      } else {
        const rendered = await bridge!.printToPDF(versionId);
        if (!rendered.ok) throw new Error(rendered.code === "timeout" ? "exportRenderTimeout" : "exportRenderFailed");
        setStage("exportSaving");
        const response = await fetch(`/api/profile/resume-artifacts?versionId=${encodeURIComponent(versionId)}`, {
          method: "POST", headers: { "Content-Type": "application/pdf" },
          body: new Blob([new Uint8Array(rendered.bytes)], { type: "application/pdf" }),
        });
        if (!response.ok) throw new Error("exportSaveFailed");
        artifact = await response.json() as Artifact;
      }
    }
    setStage("exportDownloading");
    const response = await fetch(`/api/profile/resume-artifacts/${encodeURIComponent(artifact.id)}`, { cache: "no-store" });
    if (!response.ok) {
      const result = await response.json().catch(() => null);
      throw new Error(result?.code === "ARTIFACT_BYTES_MISSING" ? "exportBytesMissing" : "exportDownloadFailed");
    }
    downloadBlob(await response.blob(), artifact.fileName);
  };

  const exportDraft = async (selectedFormat: "PDF" | "DOCX", bridge: NonNullable<typeof window.vocatryaResume> | undefined) => {
    setStage("exportRendering");
    if (selectedFormat === "PDF") {
      const rendered = await bridge!.printToPDF(versionId);
      if (!rendered.ok) throw new Error(rendered.code === "timeout" ? "exportRenderTimeout" : "exportRenderFailed");
      setStage("exportDownloading");
      downloadBlob(
        new Blob([new Uint8Array(rendered.bytes)], { type: "application/pdf" }),
        `${safeFileBaseName(fileBaseName)}.pdf`,
      );
      return;
    }
    const response = await fetch(`/api/profile/resume-artifacts?versionId=${encodeURIComponent(versionId)}&format=DOCX&ephemeral=1`, { method: "POST" });
    if (!response.ok) throw new Error("exportRenderFailed");
    setStage("exportDownloading");
    const fileName = contentDispositionFileName(response.headers.get("content-disposition")) ?? `${safeFileBaseName(fileBaseName)}.docx`;
    downloadBlob(await response.blob(), fileName);
  };

  const exportFile = async (selectedFormat: "PDF" | "DOCX") => {
    const bridge = window.vocatryaResume;
    if (busy.current || (selectedFormat === "PDF" && !bridge)) return;
    busy.current = true;
    onBusyChange?.(true);
    setError(null);
    try {
      if (beforeExport && !(await beforeExport())) return;
      if (status === "DRAFT" && !archived) await exportDraft(selectedFormat, bridge);
      else await exportPersistent(selectedFormat, bridge);
    } catch (error) {
      const key = error instanceof Error && error.message.startsWith("export") ? error.message : "exportDownloadFailed";
      setError(t(`resumeVariants.${key}`));
    } finally {
      busy.current = false;
      onBusyChange?.(false);
      setStage(null);
    }
  };

  const supportedStatus = status === "DRAFT" || status === "FROZEN" || status === "SUBMITTED";
  return (
    <div className="space-y-1" data-testid="resume-export-control">
      <div className="flex items-center">
        <Button size="sm" className="rounded-r-none" disabled={!desktop || stage !== null || (!archived && !supportedStatus)} onClick={() => void exportFile("PDF")}>
          {stage ? t(`resumeVariants.${stage}`) : t(archived ? "resumeVariants.downloadExport" : "resumeVariants.exportPDF")}
        </Button>
        {!archived && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button size="sm" className="rounded-l-none border-l border-primary-foreground/20 px-2" disabled={stage !== null || !supportedStatus} aria-label={t("resumeBuilder.exportOptions")}>
                <ChevronDown className="h-3.5 w-3.5" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onSelect={() => void exportFile("DOCX")}>{t("resumeBuilder.exportDocx")}</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>
      {!desktop && <p className="text-xs text-muted-foreground">{t("resumeVariants.exportDesktopOnly")}</p>}
      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
    </div>
  );
}
