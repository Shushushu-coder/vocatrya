"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  Archive,
  ArchiveRestore,
  Clock3,
  Copy,
  FileText,
  FileUp,
  MoreHorizontal,
  Pencil,
  Plus,
  Star,
  Target,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { DeleteAlertDialog } from "@/components/DeleteAlertDialog";
import {
  archiveResumeVariant,
  clearDefaultResumeVariant,
  createResumeVariant,
  duplicateResumeVariant,
  listResumeVariants,
  renameResumeVariant,
  setDefaultResumeVariant,
  unarchiveResumeVariant,
} from "@/actions/resumeVariant.actions";
import { toastError, toastSuccess } from "@/lib/toast";
import { useI18n } from "@/i18n";
import { cn } from "@/lib/utils";
import { CanonicalResumeImport } from "./CanonicalResumeImport";

type VariantRow = {
  id: string;
  name: string;
  targetJobOpportunityId: string | null;
  targetJobTitle: string | null;
  archivedAt: string | Date | null;
  isDefault: boolean;
  updatedAt: string | Date;
  currentVersion: {
    id: string;
    versionNumber: number;
    status: string;
    frozenAt: string | Date | null;
  } | null;
};

function statusKey(status: string): string {
  if (status === "FROZEN") return "resumeVariants.statusFrozen";
  if (status === "SUBMITTED") return "resumeVariants.statusSubmitted";
  if (status === "ARCHIVED") return "resumeVariants.statusArchived";
  return "resumeVariants.statusDraft";
}

function statusBadgeClass(status: string): string {
  if (status === "FROZEN") return "border-primary/30 bg-primary/10 text-primary";
  if (status === "SUBMITTED") return "border-success/30 bg-success/10 text-success";
  if (status === "ARCHIVED") return "border-muted-foreground/30 bg-muted text-muted-foreground";
  return "border-warning/30 bg-warning/10 text-warning";
}

export function ResumeVariantList() {
  const { t, formatDateTime } = useI18n();
  const router = useRouter();
  const [rows, setRows] = useState<VariantRow[]>([]);
  const [name, setName] = useState("");
  const [creating, setCreating] = useState(false);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [archiveId, setArchiveId] = useState<string | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const nameInputRef = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => {
    const result = await listResumeVariants({ includeArchived: showArchived });
    if (!result.success) {
      toastError(result.message || t("resumeVariants.loadFailed"));
      return;
    }
    setRows((result.data as VariantRow[]) ?? []);
  }, [t, showArchived]);

  useEffect(() => {
    void load();
  }, [load]);

  const onCreate = async () => {
    const trimmed = name.trim();
    if (!trimmed) {
      toastError(t("resumeVariants.nameRequired"));
      return;
    }
    setCreating(true);
    const result = await createResumeVariant({ name: trimmed, seedDefaultSections: true });
    setCreating(false);
    if (!result.success) {
      toastError(result.message);
      return;
    }
    setName("");
    toastSuccess(t("resumeVariants.createSuccess"));
    const created = result.data as { id?: string } | undefined;
    if (created?.id) router.push(`/dashboard/profile/resumes/${created.id}`);
    else await load();
  };

  const onDuplicate = async (row: VariantRow) => {
    const result = await duplicateResumeVariant({
      sourceVariantId: row.id,
      name: `${row.name}${t("resumeVariants.copySuffix")}`,
    });
    if (!result.success) {
      toastError(result.message);
      return;
    }
    toastSuccess(t("resumeVariants.duplicateSuccess"));
    const duplicated = result.data as { id?: string } | undefined;
    if (duplicated?.id) router.push(`/dashboard/profile/resumes/${duplicated.id}`);
    else await load();
  };

  const onSetDefault = async (row: VariantRow) => {
    const result = row.isDefault ? await clearDefaultResumeVariant() : await setDefaultResumeVariant(row.id);
    if (!result.success) {
      toastError(result.message);
      return;
    }
    toastSuccess(t(row.isDefault ? "resumeVariants.defaultCleared" : "resumeVariants.defaultSet"));
    await load();
  };

  const onUnarchive = async (row: VariantRow) => {
    const result = await unarchiveResumeVariant(row.id);
    if (!result.success) {
      toastError(result.message);
      return;
    }
    toastSuccess(t("resumeVariants.unarchiveSuccess"));
    await load();
  };

  const onRename = async (variantId: string) => {
    const trimmed = renameValue.trim();
    if (!trimmed) {
      toastError(t("resumeVariants.nameRequired"));
      return;
    }
    const result = await renameResumeVariant({ variantId, name: trimmed });
    if (!result.success) {
      toastError(result.message);
      return;
    }
    toastSuccess(t("resumeVariants.renameSuccess"));
    setRenamingId(null);
    await load();
  };

  const onArchive = async () => {
    if (!archiveId) return;
    const result = await archiveResumeVariant(archiveId);
    if (!result.success) {
      toastError(result.message);
      return;
    }
    toastSuccess(t("resumeVariants.archiveSuccess"));
    setArchiveId(null);
    await load();
  };

  const emptySteps = [
    t("resumeVariants.emptyStep1"),
    t("resumeVariants.emptyStep2"),
    t("resumeVariants.emptyStep3"),
    t("resumeVariants.emptyStep4"),
  ];

  return (
    <div className="space-y-4">
      <div className="grid gap-3 lg:grid-cols-2">
        <Card>
          <CardHeader className="pb-3">
            <div className="flex items-start gap-3">
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-primary/10 text-primary">
                <Plus className="h-4 w-4" />
              </div>
              <div className="min-w-0">
                <CardTitle className="text-base">{t("resumeVariants.blankCreateTitle")}</CardTitle>
                <CardDescription>{t("resumeVariants.blankCreateDescription")}</CardDescription>
              </div>
            </div>
          </CardHeader>
          <CardContent>
            <div className="flex flex-col gap-2 sm:flex-row">
              <Input
                ref={nameInputRef}
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder={t("resumeVariants.name")}
                className="min-w-0 flex-1"
                data-testid="resume-variant-name-input"
              />
              <Button onClick={() => void onCreate()} disabled={creating}>
                {t("resumeVariants.create")}
              </Button>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-3">
            <div className="flex items-start gap-3">
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-primary/10 text-primary">
                <FileUp className="h-4 w-4" />
              </div>
              <div className="min-w-0">
                <CardTitle className="text-base">{t("resumeVariants.importCreateTitle")}</CardTitle>
                <CardDescription>{t("resumeVariants.importCreateDescription")}</CardDescription>
              </div>
            </div>
          </CardHeader>
          <CardContent>
            <CanonicalResumeImport />
          </CardContent>
        </Card>
      </div>

      <div className="space-y-3">
        <div className="flex items-center justify-between px-1">
          <h2 className="text-sm font-medium">{t("resumeVariants.listTitle")}</h2>
          <label className="flex items-center gap-2 text-xs text-muted-foreground">
            <input type="checkbox" checked={showArchived} onChange={(event) => setShowArchived(event.target.checked)} />
            {t("resumeVariants.showArchived")}
            <span>{t("resumeVariants.count", { count: rows.length })}</span>
          </label>
        </div>

        {rows.length === 0 ? (
          <Card data-testid="resume-variant-empty-state" className="border-dashed">
            <CardContent className="flex flex-col items-center px-6 py-10 text-center">
              <div className="flex h-12 w-12 items-center justify-center rounded-full bg-muted text-muted-foreground">
                <FileText className="h-6 w-6" />
              </div>
              <h2 className="mt-4 text-lg font-semibold">{t("resumeVariants.empty")}</h2>
              <p className="mt-2 max-w-2xl text-sm text-muted-foreground">
                {t("resumeVariants.emptyLead")}
              </p>
              <div className="mt-5 w-full max-w-md rounded-lg bg-muted/40 p-4 text-left">
                <p className="text-sm font-medium">{t("resumeVariants.emptyHowTo")}</p>
                <ol className="mt-3 space-y-2 text-sm text-muted-foreground">
                  {emptySteps.map((step, index) => (
                    <li key={step} className="flex items-center gap-2">
                      <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-background text-xs font-medium">
                        {index + 1}
                      </span>
                      <span>{step}</span>
                    </li>
                  ))}
                </ol>
              </div>
              <p className="mt-4 text-sm text-muted-foreground">
                {t("resumeVariants.emptyProfileHint")}
              </p>
              <div className="mt-5 flex flex-wrap justify-center gap-2">
                <Button
                  onClick={() => {
                    nameInputRef.current?.scrollIntoView({
                      block: "center",
                      behavior: "smooth",
                    });
                    nameInputRef.current?.focus();
                  }}
                >
                  {t("resumeVariants.create")}
                </Button>
                <Button variant="outline" asChild>
                  <Link href="/dashboard/profile/application">
                    {t("resumeVariants.completeApplicationProfile")}
                  </Link>
                </Button>
              </div>
            </CardContent>
          </Card>
        ) : (
          rows.map((row) => (
            <Card key={row.id} data-testid="resume-variant-row">
              <CardContent className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center">
                <div className="flex min-w-0 flex-1 items-start gap-3">
                  <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
                    <FileText className="h-5 w-5" />
                  </div>
                  <div className="min-w-0 flex-1">
                    {renamingId === row.id ? (
                      <div className="flex flex-wrap gap-2">
                        <Input
                          value={renameValue}
                          onChange={(event) => setRenameValue(event.target.value)}
                          className="max-w-sm"
                        />
                        <Button size="sm" onClick={() => void onRename(row.id)}>
                          {t("common.save")}
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => setRenamingId(null)}
                        >
                          {t("common.cancel")}
                        </Button>
                      </div>
                    ) : (
                      <div className="flex flex-wrap items-center gap-2">
                        <Link
                          href={`/dashboard/profile/resumes/${row.id}`}
                          className="min-w-0 truncate font-medium transition-colors hover:text-primary"
                        >
                          {row.name}
                        </Link>
                        {row.isDefault && (
                          <Badge variant="outline" className="border-primary/30 bg-primary/10 text-primary">
                            {t("resumeVariants.defaultBadge")}
                          </Badge>
                        )}
                        {row.archivedAt && (
                          <Badge variant="outline" className="border-muted-foreground/30 bg-muted text-muted-foreground">
                            {t("resumeVariants.archivedBadge")}
                          </Badge>
                        )}
                        {row.currentVersion && (
                          <>
                            <Badge variant="outline">
                              {t("resumeVariants.versionNumber", { number: row.currentVersion.versionNumber })}
                            </Badge>
                            <Badge variant="outline" className={cn(statusBadgeClass(row.currentVersion.status))}>
                              {t(statusKey(row.currentVersion.status))}
                            </Badge>
                          </>
                        )}
                      </div>
                    )}
                    <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-sm text-muted-foreground">
                      <span className="flex min-w-0 items-center gap-1.5">
                        <Target className="h-3.5 w-3.5 shrink-0" />
                        <span className="truncate">
                          {row.targetJobTitle ?? t("resumeVariants.noTargetJob")}
                        </span>
                      </span>
                      <span className="flex items-center gap-1.5 whitespace-nowrap">
                        <Clock3 className="h-3.5 w-3.5 shrink-0" />
                        {t("resumeVariants.updatedAt")} {formatDateTime(row.updatedAt)}
                      </span>
                    </div>
                  </div>
                </div>
                <div className="flex shrink-0 items-center justify-end gap-1">
                  <Button size="sm" asChild>
                    <Link href={`/dashboard/profile/resumes/${row.id}`}>
                      {t("resumeVariants.open")}
                    </Link>
                  </Button>
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button size="icon" variant="ghost" aria-label={t("common.actions")}>
                        <MoreHorizontal className="h-4 w-4" />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" className="w-44">
                      {row.archivedAt ? (
                        <DropdownMenuItem
                          className="cursor-pointer"
                          onClick={() => void onUnarchive(row)}
                        >
                          <ArchiveRestore className="mr-2 h-4 w-4" />
                          {t("resumeVariants.unarchive")}
                        </DropdownMenuItem>
                      ) : (
                        <>
                          <DropdownMenuItem
                            className="cursor-pointer"
                            onClick={() => {
                              setRenamingId(row.id);
                              setRenameValue(row.name);
                            }}
                          >
                            <Pencil className="mr-2 h-4 w-4" />
                            {t("resumeVariants.rename")}
                          </DropdownMenuItem>
                          <DropdownMenuItem
                            className="cursor-pointer"
                            onClick={() => void onDuplicate(row)}
                          >
                            <Copy className="mr-2 h-4 w-4" />
                            {t("resumeVariants.duplicate")}
                          </DropdownMenuItem>
                          <DropdownMenuItem
                            className="cursor-pointer"
                            onClick={() => void onSetDefault(row)}
                          >
                            <Star className="mr-2 h-4 w-4" />
                            {t(row.isDefault ? "resumeVariants.clearDefault" : "resumeVariants.setDefault")}
                          </DropdownMenuItem>
                          <DropdownMenuItem
                            className="cursor-pointer text-muted-foreground"
                            onClick={() => setArchiveId(row.id)}
                          >
                            <Archive className="mr-2 h-4 w-4" />
                            {t("resumeVariants.archive")}
                          </DropdownMenuItem>
                        </>
                      )}
                    </DropdownMenuContent>
                  </DropdownMenu>
                </div>
              </CardContent>
            </Card>
          ))
        )}
      </div>

      <DeleteAlertDialog
        pageTitle=""
        open={archiveId != null}
        onOpenChange={(open) => {
          if (!open) setArchiveId(null);
        }}
        onDelete={() => void onArchive()}
        alertTitle={t("resumeVariants.archiveConfirmTitle")}
        alertDescription={t("resumeVariants.archiveConfirmDescription")}
        actionLabel={t("resumeVariants.archive")}
      />
    </div>
  );
}
