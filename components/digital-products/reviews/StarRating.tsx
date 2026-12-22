import { Star } from "lucide-react";

import { NOT_ENOUGH_RATINGS } from "@/lib/reviews-display";
import { cn } from "@/utils/tailwind";

/** Five stars, filled to the nearest whole star, read out as "4.6 out of 5 stars". */
export function StarRating({
  value,
  className,
}: Readonly<{ value: number; className?: string }>) {
  const filled = Math.round(value);
  return (
    <span
      role="img"
      aria-label={`${value.toFixed(1)} out of 5 stars`}
      className={cn("inline-flex items-center gap-0.5", className)}
    >
      {[1, 2, 3, 4, 5].map((n) => (
        <Star
          key={n}
          aria-hidden
          className={cn(
            "h-3.5 w-3.5",
            n <= filled
              ? "fill-amber-400 text-amber-400"
              : "text-muted-foreground/40",
          )}
        />
      ))}
    </span>
  );
}

/** A card's compact rating: "★ 4.6 (12)", or that it has not published yet. */
export function RatingBadge({
  rating,
}: Readonly<{ rating: { average: number; count: number } | null }>) {
  if (!rating) {
    return (
      <span className="text-xs text-muted-foreground">
        {NOT_ENOUGH_RATINGS}
      </span>
    );
  }
  return (
    <span
      role="img"
      className="inline-flex items-center gap-0.5 text-xs text-muted-foreground"
      aria-label={`Rated ${rating.average.toFixed(1)} out of 5 from ${rating.count} ${rating.count === 1 ? "review" : "reviews"}`}
    >
      <Star aria-hidden className="h-3 w-3 fill-amber-400 text-amber-400" />
      <span aria-hidden>
        {rating.average.toFixed(1)} ({rating.count})
      </span>
    </span>
  );
}
