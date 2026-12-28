"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import type { ReactNode } from "react";

import { PendingSwap, usePendingNav } from "@/components/dashboard/PendingNav";
import { DashboardContent } from "@/components/dashboard/PageScaffold";
import { LinkPendingLabel } from "@/components/ui/NavLink";
import {
  sellPageHref,
  SellViewSchema,
  type SellPage,
  type SellTab,
} from "@/lib/dashboard/sell-pages";
import { cn } from "@/utils/tailwind";

import { OfferingListSkeleton } from "./OfferingListSkeleton";

/**
 * The Sell `?tab=` links and the panel under them. A click highlights its tab
 * and swaps the panel for a skeleton at once; the navigation and the server
 * render are unchanged, and the new `active` clears the pending tab.
 */
export function SellTabLinks({
  expertId,
  title,
  page,
  options,
  active,
  children,
}: Readonly<{
  expertId: string;
  title: string;
  page: SellPage;
  options: readonly { value: SellTab; label: string }[];
  active: SellTab;
  children: ReactNode;
}>) {
  const { shownKey, isPending, onNavClick } = usePendingNav(active);
  const view = SellViewSchema.parse(useSearchParams().get("view"));
  return (
    <>
      <nav
        aria-label={`${title} sections`}
        className="mb-6 inline-flex rounded-lg bg-muted p-1"
      >
        {options.map((tab) => (
          <Link
            key={tab.value}
            href={`${sellPageHref(expertId, page, tab.value)}${
              view === "grid" ? "&view=grid" : ""
            }`}
            aria-current={tab.value === active ? "page" : undefined}
            onClick={onNavClick(tab.value)}
            className={cn(
              "rounded-md px-3 py-1.5 text-sm font-medium transition-colors",
              tab.value === shownKey
                ? "bg-card text-foreground shadow-sm"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            <LinkPendingLabel>{tab.label}</LinkPendingLabel>
          </Link>
        ))}
      </nav>
      <DashboardContent>
        <PendingSwap
          isPending={isPending}
          fallback={<OfferingListSkeleton view={view} />}
        >
          {children}
        </PendingSwap>
      </DashboardContent>
    </>
  );
}
