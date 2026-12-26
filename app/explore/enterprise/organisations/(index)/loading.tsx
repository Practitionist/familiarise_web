import { WRAP } from "@/components/marketing/Section";
import { cn } from "@/utils/tailwind";

export default function Loading() {
  return (
    <div
      className={cn(WRAP, "min-h-screen space-y-4 bg-white pb-10 pt-8")}
      aria-busy="true"
    >
      {["title", "first", "second", "third"].map((row) => (
        <div
          key={row}
          className="h-24 animate-pulse rounded-[20px] bg-zinc-100 motion-reduce:animate-none"
        />
      ))}
    </div>
  );
}
