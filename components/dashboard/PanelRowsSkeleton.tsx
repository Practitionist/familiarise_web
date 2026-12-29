import { Skeleton } from "@/components/ui/skeleton";

/** A panel of ruled rows while it loads: a title bar, then `rows` two-line rows. */
export function PanelRowsSkeleton({
  rows = 3,
  titled = true,
}: Readonly<{ rows?: number; titled?: boolean }>) {
  return (
    <output
      aria-busy="true"
      className="block rounded-xl border border-border bg-card shadow-elevation-1"
    >
      <span className="sr-only">Loading…</span>
      {titled && (
        <div className="flex min-h-[52px] items-center border-b border-border px-4 sm:px-5">
          <Skeleton className="h-5 w-36" />
        </div>
      )}
      <div className="divide-y divide-border">
        {Array.from({ length: rows }, (_, i) => (
          <div
            key={i}
            className="flex min-h-[60px] items-center justify-between gap-4 px-4 py-2.5 sm:px-5"
          >
            <div className="min-w-0 space-y-2">
              <Skeleton className="h-4 w-44" />
              <Skeleton className="h-3 w-56 max-w-full" />
            </div>
            <Skeleton className="h-10 w-20 shrink-0" />
          </div>
        ))}
      </div>
    </output>
  );
}
