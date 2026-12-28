import type { ReactNode } from "react";

import { WRAP } from "@/components/marketing/Section";
import type { ExpertStatKey, IPublicStat } from "@/lib/data/public-stats";
import { cn } from "@/utils/tailwind";

/** The top of the directory: what it is, the figures worth saying, and search. */
export function ExpertsHead({
  stats,
  children,
}: Readonly<{
  stats: IPublicStat<ExpertStatKey>[];
  children?: ReactNode;
}>) {
  return (
    <header className={cn(WRAP, "pb-7 pt-8")}>
      <div className="grid items-end gap-6 lg:grid-cols-[minmax(0,1fr)_auto] lg:gap-14">
        <div>
          <h1 className="text-balance font-headline text-[clamp(2.375rem,4.2vw,5.5rem)] font-extrabold leading-none tracking-[-0.045em]">
            Find your person
          </h1>
          <p className="mt-2 max-w-[36em] text-fluid-lg">
            Read what they say, then see what an hour costs.
          </p>
        </div>
        {stats.length > 0 && (
          <dl className="flex flex-wrap gap-x-6 gap-y-3 lg:gap-x-[clamp(2rem,4vw,6rem)]">
            {stats.map((stat) => (
              <div key={stat.key} className="flex flex-col-reverse">
                <dt className="text-sm lowercase text-zinc-600">
                  {stat.label}
                </dt>
                <dd className="font-headline text-[clamp(1.875rem,3.4vw,3.125rem)] font-extrabold leading-none tracking-[-0.04em]">
                  {stat.display}
                </dd>
              </div>
            ))}
          </dl>
        )}
      </div>
      {children && <div className="mt-5">{children}</div>}
    </header>
  );
}
