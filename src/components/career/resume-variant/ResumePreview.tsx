"use client";
import "./ResumePreview.css";
import { parseResumeHeaderSnapshot } from "@/lib/career/resumeHeaderSnapshot";
import { parseResumeLayoutConfig, resumeLayoutTypography } from "@/lib/career/resumeLayoutConfig";
import { resolveResumeItemMeta } from "@/lib/career/resumeItemMeta";
import { useI18n } from "@/i18n";
import type { CSSProperties } from "react";

type Expression = {
  kind?: string;
  hiddenAt?: Date | string | null;
  id: string;
  content: string;
  sortOrder: number;
};

type Item = {
  hiddenAt?: Date | string | null;
  id: string;
  expressions: Expression[];
  materialTitleSnapshot?: string | null;
  itemMetaSnapshot?: string | null;
  careerMaterialItem?: { title: string | null } | null;
};

type Section = {
  hiddenAt?: Date | string | null;
  id: string;
  title: string;
  items: Item[];
};

type ResumePreviewProps = {
  headerSnapshot: string | null;
  sections: Section[];
  layoutConfig?: string | null;
  print?: boolean;
};

export function ResumePreview({ headerSnapshot, sections, layoutConfig = null, print = false }: ResumePreviewProps) {
  const { t } = useI18n();
  const header = parseResumeHeaderSnapshot(headerSnapshot);
  const layout = parseResumeLayoutConfig(layoutConfig);
  const typography = resumeLayoutTypography(layout);
  const compact = layout.template === "compact-cn";
  const contentWidthMm = 210 - layout.marginMm * 2;
  const contact = [
    header.email,
    header.phone,
    header.wechatId ? `${t("resumeVariants.fieldWechatId")}：${header.wechatId}` : null,
    header.currentCity,
    header.address,
    header.graduationCohort,
  ].filter(Boolean);
  const links = header.links.map((link) => link.url);
  const style = {
    "--resume-font-size": `${typography.fontSizePx}px`,
    "--resume-line-height": String(typography.lineHeight),
    "--resume-section-gap": `${typography.sectionGapPx}px`,
    "--resume-item-gap": `${typography.itemGapPx}px`,
    "--resume-expression-gap": layout.template === "standard" && layout.density === "normal" ? "4px" : "2px",
    width: print ? `${contentWidthMm}mm` : undefined,
  } as CSSProperties;

  return (
    <article
      className={`${print ? "resume-print bg-white text-black" : "rounded-lg border bg-background p-6 shadow-xs"} resume-document resume-template-${layout.template} resume-density-${layout.density}`}
      style={style}
      data-testid={print ? "resume-print-preview" : "resume-browser-preview"}
    >
      {!print && <p className="mb-4 text-xs text-muted-foreground">
        {t("resumeVariants.previewReadOnly")}
      </p>}
      <header className={compact ? "border-b-2 border-black pb-3 text-center" : "border-b pb-4"}>
        {(!print || header.fullName) && <h2 className={compact ? "text-xl font-bold tracking-wide" : "text-2xl font-semibold"}>{header.fullName || t("applicationProfile.emptyValue")}</h2>}
        {header.targetRole ? (
          <p className="mt-1 font-medium">{t("resumeVariants.targetRolePrefix")}：{header.targetRole}</p>
        ) : null}
        {header.headline ? (
          <p className="mt-1 text-muted-foreground">{header.headline}</p>
        ) : null}
        {contact.length > 0 ? (
          <p className="mt-2">{contact.join(" · ")}</p>
        ) : null}
        {links.length > 0 ? (
          <p className="mt-1 text-muted-foreground">{links.join(" · ")}</p>
        ) : null}
      </header>
      <div className={`resume-sections ${layout.template === "standard" && layout.density === "normal" ? "mt-6" : "mt-5"}`}>
        {sections.filter((section) => !section.hiddenAt).map((section) => (
          <section key={section.id} data-resume-block={section.id}>
            <h3 data-resume-block={`${section.id}-title`} className={`${compact ? "border-b border-black pb-1 font-bold tracking-widest" : "border-b pb-1 text-sm font-semibold uppercase tracking-wide"}`}>
              {section.title}
            </h3>
            <div className={`resume-items ${layout.template === "standard" && layout.density === "normal" ? "mt-3" : "mt-2"}`}>
              {section.items.filter((item) => !item.hiddenAt).map((item) => {
                const meta = resolveResumeItemMeta(item);
                const rightText = [meta.dateRangeText, meta.locationText].filter(Boolean).join(" · ");
                return (
                  <div key={item.id} data-resume-block={item.id} className="resume-print-item">
                    {meta.primaryTitle || meta.secondaryTitle ? (
                      compact ? (
                        <div className="flex items-baseline justify-between gap-3">
                          <p className="min-w-0 font-semibold">
                            {meta.primaryTitle}
                            {meta.secondaryTitle ? <span className="font-normal"> · {meta.secondaryTitle}</span> : null}
                          </p>
                          {rightText ? <p className="shrink-0 text-right">{rightText}</p> : null}
                        </div>
                      ) : (
                        <p className="font-medium">
                          {meta.primaryTitle}
                          {meta.secondaryTitle ? ` · ${meta.secondaryTitle}` : ""}
                          {rightText ? <span className="text-muted-foreground">{`（${rightText}）`}</span> : null}
                        </p>
                      )
                    ) : null}
                    {meta.summaryLine ? <p className="resume-summary mt-0.5 text-muted-foreground">{meta.summaryLine}</p> : null}
                    <ul className="resume-expressions mt-1 list-disc pl-5">
                      {item.expressions.filter((expression) => !expression.hiddenAt && (!print || expression.content.trim())).map((expression) => (
                        <li data-resume-block={expression.id} key={expression.id} className={`resume-expression whitespace-pre-wrap ${expression.kind === "BODY" ? "list-none -ml-5" : ""}`}>
                          {expression.content}
                        </li>
                      ))}
                    </ul>
                  </div>
                );
              })}
            </div>
          </section>
        ))}
      </div>
    </article>
  );
}
