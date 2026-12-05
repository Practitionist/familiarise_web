"use client";

import { useEffect, useState, type MouseEvent, type ReactNode } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";

import { LinkPendingLabel } from "@/components/ui/NavLink";
import type { LibraryTab } from "@/lib/dashboard/library-tabs";
import { cn } from "@/utils/tailwind";

import { LibraryPanelFallback } from "./LibraryPanelFallback";

const TAB_LABEL: Record<LibraryTab, string> = {
  purchases: "Purchases",
  recordings: "Session recordings",
  documents: "Session documents",
};

/** A click that opens the link in a new tab or window leaves this page as it is. */
const isPlainClick = (event: MouseEvent<HTMLAnchorElement>) =>
  event.button === 0 &&
  !event.defaultPrevented &&
  !(event.metaKey || event.ctrlKey || event.shiftKey || event.altKey);

/**
 * The Library's tab links and the panel under them. The org scope pick is
 * written with `replaceUrl`, so it is read from the live URL here, never from
 * the server's initial params. A click highlights its tab and swaps the panel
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
  const [pendingTab, setPendingTab] = useState<LibraryTab | null>(null);
  useEffect(() => {
    setPendingTab(null);
  }, [active]);
  useEffect(() => {
    const clear = () => setPendingTab(null);
    globalThis.addEventListener("popstate", clear);
    return () => globalThis.removeEventListener("popstate", clear);
  }, []);
  const shown = pendingTab ?? active;
  const searchParams = useSearchParams();
  const requested = searchParams?.get("scope");
  const scope =
    carryScope && (requested === "mine" || requested === "everyone")
      ? requested
      : null;
  const hrefFor = (tab: LibraryTab) => {
    const params = new URLSearchParams({ tab });
    if (scope) params.set("scope", scope);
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
                onClick={(event) => {
                  if (isPlainClick(event)) {
                    setPendingTab(tab === active ? null : tab);
                  }
                }}
                className={cn(
                  "-mb-px inline-flex items-center whitespace-nowrap border-b-2 px-0.5 py-3 text-sm font-medium transition-colors focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2",
                  tab === shown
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
      {pendingTab !== null && pendingTab !== active ? (
        <LibraryPanelFallback />
      ) : (
        children
      )}
    </>
  );
}
