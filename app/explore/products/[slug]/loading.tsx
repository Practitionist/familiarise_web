import { PALETTES } from "@/components/marketing/palettes";
import { WRAP } from "@/components/marketing/Section";
import { LoadingShell } from "@/components/explore/details/LoadingShell";
import { cn } from "@/utils/tailwind";

const BAR = "rounded-xl bg-zinc-100 motion-safe:animate-pulse";

export default function Loading() {
  return (
    <LoadingShell palette={PALETTES.butter}>
      <div
        aria-hidden="true"
        className={cn(
          WRAP,
          "grid gap-x-12 gap-y-8 py-8 lg:grid-cols-[minmax(0,1fr)_25rem]",
        )}
      >
        <div className="grid content-start gap-8 xl:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)]">
          <div
            className={cn(
              BAR,
              "mx-auto aspect-[4/5] w-full max-w-sm xl:max-w-none",
            )}
          />
          <div className="space-y-4">
            <div className={cn(BAR, "h-24")} />
            <div className={cn(BAR, "h-6")} />
            <div className={cn(BAR, "h-6 w-2/3")} />
            <div className={cn(BAR, "h-40")} />
          </div>
        </div>
        <div className="h-80 rounded-[26px] bg-page-soft motion-safe:animate-pulse" />
      </div>
    </LoadingShell>
  );
}
