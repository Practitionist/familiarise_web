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
  const expertName = expertProfile?.user?.name || null;

  return (
    <article className="flex min-w-0 items-start gap-3.5 rounded-[20px] border border-zinc-800 bg-black p-5">
      <Avatar className="h-10 w-10 flex-none">
        <AvatarFallback className="bg-zinc-800 text-white">
          {avatarInitial(reviewerName)}
        </AvatarFallback>
      </Avatar>
      <div className="min-w-0 flex-1 break-words">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <h3 className="font-bold">{reviewerName}</h3>
            <p className="text-sm text-zinc-400">
              {reviewDay(createdAt)}
              {editedAt && <span className="ml-1.5">· Edited</span>}
              {engagement && (
                <span className="ml-1.5">
                  · {REVIEW_ENGAGEMENT_LABEL[engagement]}
                </span>
              )}
              {notCounted && (
                <span className="ml-1.5">· Not counted in rating</span>
              )}
            </p>
            <div
              role="img"
              aria-label={`${rating} out of 5 stars`}
              className="mt-1.5 flex items-center gap-0.5"
            >
              {STAR_POSITIONS.map((position) => (
                <StarIcon
                  key={position}
                  aria-hidden="true"
                  className={`h-4 w-4 ${
                    position <= rating
                      ? "fill-amber-500 text-amber-500"
                      : "text-zinc-600"
                  }`}
                />
              ))}
            </div>
          </div>
          {actions}
        </div>
        <p className="mt-2.5 text-[1.0625rem] leading-relaxed">
          {reviewDescription}
        </p>
        {/* The expert's right of reply. A removed reply's body is already dropped, so a
            body here is meant to be read. */}
        {replyBody && (
          <div className="mt-3.5 border-l-2 border-zinc-500 pl-4">
            <p className="text-sm text-zinc-400">
              {expertName
                ? `Reply from ${expertName}`
                : "Response from the expert"}
              {repliedAt && (
                <span className="ml-1.5">· {reviewDay(repliedAt)}</span>
              )}
            </p>
            <p className="mt-1 leading-relaxed text-zinc-200">{replyBody}</p>
          </div>
        )}
      </div>
    </article>
  );
};

export default Review;
