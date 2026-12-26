import { PanelRowsSkeleton } from "@/components/dashboard/PanelRowsSkeleton";
import { Skeleton } from "@/components/ui/skeleton";

export default function Loading() {
  return (
    <div className="space-y-6">
      <div className="space-y-2">
        <Skeleton className="h-7 w-24" />
        <Skeleton className="h-4 w-96 max-w-full" />
      </div>
      {[2, 3, 3, 2].map((rows, i) => (
        <PanelRowsSkeleton key={i} rows={rows} />
      ))}
    </div>
  );
}
