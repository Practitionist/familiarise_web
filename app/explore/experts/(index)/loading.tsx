import { WRAP } from "@/components/marketing/Section";
import { cn } from "@/utils/tailwind";

export default function Loading() {
  return (
    <main className="w-full bg-white" aria-busy="true">
      <div
        className={cn(
          WRAP,
          "animate-pulse pb-7 pt-8 motion-reduce:animate-none",
        )}
      >
        <div className="h-14 w-4/5 max-w-[30rem] rounded-xl bg-zinc-100" />
        <div className="mt-3 h-6 w-3/4 max-w-[26rem] rounded-lg bg-zinc-100" />
        <div className="mt-5 h-[3.75rem] rounded-xl bg-zinc-100" />
        <div className="mt-10 space-y-4">
          {Array.from({ length: 4 }, (_, i) => (
            <div key={i} className="h-44 rounded-[20px] bg-zinc-100" />
          ))}
        </div>
      </div>
    </main>
  );
}
