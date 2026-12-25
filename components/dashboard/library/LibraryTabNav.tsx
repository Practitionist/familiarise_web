"use client";

import type { ReactNode } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";

import { PanelSkeleton } from "@/components/dashboard/PanelSkeleton";
import { PendingSwap, usePendingNav } from "@/components/dashboard/PendingNav";
import { LinkPendingLabel } from "@/components/ui/NavLink";
import type { LibraryTab } from "@/lib/dashboard/library-tabs";
import { LIBRARY_ORGANISE, LIBRARY_SORTS } from "@/lib/library/library-query";
import { cn } from "@/utils/tailwind";

const TAB_LABEL: Record<LibraryTab, string> = {
  purchases: "Purchases",
  recordings: "Session recordings",
  documents: "Session documents",
};

/**
 * The Library's tab links and the panel under them. The org scope pick, sort
 * and organise are written with `replaceUrl`, so they are read from the live
 * URL here, never from the server's initial params. A click highlights its tab and swaps the panel
 * for the loading skeleton at once; the `?tab=` navigation and the server
 * render are unchanged, and the new `active` clears the pending tab.
 */
export function LibraryTabNav({
  title,
  basePath,
  tabs,
  active,
  carryScope,
  children,
}: Readonly<{
  title: string;
  basePath: string;
  tabs: readonly LibraryTab[];
  active: LibraryTab;
  /** The org Library keeps its Mine · Everyone pick across tabs. */
  carryScope: boolean;
  /** The server-rendered panel; shown unless a click on another tab is pending. */
  children?: ReactNode;
}>) {
  const { shownKey, isPending, onNavClick } = usePendingNav(active);
  const searchParams = useSearchParams();
  const requested = searchParams?.get("scope");
  const scope =
    carryScope && (requested === "mine" || requested === "everyone")
      ? requested
      : null;
  const hrefFor = (tab: LibraryTab) => {
    const params = new URLSearchParams({ tab });
    if (scope) params.set("scope", scope);
    // The two session lists share these settings; Purchases does not.
    if (tab !== "purchases") {
      const sort = LIBRARY_SORTS.find((s) => s === searchParams?.get("sort"));
      const organise = LIBRARY_ORGANISE.find(
        (o) => o === searchParams?.get("organise"),
      );
      if (sort) params.set("sort", sort);
      if (organise) params.set("organise", organise);
    }
    return `${basePath}?${params.toString()}`;
  };
  return (
    <>
      <nav
        aria-label={`${title} sections`}
        className="-mx-1 overflow-x-auto px-1"
      >
        <ul className="flex min-w-max items-center gap-6 border-b border-border">
          {tabs.map((tab) => (
            <li key={tab} className="shrink-0">
              <Link
                href={hrefFor(tab)}
                aria-current={tab === active ? "page" : undefined}
                onClick={onNavClick(tab)}
                className={cn(
                  "-mb-px inline-flex items-center whitespace-nowrap border-b-2 px-0.5 py-3 text-sm font-medium transition-colors focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2",
                  tab === shownKey
                    ? "border-foreground text-foreground"
                    : "border-transparent text-muted-foreground hover:border-muted-foreground/50 hover:text-foreground",
                )}
              >
                <LinkPendingLabel>{TAB_LABEL[tab]}</LinkPendingLabel>
              </Link>
            </li>
          ))}
        </ul>
      </nav>
      <PendingSwap isPending={isPending} fallback={<PanelSkeleton />}>
        {children}
      </PendingSwap>
    </>
  );
}
