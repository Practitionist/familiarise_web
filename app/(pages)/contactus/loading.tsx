import { WRAP } from "@/components/marketing/Section";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/utils/tailwind";

export default function Loading() {
  return (
    <div className="min-h-screen w-full bg-white">
      <div
        className={cn(
          WRAP,
          "grid items-start gap-10 py-10 md:py-16 lg:grid-cols-2 lg:gap-[5vw] 2xl:grid-cols-[1.15fr_1fr]",
        )}
      >
        <div>
          <Skeleton className="h-24 w-full max-w-md" />
          <Skeleton className="mt-5 h-6 w-3/4" />
          <Skeleton className="mt-10 h-80 w-full" />
        </div>
        <Skeleton className="h-[44rem] w-full rounded-[28px]" />
      </div>
    </div>
  );
}
