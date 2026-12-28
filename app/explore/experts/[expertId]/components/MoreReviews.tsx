"use client";

import { Loader2 } from "lucide-react";

import { useMorePages } from "@/hooks/use-more-pages";
import {
  publicReviewsPageResponseSchema,
  publicReviewsPageUrl,
  type PublicReviewCard,
  type PublicReviewsSource,
} from "@/schemas/public-reviews";
import Review from "./Review";
import { BUTTON, FOCUS_LIGHT } from "@/components/explore/details/styles";
import { cn } from "@/utils/tailwind";

/** "Show more reviews" under the first page: each press appends the next page. */
export function MoreReviews({
  source,
  firstIds,
  firstCursor,
  actionsFor,
}: Readonly<{
  source: PublicReviewsSource;
  /** The first page's ids; a page that repeats one drops it. */
  firstIds: string[];
  firstCursor: string;
  actionsFor: (reviewId: string) => React.ReactNode;
}>) {
  const { more, cursor, busy, failed, load } = useMorePages<PublicReviewCard>(
    firstIds,
    firstCursor,
    async (from) => {
      const res = await fetch(publicReviewsPageUrl(source, from));
      const parsed = res.ok
        ? publicReviewsPageResponseSchema.safeParse(await res.json())
        : null;
      if (!parsed?.success) return null;
      return { items: parsed.data.data, nextCursor: parsed.data.nextCursor };
    },
  );

  return (
    <>
      {more.map((review) => (
        <Review key={review.id} {...review} actions={actionsFor(review.id)} />
      ))}
      {failed && (
        <p className="col-span-full text-sm text-zinc-300">
          Couldn&apos;t load more reviews. Please try again.
        </p>
      )}
      {cursor && (
        <div className="col-span-full">
          <button
            type="button"
            disabled={busy}
            onClick={() => void load(cursor)}
            className={cn(
              BUTTON,
              FOCUS_LIGHT,
              "border-white/40 text-white hover:bg-white/10",
            )}
          >
            {busy && (
              <Loader2
                aria-hidden="true"
                className="h-4 w-4 animate-spin motion-reduce:animate-none"
              />
            )}
            Show more reviews
          </button>
        </div>
      )}
    </>
  );
}
