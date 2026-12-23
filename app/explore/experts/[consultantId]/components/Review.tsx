import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { REVIEW_ENGAGEMENT_LABEL } from "@/lib/reviews-engagement";
import type { PublicReviewCard } from "@/schemas/public-reviews";
import { avatarInitial } from "@/lib/data/review-privacy";

import { StarIcon } from "lucide-react";
import React from "react";

const STAR_POSITIONS = [1, 2, 3, 4, 5] as const;

/** One zone for every reader: the page is cached, so server and browser must print one day. */
const reviewDay = (at: Date | string) =>
  new Date(at).toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata" });

type ReviewProps = PublicReviewCard & {
  /** The viewer's controls for this review, beside its stars. */
  actions?: React.ReactNode;
};

const Review: React.FC<Readonly<ReviewProps>> = ({
  learnerProfile,
  expertProfile,
  createdAt,
  rating,
  reviewDescription,
  editedAt,
  notCounted,
  engagement,
  replyBody,
  repliedAt,
  actions,
}) => {
  // "Verified client" rather than "Anonymous": the trust here comes from the
  // review being welded to a paid, attended session, and that is worth saying
  // out loud when the name is withheld. The server has already removed the
  // name — this is the label for that, not the mechanism.
  const reviewerName = learnerProfile?.user?.name || "Verified client";
  const consultantName = expertProfile?.user?.name || null;

  // Same radius, border and padding as the composer above it: a flat list of
  // siblings, with nothing that reads as nested under anything else.
  return (
    <div className="flex items-start gap-4 py-4">
      <Avatar className="w-10 h-10">
        <AvatarFallback>{avatarInitial(reviewerName)}</AvatarFallback>
      </Avatar>
      <div className="flex-1 min-w-0">
        <div className="flex items-center justify-between mb-2">
          <div>
            <h4 className="text-md font-semibold text-foreground">
              {reviewerName}
            </h4>
            <p className="text-xs text-muted-foreground">
              {reviewDay(createdAt)}
              {editedAt && <span className="ml-1.5">· Edited</span>}
              {engagement && (
                <span className="ml-1.5">
                  · {REVIEW_ENGAGEMENT_LABEL[engagement]}
                </span>
              )}
              {notCounted && (
                <span className="ml-1.5 text-muted-foreground">
                  · Not counted in rating
                </span>
              )}
            </p>
          </div>
          <div className="flex items-center gap-1">
            <div
              role="img"
              aria-label={`${rating} out of 5 stars`}
              className="flex items-center gap-0.5"
            >
              {STAR_POSITIONS.map((position) => (
                <StarIcon
                  key={position}
                  aria-hidden="true"
                  className={`w-4 h-4 ${
                    position <= rating
                      ? "fill-amber-500 text-amber-500"
                      : "text-muted-foreground/40"
                  }`}
                />
              ))}
            </div>
            {actions}
          </div>
        </div>
        <p className="text-sm text-muted-foreground leading-relaxed">
          {reviewDescription}
        </p>
        {/* #1300 — the expert's right of reply. `sanitisePublicReview` has already
            dropped the body if staff removed the reply, so a present body here is
            one that is meant to be read. A public review of a named professional
            with no way to answer it is the shape every benchmarked platform has
            moved away from. */}
        {/* A recessed callout under the review it answers; there is no thread beneath it. */}
        {replyBody && (
          <div className="mt-3 rounded-r-lg border-l-2 border-border bg-muted/50 px-4 py-3">
            <p className="text-xs font-medium text-foreground">
              {consultantName
                ? `Reply from ${consultantName}`
                : "Response from the expert"}
              {repliedAt && (
                <span className="ml-1.5 font-normal text-muted-foreground">
                  · {reviewDay(repliedAt)}
                </span>
              )}
            </p>
            <p className="mt-1 text-sm text-muted-foreground leading-relaxed">
              {replyBody}
            </p>
          </div>
        )}
      </div>
    </div>
  );
};

export default Review;
