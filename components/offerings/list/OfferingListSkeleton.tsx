import { PanelRowsSkeleton } from "@/components/dashboard/PanelRowsSkeleton";
import { Skeleton } from "@/components/ui/skeleton";
import type { SellView } from "@/lib/dashboard/sell-pages";

/** A Sell tab's offerings while they load, in the shape of the chosen view. */
export function OfferingListSkeleton({
  view = "list",
}: Readonly<{ view?: SellView }>) {
  if (view === "list") return <PanelRowsSkeleton titled={false} rows={4} />;
  return (
    <output
      aria-busy="true"
      className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3"
    >
      <span className="sr-only">Loading…</span>
      {[0, 1, 2].map((i) => (
        <Skeleton key={i} className="h-52 rounded-xl" />
      ))}
    </output>
  );
}
