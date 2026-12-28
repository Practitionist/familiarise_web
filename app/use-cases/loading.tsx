import { WRAP } from "@/components/marketing/Section";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/utils/tailwind";

/** The shape of a goal or business page's hero while it loads. */
export default function Loading() {
  return (
    <div className="min-h-screen w-full bg-white">
      <div className={cn(WRAP, "pb-10 pt-8 md:pt-12")}>
        <Skeleton className="h-[clamp(2.75rem,7.2vw,10rem)] w-full max-w-[60vw]" />
        <Skeleton className="mt-3 h-[clamp(2.75rem,7.2vw,10rem)] w-3/4 max-w-[50vw]" />
        <Skeleton className="mt-7 h-6 w-full max-w-xl" />
        <Skeleton className="mt-3 h-6 w-2/3 max-w-md" />
      </div>
      <Skeleton className="h-[60vh] w-full rounded-none" />
    </div>
  );
}
