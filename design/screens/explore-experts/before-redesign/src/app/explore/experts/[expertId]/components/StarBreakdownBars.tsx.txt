import Link from "next/link";
import { STAR_VALUES, type StarBreakdown } from "@/lib/reviews-display";

/** How many listed reviews hold each star rating, five to one. */
export function StarBreakdownBars({
  breakdown,
}: Readonly<{ breakdown: StarBreakdown }>) {
  const total = STAR_VALUES.reduce((sum, stars) => sum + breakdown[stars], 0);
  return (
    <div className="mb-6 max-w-sm space-y-1">
      <ul aria-label="Reviews by star rating" className="space-y-1">
        {STAR_VALUES.map((stars) => {
          const count = breakdown[stars];
          const width = total > 0 ? Math.round((count / total) * 100) : 0;
          return (
            <li
              key={stars}
              aria-label={`${stars} stars: ${count}`}
              className="flex items-center gap-2 text-xs text-muted-foreground"
            >
              <span className="w-10 shrink-0">{stars} star</span>
              <span className="h-2 flex-1 overflow-hidden rounded-full bg-muted">
                <span
                  className="block h-full rounded-full bg-amber-400"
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
      <p className="text-xs text-muted-foreground">
        Scores count paid sessions only.{" "}
        <Link href="/reviews-policy" className="underline underline-offset-2">
          How reviews work
        </Link>
      </p>
    </div>
  );
}
