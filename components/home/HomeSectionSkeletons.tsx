import { WRAP } from "@/components/marketing/Section";
import { cn } from "@/utils/tailwind";

function Cards({
  className,
  card,
}: Readonly<{ className: string; card: string }>) {
  return (
    <div aria-hidden="true" className={cn(WRAP, "overflow-hidden", className)}>
      <div
        className={cn(
          "mb-10 h-20 w-72 rounded-xl motion-safe:animate-pulse",
          card,
        )}
      />
      <div className="flex gap-5">
        {[1, 2, 3, 4, 5].map((n) => (
          <div
            key={n}
            className={cn(
              "h-[360px] w-[272px] flex-none rounded-[22px] motion-safe:animate-pulse",
              card,
            )}
          />
        ))}
      </div>
    </div>
  );
}

export function FeaturedExpertsSkeleton() {
  return <Cards className="pt-[clamp(4.5rem,8vw,9rem)]" card="bg-white/5" />;
}

export function TestimonialsSkeleton() {
  return <Cards className="bg-black py-20" card="bg-white/5" />;
}

export function UpcomingSkeleton() {
  return <Cards className="py-20" card="bg-zinc-100" />;
}
