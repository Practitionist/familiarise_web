"use client";

import { Loader2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import { useMorePages } from "@/hooks/use-more-pages";
import {
  publicReviewsPageResponseSchema,
  publicReviewsPageUrl,
  type PublicReviewCard,
  type PublicReviewsSource,
} from "@/schemas/public-reviews";
import Review from "./Review";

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
        <p className="text-sm text-muted-foreground">
          Couldn&apos;t load more reviews. Please try again.
        </p>
      )}
      {cursor && (
        <Button
          variant="outline"
          size="sm"
          disabled={busy}
          onClick={() => void load(cursor)}
        >
          {busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
          Show more reviews
        </Button>
      )}
    </>
  );
}
