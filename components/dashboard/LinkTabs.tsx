import Link from "next/link";

import { cn } from "@/utils/tailwind";

export interface LinkTab {
  label: string;
  href: string;
  /** How many wait behind the tab. */
  count?: number;
}

/**
 * Tabs that are pages of their own: each has an address, the current one is
 * marked, and a viewer with one page to open sees no bar.
 */
export function LinkTabs({
  tabs,
  current,
}: Readonly<{ tabs: LinkTab[]; current: string }>) {
  if (tabs.length < 2) return null;
  return (
    <nav aria-label="Sections" className="-mx-1 mb-6 overflow-x-auto px-1">
      <ul className="flex min-w-max gap-6 border-b border-border">
        {tabs.map((tab) => (
          <li key={tab.href}>
            <Link
              href={tab.href}
              aria-current={tab.href === current ? "page" : undefined}
              className={cn(
                "-mb-px flex min-h-11 items-center whitespace-nowrap border-b-2 px-0.5 text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                tab.href === current
                  ? "border-foreground text-foreground"
                  : "border-transparent text-muted-foreground hover:text-foreground",
              )}
            >
              {tab.label}
              {tab.count !== undefined && (
                <span className="ml-1.5 tabular-nums text-muted-foreground">
                  {tab.count}
                </span>
              )}
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}
