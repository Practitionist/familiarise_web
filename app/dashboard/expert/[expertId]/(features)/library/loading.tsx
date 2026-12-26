import { PanelRowsSkeleton } from "@/components/dashboard/PanelRowsSkeleton";
import { Skeleton } from "@/components/ui/skeleton";

export default function Loading() {
  return (
    <div className="space-y-6">
      <div className="space-y-2">
        <Skeleton className="h-7 w-40" />
        <Skeleton className="h-4 w-96 max-w-full" />
      </div>
      <div className="space-y-4">
        <Skeleton className="h-10 w-full" />
        <PanelRowsSkeleton titled={false} />
      </div>
    </div>
  );
}
