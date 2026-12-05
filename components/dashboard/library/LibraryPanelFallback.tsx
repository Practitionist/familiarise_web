import { Skeleton } from "@/components/ui/skeleton";

/** Same rows the list shows while its own request loads, so the swap is flat. */
export function LibraryPanelFallback() {
  return (
    <output aria-busy="true" className="block space-y-3">
      <span className="sr-only">Loading…</span>
      {[0, 1, 2].map((i) => (
        <Skeleton key={i} className="h-20 rounded-xl" />
      ))}
    </output>
  );
}
