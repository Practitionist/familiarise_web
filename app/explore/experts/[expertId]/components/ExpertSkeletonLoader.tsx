import React from "react";

import { LoadingShell } from "@/components/explore/details/LoadingShell";
import { PALETTES } from "@/components/marketing/palettes";
import { WRAP } from "@/components/marketing/Section";
import { cn } from "@/utils/tailwind";

const Block = ({ className }: Readonly<{ className: string }>) => (
  <div
    className={cn(
      "animate-pulse rounded-2xl bg-zinc-100 motion-reduce:animate-none",
      className,
    )}
  />
);

/** The profile's shape while it loads: the opening, the content and the panel. */
export const ExpertSkeletonLoader: React.FC = () => (
  <LoadingShell palette={PALETTES.wine}>
    <div className={cn(WRAP, "pb-14 pt-3")} aria-busy="true">
      <span className="sr-only">Loading the profile</span>
      <Block className="h-11 w-36" />
      <div className="grid gap-x-12 gap-y-5 pt-6 md:grid-cols-3">
        <Block className="h-[330px] md:h-[clamp(360px,36vw,820px)]" />
        <div className="space-y-4 md:col-span-2">
          <Block className="h-20 w-3/4" />
          <Block className="h-7 w-1/2" />
          <Block className="h-32 w-full max-w-xl" />
        </div>
      </div>
      <div className="mt-10 grid gap-10 lg:grid-cols-[minmax(0,1fr)_25rem]">
        <div className="space-y-4">
          <Block className="h-10 w-40" />
          <Block className="h-48 w-full" />
          <Block className="h-48 w-full" />
        </div>
        <Block className="h-[32rem] rounded-[26px] bg-page-soft" />
      </div>
    </div>
  </LoadingShell>
);
