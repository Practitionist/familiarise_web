import { RULE } from "@/components/marketing/Reading";
import { PALETTES } from "@/components/marketing/palettes";
import { WRAP } from "@/components/marketing/Section";
import { Shell } from "@/components/marketing/Shell";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/utils/tailwind";

export default function SupportLoading() {
  return (
    <Shell palette={PALETTES.petrol}>
      <output aria-busy="true" className={cn(WRAP, "block py-10 md:py-16")}>
        <span className="sr-only">Loading</span>
        <Skeleton className="h-12 w-4/5 max-w-[34rem] md:h-16" />
        <Skeleton className="mt-7 h-14 w-full max-w-[44rem] rounded-2xl" />
        {Array.from({ length: 6 }, (_, i) => (
          <div key={i} className={cn(RULE, "mt-6 pt-5")}>
            <Skeleton className="h-6 w-2/3 max-w-[20rem]" />
            <Skeleton className="mt-3 h-5 w-full max-w-[36rem]" />
          </div>
        ))}
      </output>
    </Shell>
  );
}
