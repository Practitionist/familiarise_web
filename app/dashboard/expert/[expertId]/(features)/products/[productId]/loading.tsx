import { PanelRowsSkeleton } from "@/components/dashboard/PanelRowsSkeleton";
import { Skeleton } from "@/components/ui/skeleton";

export default function Loading() {
  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-5 sm:flex-row">
        <Skeleton className="aspect-[4/5] w-32 shrink-0 sm:w-44" />
        <div className="min-w-0 flex-1 space-y-3">
          <Skeleton className="h-6 w-32" />
          <Skeleton className="h-7 w-72 max-w-full" />
          <Skeleton className="h-8 w-24" />
          <Skeleton className="h-10 w-64 max-w-full" />
        </div>
      </div>
      <Skeleton className="h-24 w-full rounded-xl" />
      <PanelRowsSkeleton rows={3} />
      <PanelRowsSkeleton rows={2} />
    </div>
  );
}
