/**
 * #1300 — the one projection every PUBLIC review read uses, and the one
 * sanitiser it runs through.
 *
 * The reads used a bare top-level `include:`, which on a root model returns
 * every scalar. That was already leaking the reviewer's private profile —
 * `aboutMe`, `goals`, `careerStage`, `skillsToDevelop`, `budgetPreference`,
 * `billingStateCode` — into the landing page's RSC payload for every named
 * reviewer, because the nested `learnerProfile` include had the same shape.
 * 124 of 142 consultee profiles have `goals` filled in.
 *
 * It also made every future column public by default, which is how a
 * staff-internal column such as `removedBy` would ship to anonymous callers the
 * moment it was added. An allowlist inverts that: a new column is private until
 * somebody names it here, in a diff a reviewer reads.
 *
 * Same pattern and the same reasoning as `consultantPublicScalars` (#946).
 */
import { consultantPublicScalars } from "@/lib/data/consultant-public";
import {
  stripAnonymousReviewer,
  type SanitisedReview,
} from "@/lib/data/review-privacy";
import {
  bookingPaymentsArgs,
  eventHostSelect,
  isCoPresenterCopy,
  reviewEngagementTag,
  seatPaymentsArgs,
  type EventHostFacts,
  type ReviewEngagementFacts,
  type ReviewEngagementTag,
} from "@/lib/reviews-engagement";

/**
 * Everything a public review surface is allowed to see.
 *
 * Deliberately absent: `learnerProfileId` (an enumerable id nothing renders),
 * `revisionNo`, `ratedOccurrenceAt`, `ratingCause`,
 * `removedBy`, `replyRemovedBy` (staff moderation material), and
 * `updatedAt` (which moves when the consultant replies, so it cannot be read as
 * "the review changed" — that is what `editedAt` is for).
 */
export const publicReviewSelect = {
  id: true,
  rating: true,
  reviewDescription: true,
  createdAt: true,
  /** NULL = never edited. BIS IS 19000:2022 asks that an edit be indicated. */
  editedAt: true,
  /** Stripped by sanitisePublicReview and exposed only as boolean `notCounted`. */
  excludedFromAggregateAt: true,
  isAnonymous: true,
  expertProfileId: true,
  /** Provenance for a "verified booking" badge. Stripped for anonymous rows,
   *  where it names the reviewer to the consultant who knows their own ids. */
  appointmentId: true,
  /** Which reputation this belongs to, so a card can say "group session". */
  track: true,
  /** The event key. Stripped for anonymous rows — `class:<id>` narrows the
   *  author to one run's roster. */
  ratingUnitId: true,
  /** The consultant's right of reply. `replyDeletedAt` is selected only so the
   *  sanitiser can act on it; it never reaches a component. */
  replyBody: true,
  repliedAt: true,
  replyDeletedAt: true,
  expertProfile: {
    select: {
      ...consultantPublicScalars,
      user: { select: { name: true } },
    },
  },
  learnerProfile: {
    // Only what a review card renders. NOT the profile row: that is where the
    // reviewer's career goals live. `payments` feeds the engagement tag and is
    // dropped by the sanitiser.
    select: {
      user: {
        select: { name: true, image: true, payments: seatPaymentsArgs },
      },
    },
  },
  /** Feeds the engagement tag and the event's host; dropped by the sanitiser. */
  appointment: {
    select: { payments: bookingPaymentsArgs, ...eventHostSelect },
  },
} as const;

/** The reviewer as a public surface receives them: a name and an avatar. */
export type PublicReviewer = { user: { name: string; image: string | null } };

/** A review as a public surface receives it. */
export type PublicReview<T extends PublicReviewShape> = Omit<
  SanitisedReview<T>,
  | "replyDeletedAt"
  | "excludedFromAggregateAt"
  | "appointment"
  | "learnerProfile"
> & {
  learnerProfile: PublicReviewer | null;
  notCounted?: boolean;
  /** "FREE" or "REFUNDED" when the engagement does not count toward the score; null on an anonymous row; never payment data. */
  engagement: ReviewEngagementTag | null;
};

type EngagementPayments = NonNullable<
  ReviewEngagementFacts["learnerProfile"]
>["user"]["payments"];

interface PublicReviewShape
  extends
    Omit<ReviewEngagementFacts, "learnerProfile" | "appointment">,
    EventHostFacts {
  appointment:
    | (EventHostFacts["appointment"] &
        NonNullable<ReviewEngagementFacts["appointment"]>)
    | null;
  isAnonymous: boolean;
  excludedFromAggregateAt?: Date | null;
  replyBody?: string | null;
  repliedAt?: Date | null;
  replyDeletedAt?: Date | null;
  learnerProfile: {
    user: { name: string; image: string | null; payments: EngagementPayments };
  } | null;
}

/**
 * Strip the reviewer where they asked to be anonymous, drop a reply staff have
 * removed, replace `excludedFromAggregateAt` with boolean `notCounted`, and
 * replace the engagement's payments with its tag.
 */
export function sanitisePublicReview<T extends PublicReviewShape>(
  review: T,
): PublicReview<T> {
  // The expert knows which of their bookings were free or refunded, so an anonymous row carries no tag.
  const engagement = review.isAnonymous ? null : reviewEngagementTag(review);
  const stripped = stripAnonymousReviewer(review);
  const {
    replyDeletedAt,
    excludedFromAggregateAt,
    appointment: _appointment,
    learnerProfile,
    ...rest
  } = stripped;
  const reviewer: PublicReviewer | null = learnerProfile
    ? {
        user: {
          name: learnerProfile.user.name,
          image: learnerProfile.user.image,
        },
      }
    : null;
  const notCounted = Boolean(excludedFromAggregateAt);
  const out = { ...rest, learnerProfile: reviewer, notCounted, engagement };
  if (!replyDeletedAt) return out;
  return { ...out, replyBody: null, repliedAt: null };
}

/** Sanitise a list, leaving out co-presenter copies: a group review is listed on its host's profile only. */
export function sanitisePublicReviews<T extends PublicReviewShape>(
  reviews: T[],
): PublicReview<T>[] {
  return reviews
    .filter((review) => !isCoPresenterCopy(review))
    .map(sanitisePublicReview);
}
