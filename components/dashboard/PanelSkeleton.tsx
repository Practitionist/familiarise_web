import { Skeleton } from "@/components/ui/skeleton";

/**
 * The content-shaped loading panel under a nav: `list` matches the row lists
 * (Library, Sell, support cases), `form` the settings cards, so the swap is flat.
 */
export function PanelSkeleton({
  variant = "list",
}: Readonly<{ variant?: "list" | "form" }>) {
  return (
    <output aria-busy="true" className="block space-y-3">
      <span className="sr-only">Loading…</span>
      {variant === "form" ? (
        <div className="space-y-4 rounded-xl border border-border bg-card p-6">
          <Skeleton className="h-6 w-40" />
          {[0, 1, 2].map((i) => (
            <div key={i} className="space-y-1.5">
              <Skeleton className="h-4 w-32" />
              <Skeleton className="h-10 w-full" />
            </div>
          ))}
        </div>
      ) : (
        [0, 1, 2].map((i) => <Skeleton key={i} className="h-20 rounded-xl" />)
      )}
    </output>
  );
}
