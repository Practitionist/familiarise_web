"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { MessageSquareQuote, Star } from "lucide-react";

import { useZoneClock } from "@/lib/time/use-zone-clock";
import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { EmptyState } from "@/components/dashboard/EmptyState";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Button } from "@/components/ui/button";
import { SESSION_REVIEW_ANCHOR } from "@/lib/dashboard/action-items";
import { requireJsonResponse } from "@/lib/fetch-helpers";
import type { OwnReview, OwnReviewStatus } from "@/lib/own-reviews";
import { REVIEW_ENGAGEMENT_LABEL } from "@/lib/reviews-engagement";
import type { Tone } from "@/lib/ui/tone";

const STATUS: Record<OwnReviewStatus, { label: string; tone: Tone }> = {
  PUBLISHED: { label: "Published", tone: "success" },
  WITHDRAWN: { label: "Deleted by you", tone: "neutral" },
  REMOVED_BY_MODERATION: { label: "Removed by our team", tone: "critical" },
};

function ReviewFacts({ review }: Readonly<{ review: OwnReview }>) {
  const { date } = useZoneClock();
  const facts = [
    date(review.createdAt),
    review.editedAt ? "Edited" : null,
    review.isAnonymous ? "Shown without your name" : null,
    review.engagement ? REVIEW_ENGAGEMENT_LABEL[review.engagement] : null,
    review.notCounted ? "Not counted in rating" : null,
  ].filter(Boolean);
  return <p className="text-xs text-muted-foreground">{facts.join(" · ")}</p>;
}

function OwnReviewCard({
  review,
  appointmentsHref,
  canChange,
}: Readonly<{
  review: OwnReview;
  appointmentsHref: string;
  canChange: boolean;
}>) {
  const router = useRouter();
  const status = STATUS[review.status];
  const live = review.status === "PUBLISHED";
  const remove = async () => {
    await requireJsonResponse(
      await fetch(`/api/user/reviews/${review.id}`, { method: "DELETE" }),
      "Couldn't delete your review",
    );
    router.refresh();
  };
  return (
    <li className="space-y-2 rounded-xl border border-border p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <p className="font-medium text-foreground">
            {review.expert.name ?? "An expert"}
          </p>
          <ReviewFacts review={review} />
        </div>
        <div className="flex items-center gap-2">
          <span
            role="img"
            aria-label={`${review.rating} out of 5 stars`}
            className="flex items-center gap-1 text-sm"
          >
            <Star
              aria-hidden
              className="h-4 w-4 fill-amber-500 text-amber-500"
            />
            {review.rating}
          </span>
          <StatusBadge label={status.label} tone={status.tone} />
        </div>
      </div>
      {review.reviewDescription && (
        <p className="whitespace-pre-wrap text-sm text-muted-foreground">
          {review.reviewDescription}
        </p>
      )}
      {review.removalReason && (
        <p className="text-xs text-muted-foreground">
          Reason: {review.removalReason}
        </p>
      )}
      {review.reply && (
        <div className="rounded-r-lg border-l-2 border-border bg-muted/50 px-4 py-3 text-sm">
          <p className="flex items-center gap-1.5 text-xs font-medium text-foreground">
            <MessageSquareQuote aria-hidden className="h-3.5 w-3.5" />
            Reply from {review.expert.name ?? "the expert"}
          </p>
          <p className="mt-1 text-muted-foreground">{review.reply.body}</p>
        </div>
      )}
      {canChange && live && (
        <div className="flex gap-2">
          {review.appointmentId && (
            <Button asChild size="sm" variant="outline">
              <Link
                href={`${appointmentsHref}/${review.appointmentId}#${SESSION_REVIEW_ANCHOR}`}
              >
                Edit
              </Link>
            </Button>
          )}
          <ConfirmDialog
            trigger={
              <Button size="sm" variant="ghost">
                Delete
              </Button>
            }
            title="Delete your review?"
            description="It leaves the expert's profile and their score. You can write it again from the session."
            confirmLabel="Delete review"
            tone="destructive"
            onConfirm={remove}
          />
        </div>
      )}
    </li>
  );
}

/** The learner's reviews, newest first, each with its state and the actions it allows. */
export function OwnReviewsList({
  reviews,
  appointmentsHref,
  canChange,
}: Readonly<{
  reviews: OwnReview[];
  appointmentsHref: string;
  canChange: boolean;
}>) {
  if (reviews.length === 0) {
    return (
      <EmptyState
        icon={Star}
        title="No reviews yet"
        description="After a session, you can review the expert from the session's page."
      />
    );
  }
  return (
    <ul className="space-y-3">
      {reviews.map((review) => (
        <OwnReviewCard
          key={review.id}
          review={review}
          appointmentsHref={appointmentsHref}
          canChange={canChange}
        />
      ))}
    </ul>
  );
}
