import Link from "next/link";
import { STAR_VALUES, type StarBreakdown } from "@/lib/reviews-display";
import { FOCUS_LIGHT, TEXT_LINK } from "@/components/explore/details/styles";
import { cn } from "@/utils/tailwind";

/** How many listed reviews hold each star rating, five to one. */
export function StarBreakdownBars({
  breakdown,
}: Readonly<{ breakdown: StarBreakdown }>) {
  const total = STAR_VALUES.reduce((sum, stars) => sum + breakdown[stars], 0);
  return (
    <div className="mb-5">
      <ul aria-label="Reviews by star rating" className="space-y-1.5">
        {STAR_VALUES.map((stars) => {
          const count = breakdown[stars];
          const width = total > 0 ? Math.round((count / total) * 100) : 0;
          return (
            <li
              key={stars}
              aria-label={`${stars} stars: ${count}`}
              className="flex items-center gap-2.5 text-[0.9375rem]"
            >
              <span className="w-14 shrink-0">{stars} star</span>
              <span className="h-2 flex-1 overflow-hidden rounded-full bg-zinc-800">
                <span
                  className="block h-full rounded-full bg-gradient-to-r from-zinc-500 to-white"
                  style={{ width: `${width}%` }}
                />
              </span>
              <span className="w-8 shrink-0 text-right tabular-nums">
                {count}
              </span>
            </li>
          );
        })}
      </ul>
      <p className="mt-2 text-sm text-zinc-400">
        Scores count paid sessions only.{" "}
        <Link
          href="/reviews-policy"
          className={cn(TEXT_LINK, FOCUS_LIGHT, "text-white")}
        >
          How reviews work
        </Link>
      </p>
    </div>
  );
}
