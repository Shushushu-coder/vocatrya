"use client";

import Link from "next/link";
import { PanelLeft } from "lucide-react";

import { Button } from "./ui/button";
import { VocatryaMark } from "@/components/brand/VocatryaMark";
import {
  Sheet,
  SheetClose,
  SheetContent,
  SheetTitle,
  SheetTrigger,
} from "@/components/ui/sheet";
import { SIDEBAR_LINKS } from "@/lib/constants";
import { AgentChatTrigger } from "./AgentChatTrigger";
import { TodayPlanEntry } from "./todayPlan/TodayPlanEntry";
import { VersionUpdateEntry } from "./desktop/VersionUpdateEntry";
import { useI18n } from "@/i18n";
import { useCareerSurfaces } from "@/context/CareerSurfacesContext";
import { isFreshFullHiddenNavRoute } from "@/lib/career/freshSurfacePolicy";
import { cn } from "@/lib/utils";
import { PatrolCountBadge, usePatrolUnreadCount } from "./patrol/PatrolNavBadge";

export function getSidebarNavLabel(
  route: string,
  fallbackLabel: string,
  t: (key: string) => string,
): string {
  if (route === "/dashboard") return t("nav.dashboard");
  if (route.startsWith("/dashboard/analytics")) return t("nav.analytics");
  if (route.startsWith("/dashboard/myjobs")) return t("nav.jobs");
  if (route.startsWith("/dashboard/patrol")) return t("nav.patrol");
  if (route.startsWith("/dashboard/automations")) return t("nav.automations");
  if (route.startsWith("/dashboard/tasks")) return t("nav.tasks");
  if (route.startsWith("/dashboard/questions")) return t("nav.questions");
  if (route.startsWith("/dashboard/interview")) return t("nav.interview");
  if (route.startsWith("/dashboard/extensions")) return t("nav.extensions");
  // Resume variants owns its top-level nav entry; check before the parent
  // /dashboard/profile prefix so it never falls through to nav.profile.
  if (route.startsWith("/dashboard/profile/resumes"))
    return t("resumeVariants.title");
  if (route.startsWith("/dashboard/profile")) return t("nav.profile");
  if (route.startsWith("/dashboard/admin")) return t("nav.library");
  if (route.startsWith("/dashboard/developer")) return t("nav.developer");
  return fallbackLabel;
}

function Header() {
  const { t } = useI18n();
  const { freshNativeFull, resumeV1Enabled } = useCareerSurfaces();
  const patrolUnreadCount = usePatrolUnreadCount();

  return (
    <header className="sticky top-0 z-30 flex h-14 items-center gap-3 border-b bg-background px-4 sm:static sm:h-auto sm:border-0 sm:bg-transparent sm:px-6">
      <Sheet>
        <SheetTrigger asChild>
          <Button size="icon" variant="outline" className="sm:hidden">
            <PanelLeft className="h-5 w-5" />
            <span className="sr-only">{t("nav.toggleMenu")}</span>
          </Button>
        </SheetTrigger>
        <SheetContent side="left" className="sm:max-w-xs">
          <SheetTitle className="sr-only">{t("nav.toggleMenu")}</SheetTitle>
          <nav className="grid gap-6 text-lg font-medium">
            <SheetClose asChild>
              <Link
                href="/dashboard"
                className="flex h-10 w-10 shrink-0 items-center justify-center gap-2 rounded-full bg-primary text-lg font-semibold text-primary-foreground md:text-base"
              >
                <VocatryaMark size={20} />
                <span className="sr-only">{t("common.appTitle")}</span>
              </Link>
            </SheetClose>
            {SIDEBAR_LINKS.map((item) => {
              if (item.devOnly && process.env.NODE_ENV !== "development") {
                return null;
              }
              if (freshNativeFull && isFreshFullHiddenNavRoute(item.route)) {
                return null;
              }
              if (item.requiresResumeV1 && !resumeV1Enabled) {
                return null;
              }
              const label = getSidebarNavLabel(item.route, item.label, t);
              return (
                <SheetClose asChild key={item.label}>
                  <Link
                    href={item.route}
                    className={cn(
                      "flex items-center gap-4 px-2.5 text-muted-foreground hover:text-foreground",
                      item.desktopHidden && "desktop-hidden",
                    )}
                  >
                    <item.icon className="h-5 w-5" />
                    <span className="min-w-0 flex-1 truncate">{label}</span>
                    {item.route === "/dashboard/patrol" ? <PatrolCountBadge count={patrolUnreadCount} /> : null}
                  </Link>
                </SheetClose>
              );
            })}
          </nav>
        </SheetContent>
      </Sheet>
      {/* The desktop titlebar owns the global actions in the Electron shell
          (TitleBarActions portals them into the window chrome); this in-header
          copy is the web-build fallback, hidden via the data-desktop CSS gate
          so the desktop never shows a second action row. */}
      <div className="header-global-actions flex flex-1 items-center gap-2">
        <div className="relative ml-auto flex items-center gap-2">
          <VersionUpdateEntry webOnly />
          <TodayPlanEntry variant="outline" />
          <AgentChatTrigger />
        </div>
      </div>
    </header>
  );
}

export default Header;
