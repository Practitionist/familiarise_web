"use client";

/**
 * Mine · Everyone · No time yet for the organisation's Appointments page.
 *
 * Server-driven tabs: each tab is a different server read, so switching
 * replaces the URL (`?tab=`) and lets the page re-render, rather than the
 * client-only UrlTabs. Tabs the viewer can't use are never offered; with only
 * "Mine" left, nothing renders.
 */

import { useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";

import { cn } from "@/utils/tailwind";

export type AppointmentTab = "mine" | "everyone" | "unscheduled";

const LABEL: Record<AppointmentTab, string> = {
  mine: "Mine",
  everyone: "Everyone",
  unscheduled: "No time yet",
};

export function AppointmentTabs({
  active,
  available,
}: Readonly<{ active: AppointmentTab; available: AppointmentTab[] }>) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  // #1527 QA wave 3 — the click shows at once; the server's `active` wins as
  // soon as the navigation lands (it no longer matches `from`).
  const [picked, setPicked] = useState<{
    tab: AppointmentTab;
    from: AppointmentTab;
  } | null>(null);
  const shown = picked?.from === active ? picked.tab : active;

  if (available.length < 2) return null;

  const select = (next: AppointmentTab) => {
    if (next === shown) return;
    setPicked({ tab: next, from: active });
    const params = new URLSearchParams(searchParams?.toString() ?? "");
    params.set("tab", next);
    params.delete("scope");
    // The tabs paginate independently.
    params.delete("page");
    router.replace(`${pathname}?${params.toString()}`, { scroll: false });
  };

  return (
    <div
      role="group"
      aria-label="Which appointments"
      aria-busy={shown !== active}
      className="-mx-1 mb-6 overflow-x-auto px-1"
    >
      <div className="flex min-w-max gap-6 border-b border-border">
        {available.map((tab) => (
          <button
            key={tab}
            type="button"
            aria-pressed={shown === tab}
            onClick={() => select(tab)}
            className={cn(
              "-mb-px min-h-11 whitespace-nowrap border-b-2 px-0.5 text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              shown === tab
                ? "border-foreground text-foreground"
                : "border-transparent text-muted-foreground hover:text-foreground",
            )}
          >
            {LABEL[tab]}
          </button>
        ))}
      </div>
    </div>
  );
}
