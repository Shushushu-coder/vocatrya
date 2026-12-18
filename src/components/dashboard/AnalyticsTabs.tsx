import Link from "next/link";
import { getServerI18n } from "@/i18n/server";
import { cn } from "@/lib/utils";

const TABS = [
  { id: "overview", href: "/dashboard/analytics", labelKey: "calendar.tabOverview" },
  { id: "calendar", href: "/dashboard/analytics/calendar", labelKey: "calendar.tabCalendar" },
] as const;

// Sub-navigation of the analytics board (数据看板): statistics overview and
// the full calendar page.
export default async function AnalyticsTabs({
  active,
}: {
  active: (typeof TABS)[number]["id"];
}) {
  const { t } = await getServerI18n();
  return (
    <nav aria-label={t("nav.analytics")} className="flex gap-1 border-b">
      {TABS.map((tab) => (
        <Link
          key={tab.id}
          href={tab.href}
          aria-current={tab.id === active ? "page" : undefined}
          data-testid={`analytics-tab-${tab.id}`}
          className={cn(
            "-mb-px border-b-2 px-3 py-2 text-sm transition-colors",
            tab.id === active
              ? "border-primary font-medium text-foreground"
              : "border-transparent text-muted-foreground hover:text-foreground",
          )}
        >
          {t(tab.labelKey)}
        </Link>
      ))}
    </nav>
  );
}
