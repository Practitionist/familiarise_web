import { Skeleton } from "@/components/ui/skeleton";

import { OfferingListSkeleton } from "./OfferingListSkeleton";

/** A Sell route while it loads: the header, the tabs and the list. */
export function SellPageLoading() {
  return (
    <div className="space-y-6">
      <div className="space-y-2">
        <Skeleton className="h-7 w-48" />
        <Skeleton className="h-4 w-64 max-w-full" />
      </div>
      <Skeleton className="h-10 w-56 rounded-lg" />
      <OfferingListSkeleton />
    </div>
  );
}
