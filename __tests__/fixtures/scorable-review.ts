/** Review rows in the shape `scorableReviewSelect` reads, for the pure score rules. */
import type { ScorableReview } from "@/lib/reviews";
import type { ReviewPlan } from "@/lib/reviews-plan";
import { engagementPayment } from "./review-engagement";

export interface ScorableOptions {
  /** A webinar or class plan makes it a group review paid by the reviewer's own seat. */
  plan?: ReviewPlan;
  /** Paise charged; 0 is a free session. */
  paidPaise?: number;
  refunded?: boolean;
  excluded?: boolean;
  removed?: boolean;
  /** When the review was written; defaults to 1 December 2026. */
  createdAt?: Date;
}

const AT = new Date("2026-12-01T00:00:00Z");
let seq = 0;

/** One review by `learnerProfileId` at `rating`, paid and counted unless the options say otherwise. */
export function scorable(
  learnerProfileId: string,
  rating: number,
  opts: ScorableOptions = {},
): ScorableReview {
  seq += 1;
  const appointmentId = `appt-${seq}`;
  const charged = BigInt(opts.paidPaise ?? 100_000);
  const payment = {
    ...engagementPayment(appointmentId, charged),
    refunds: opts.refunded
      ? [{ amountPaise: charged, status: "SUCCEEDED" as const }]
      : [],
  };
  const plan = opts.plan;
  return {
    id: `review-${seq}`,
    rating,
    learnerProfileId,
    excludedFromAggregateAt: opts.excluded ? AT : null,
    deletedAt: opts.removed ? AT : null,
    createdAt: opts.createdAt ?? AT,
    appointmentId,
    track: plan ? "GROUP" : "ONE_TO_ONE",
    appointment: {
      payments: plan ? [] : [payment],
      webinar: plan?.kind === "webinar" ? { webinarPlanId: plan.id } : null,
      class: plan?.kind === "class" ? { classPlanId: plan.id } : null,
    },
    learnerProfile: { user: { payments: plan ? [payment] : [] } },
  };
}

/** `n` distinct reviewers, each with one counted review at `rating`. */
export function reviewers(
  prefix: string,
  n: number,
  rating: number,
  opts: ScorableOptions = {},
): ScorableReview[] {
  return Array.from({ length: n }, (_, i) =>
    scorable(`${prefix}-${i}`, rating, opts),
  );
}
