import { WRAP } from "@/components/marketing/Section";
import { PALETTES } from "@/components/marketing/palettes";
import { LoadingShell } from "@/components/explore/details/LoadingShell";
import type { Palette } from "@/components/marketing/types";
import { cn } from "@/utils/tailwind";

const BLOCK = "animate-pulse rounded-[14px] motion-reduce:animate-none";

/**
 * A plan page's loading shape: the opening, then the content beside the panel.
 * With a palette the opening is that page's dark ground.
 */
export function PlanDetailSkeleton({
  palette,
}: Readonly<{ palette?: Palette }>) {
  const bar = cn(BLOCK, palette ? "bg-white/15" : "bg-white");
  return (
    <LoadingShell palette={palette ?? PALETTES.wine}>
      <div aria-busy="true" aria-label="Loading">
        <div className={cn(palette ? "bg-page-deep" : "bg-page-soft")}>
          <div className={cn(WRAP, "space-y-4 pb-12 pt-6")}>
            <div className={cn(bar, "h-4 w-56")} />
            <div className={cn(bar, "mt-12 h-16 w-full max-w-3xl md:h-24")} />
            <div className={cn(bar, "h-5 w-full max-w-md")} />
          </div>
        </div>
        <div
          className={cn(
            WRAP,
            "flex flex-col gap-8 py-8 lg:grid lg:grid-cols-[minmax(0,1fr)_25rem] lg:py-10",
          )}
        >
          <div className={cn(BLOCK, "h-72 bg-page-soft lg:order-2")} />
          <div className="space-y-6">
            <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
              {[1, 2, 3, 4].map((i) => (
                <div key={i} className={cn(BLOCK, "h-16 bg-zinc-100")} />
              ))}
            </div>
            <div className={cn(BLOCK, "h-10 w-64 bg-zinc-100")} />
            <div className={cn(BLOCK, "h-48 bg-zinc-100")} />
          </div>
        </div>
      </div>
    </LoadingShell>
  );
}
