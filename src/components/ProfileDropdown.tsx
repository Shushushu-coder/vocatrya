"use client";

import { useEffect, useState } from "react";
import { PowerIcon } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuItem,
} from "./ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";
import UserAvatar from "./UserAvatar";
import { cn } from "@/lib/utils";
import { useI18n } from "@/i18n";

interface ProfileDropdownProps {
  user: any;
  expanded: boolean;
  signOutAction: () => void;
}

export function ProfileDropdown({
  user,
  expanded,
  signOutAction,
}: ProfileDropdownProps) {
  const { t } = useI18n();
  const label = user?.email ?? t("nav.userMenu");

  const account = user?.email?.split("@")[0] || label;

  // Radix emits a useId-derived id on the trigger that can drift between the
  // SSR pass and hydration when a lazy module suspends mid-render
  // (radix-ui/primitives#3700). Render a static button until mounted — the
  // server HTML and the first client render are then byte-identical.
  const [mounted, setMounted] = useState(false);
  useEffect(() => {
    setMounted(true);
  }, []);

  const triggerContent = (
    <>
      <span className="flex h-full w-14 shrink-0 items-center justify-center">
        <UserAvatar user={user} />
      </span>
      <span
        className={cn(
          "min-w-0 truncate pr-3 text-sm transition-opacity duration-200",
          expanded ? "opacity-100 delay-100" : "opacity-0"
        )}
      >
        {account}
      </span>
    </>
  );

  return (
    <>
      {mounted ? (
      <DropdownMenu>
        <Tooltip>
          <TooltipTrigger asChild>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                aria-label={t("nav.userMenu")}
                className="navlink h-10 w-full text-muted-foreground hover:text-foreground"
              >
                {triggerContent}
              </button>
            </DropdownMenuTrigger>
          </TooltipTrigger>
          <TooltipContent side="right" className="max-w-xs break-all">{label}</TooltipContent>
        </Tooltip>
        <DropdownMenuContent side="right" align="end">
          <DropdownMenuLabel className="max-w-xs break-all">{label}</DropdownMenuLabel>
          <DropdownMenuSeparator />
          <DropdownMenuItem asChild className="cursor-pointer">
            <form action={signOutAction}>
              <button type="submit" className="flex w-full items-center">
                <PowerIcon className="w-5 mr-2" />
                <div className="hidden md:block">{t("nav.logout")}</div>
              </button>
            </form>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      ) : (
        <button
          type="button"
          aria-label={t("nav.userMenu")}
          className="navlink h-10 w-full text-muted-foreground hover:text-foreground"
        >
          {triggerContent}
        </button>
      )}
    </>
  );
}
