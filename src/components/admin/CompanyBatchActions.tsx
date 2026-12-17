"use client";

import { useState } from "react";
import { changeCompanies } from "@/actions/company.actions";
import { useI18n } from "@/i18n";
import { toastSuccess } from "@/lib/toast";
import type { Company } from "@/models/job.model";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "../ui/dialog";

export const countExperiences = (company: Company) =>
  (company._count?.careerInternshipDetails ?? 0) +
  (company._count?.careerEmploymentDetails ?? 0);

type Props = {
  selected: Company[];
  clear: () => void;
  reload: () => void;
};

export function CompanyBatchActions({ selected, clear, reload }: Props) {
  const { t } = useI18n();
  const [action, setAction] = useState<"rename" | "delete" | null>(null);
  const [names, setNames] = useState<Record<string, string>>({});
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const deleting = action === "delete";
  const links = selected.reduce((sum, company) => sum + countExperiences(company), 0);
  const changes = selected
    .map(({ id, label }) => ({ id, label, name: (names[id] ?? label).trim() }))
    .filter(({ name, label }) => name !== label);
  const close = () => {
    setAction(null);
    setError("");
    setNames({});
  };

  async function submit() {
    if (pending || !action) return;
    setPending(true);
    setError("");
    try {
      const result = await changeCompanies(deleting
        ? {
            action: "delete",
            rows: selected.map((company) => ({
              id: company.id,
              label: company.label,
              careerCount: countExperiences(company),
            })),
          }
        : { action: "rename", rows: changes });
      if (!result.success) {
        const name = selected.find((row) => row.id === result.failedId)?.label ?? "";
        setError(t(result.duplicate ? "companies.batchDuplicate" : "companies.batchBlocked", { name }));
        return;
      }
      toastSuccess(t("companies.batchDone", { count: deleting ? selected.length : changes.length }));
      close();
      clear();
      reload();
    } catch {
      setError(t("companies.batchError"));
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="mb-3 flex flex-wrap items-center gap-2 text-sm">
      <span>{t("companies.selected", { count: selected.length })}</span>
      <Button size="sm" variant="outline" onClick={() => setAction("rename")}>
        {t("companies.batchRename")}
      </Button>
      <Button size="sm" variant="destructive" onClick={() => setAction("delete")}>
        {t("companies.batchDelete")}
      </Button>
      <Button size="sm" variant="ghost" onClick={clear}>{t("companies.clear")}</Button>
      <Dialog open={action !== null} onOpenChange={(open) => { if (!open && !pending) close(); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {t(deleting ? "companies.batchDelete" : "companies.batchRename")}
            </DialogTitle>
            <DialogDescription>
              {deleting
                ? t("companies.confirmBatch", { count: selected.length, links })
                : t("companies.renameHint")}
            </DialogDescription>
          </DialogHeader>
          <div className="max-h-[45vh] space-y-3 overflow-y-auto p-1">
            {selected.map((company) => deleting ? (
              <p key={company.id} className="break-words text-sm">
                {company.label} · {t("companies.experiences")} {countExperiences(company)}
              </p>
            ) : (
              <label key={company.id} className="block break-words text-sm">
                {company.label}
                <Input
                  disabled={pending}
                  value={names[company.id] ?? company.label}
                  onChange={(event) => setNames({ ...names, [company.id]: event.target.value })}
                />
              </label>
            ))}
          </div>
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          <DialogFooter>
            <Button variant="outline" disabled={pending} onClick={close}>{t("common.cancel")}</Button>
            <Button
              variant={deleting ? "destructive" : "default"}
              disabled={pending || (!deleting && (!changes.length || changes.some((row) => !row.name)))}
              onClick={submit}
            >
              {deleting ? t(links ? "companies.unlinkDelete" : "common.delete") : t("common.save")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
