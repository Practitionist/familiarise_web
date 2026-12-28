import { WRAP } from "@/components/marketing/Section";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/utils/tailwind";

/** The programs page while it loads: light heading, tabs, then dated rows. */
export function ProgramsExploreSkeleton() {
  return (
    <main className="w-full bg-white">
      <div className={cn(WRAP, "space-y-4 pt-8")}>
        <Skeleton className="h-12 w-full max-w-xl" />
        <Skeleton className="h-5 w-full max-w-lg" />
        <div className="flex flex-wrap gap-2">
          {[1, 2, 3].map((i) => (
            <Skeleton key={i} className="h-12 w-28 rounded-full" />
          ))}
        </div>
      </div>
      <div className={cn(WRAP, "space-y-4 py-10")}>
        <Skeleton className="h-10 w-52" />
        {[1, 2, 3, 4].map((i) => (
          <Skeleton key={i} className="h-24 w-full rounded-xl" />
        ))}
      </div>
    </main>
  );
}
