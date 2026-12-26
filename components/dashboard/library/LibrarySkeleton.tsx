import { Skeleton } from "@/components/ui/skeleton";

/** The list while it loads: the filter rows, then booking panels with their rows. */
export function LibrarySkeleton({
  toolbar = true,
}: Readonly<{ toolbar?: boolean }>) {
  return (
    <output aria-busy="true" className="block space-y-4">
      <span className="sr-only">Loading…</span>
      {toolbar && (
        <>
          <div className="flex justify-between gap-3">
            <Skeleton className="h-9 w-72 max-w-full rounded-full" />
            <Skeleton className="hidden h-10 w-56 sm:block" />
          </div>
          <Skeleton className="h-9 w-full max-w-sm" />
        </>
      )}
      {[0, 1].map((panel) => (
        <div key={panel} className="rounded-xl border border-border bg-card">
          <div className="space-y-2 px-5 py-3.5">
            <Skeleton className="h-5 w-56 max-w-full" />
            <Skeleton className="h-4 w-40" />
          </div>
          {[0, 1].map((row) => (
            <div
              key={row}
              className="flex items-center justify-between gap-4 border-t border-border px-5 py-2.5"
            >
              <Skeleton className="h-4 w-48 max-w-[60%]" />
              <Skeleton className="h-10 w-20" />
            </div>
          ))}
        </div>
      ))}
    </output>
  );
}
