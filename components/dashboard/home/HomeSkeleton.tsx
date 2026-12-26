import { LoadingRegion } from "@/components/dashboard/DashboardSkeletons";
import { Skeleton } from "@/components/ui/skeleton";

function PanelShape({ rows }: Readonly<{ rows: number }>) {
  return (
    <div className="rounded-xl border border-border bg-card">
      <div className="flex min-h-[52px] items-center border-b border-border px-5">
        <Skeleton className="h-5 w-32" />
      </div>
      <div className="divide-y divide-border">
        {Array.from({ length: rows }, (_, row) => (
          <div key={row} className="flex min-h-[60px] items-center gap-4 px-5">
            <Skeleton className="h-9 w-9 shrink-0 rounded-full" />
            <Skeleton className="h-4 w-full max-w-sm" />
          </div>
        ))}
      </div>
    </div>
  );
}

/** A personal Home while it loads: the next session, two lists and the side column. */
export function PersonalHomeSkeleton({
  withHeader = true,
}: Readonly<{ withHeader?: boolean }> = {}) {
  return (
    <LoadingRegion className="space-y-6">
      {withHeader && (
        <div>
          <Skeleton className="h-7 w-48" />
          <Skeleton className="mt-2 h-4 w-64" />
        </div>
      )}
      <Skeleton className="h-52 w-full rounded-xl lg:h-44" />
      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_300px]">
        <div className="min-w-0 space-y-6">
          <PanelShape rows={3} />
          <PanelShape rows={4} />
        </div>
        <div className="min-w-0 space-y-6">
          <PanelShape rows={4} />
          <PanelShape rows={1} />
        </div>
      </div>
    </LoadingRegion>
  );
}
