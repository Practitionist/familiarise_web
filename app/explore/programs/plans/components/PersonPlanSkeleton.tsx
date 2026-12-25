import { LoadingShell } from "@/components/explore/details/LoadingShell";
import { PALETTES } from "@/components/marketing/palettes";
import { WRAP } from "@/components/marketing/Section";
import { cn } from "@/utils/tailwind";

/** The shape of a call or mentorship page while its plan loads. */
export function PersonPlanSkeleton({
  palette,
}: Readonly<{ palette: "cobalt" | "wine" }>) {
  const bar = "rounded-xl bg-page-soft motion-safe:animate-pulse";
  return (
    <LoadingShell palette={PALETTES[palette]}>
      <div aria-hidden="true" className={cn(WRAP, "space-y-5 py-6")}>
        <div className={cn(bar, "h-6 w-48")} />
        <div className="grid gap-x-14 gap-y-6 lg:grid-cols-[minmax(0,1fr)_23.75rem] lg:items-end">
          <div className="space-y-4">
            <div className={cn(bar, "h-24 max-w-3xl")} />
            <div className={cn(bar, "h-8 max-w-xl")} />
          </div>
          <div className={cn(bar, "h-56 rounded-[26px]")} />
        </div>
        <div className={cn(bar, "h-24")} />
        <div className="h-80 rounded-[30px] bg-black" />
      </div>
    </LoadingShell>
  );
}
