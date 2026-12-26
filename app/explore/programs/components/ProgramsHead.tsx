import type { ReactNode } from "react";

import { WRAP } from "@/components/marketing/Section";
import type { IPublicStat, ProgramStatKey } from "@/lib/data/public-stats";
import { cn } from "@/utils/tailwind";

const STAT_LABELS: Record<ProgramStatKey, string> = {
  classes: "classes",
  webinars: "webinars",
  learners: "learners enrolled",
};

/** The top of the directory: what it is, the figures worth saying, and the tabs. */
export function ProgramsHead({
  stats,
  children,
}: Readonly<{
  stats: IPublicStat<ProgramStatKey>[];
  children: ReactNode;
}>) {
  return (
    <header className={cn(WRAP, "pb-2 pt-8")}>
      <div className="grid items-end gap-x-14 gap-y-6 md:grid-cols-[minmax(0,1fr)_auto]">
        <div>
          <h1 className="text-balance font-headline text-[clamp(2.375rem,4.2vw,5.5rem)] font-extrabold leading-none tracking-[-0.045em]">
            Classes and webinars
          </h1>
          <p className="mt-2 max-w-[36em] text-fluid-lg">
            Live sessions with a teacher. Pick a date, or look through
            everything.
          </p>
        </div>
        {stats.length > 0 && (
          <ul className="flex flex-wrap gap-x-[clamp(1.5rem,4vw,6rem)] gap-y-3">
            {stats.map((stat) => (
              <li key={stat.key}>
                <span className="block font-headline text-[clamp(1.875rem,3.4vw,3.125rem)] font-extrabold leading-none tracking-[-0.04em]">
                  {stat.display}
                </span>
                <span className="text-sm text-zinc-600">
                  {STAT_LABELS[stat.key]}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
      <div className="mt-5">{children}</div>
    </header>
  );
}
