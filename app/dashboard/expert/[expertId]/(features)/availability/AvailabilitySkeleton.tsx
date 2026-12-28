import { Panel } from "@/components/dashboard/Panel";
import { Skeleton } from "@/components/ui/skeleton";

/** The type choice, the note and the seven day rows, in the page's own shape. */
export function AvailabilitySkeleton() {
  return (
    <output aria-busy="true" className="block">
      <span className="sr-only">Loading…</span>
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <Skeleton className="h-11 w-80 max-w-full" />
          <Skeleton className="h-10 w-40" />
        </div>
        <Skeleton className="h-4 w-72 max-w-full" />
        {/* The calendar starts open on wide screens. */}
        <Skeleton className="hidden h-[520px] w-full rounded-xl md:block" />
        <Panel>
          <div className="divide-y divide-border">
            {Array.from({ length: 7 }, (_, day) => (
              <div
                key={day}
                className="flex flex-wrap items-center gap-4 px-4 py-3 sm:px-5"
              >
                <Skeleton className="h-10 w-36" />
                <Skeleton className="h-10 w-full max-w-md" />
              </div>
            ))}
          </div>
        </Panel>
      </div>
    </output>
  );
}
