import { PALETTES } from "@/components/marketing/palettes";
import { WRAP } from "@/components/marketing/Section";
import { Shell } from "@/components/marketing/Shell";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/utils/tailwind";

/** The viewer's title row and preview frame; its pages never call notFound() or redirect(). */
export default function Loading() {
  return (
    <Shell palette={PALETTES.blush}>
      <output aria-busy="true" className={cn(WRAP, "block pb-4 pt-3")}>
        <span className="sr-only">Loading the file</span>
        <Skeleton className="mb-4 mt-12 h-10 w-72 max-w-full" />
        <Skeleton className="h-[75vh] w-full rounded-2xl" />
      </output>
    </Shell>
  );
}
