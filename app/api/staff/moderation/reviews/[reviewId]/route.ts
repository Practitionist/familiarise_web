/**
 * DELETE /api/staff/moderation/reviews/[reviewId] — take a public review down.
 *
 * An audited door on `users.moderate` (ADMIN): a reason and, from a report's
 * page, that report's id, then `takeReviewDown` on one Serializable
 * transaction, which also stages the author's notice; a row moderation already
 * removed answers 409.
 */

import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import { takeReviewDown } from "@/lib/moderation/review-takedown";
import { flushNotificationsAfter } from "@/lib/novu/stage-then-attempt";
import { purgeReviewSurfaces } from "@/lib/data/public-cache";
import { idSchema } from "@/schemas/common/id";

export const DELETE = withOpsAction(
  "users.moderate",
  "moderation.review.remove",
  // The report whose page the removal was made from; its ground goes into the author's notice.
  { reportId: idSchema.optional() },
  {
    mode: "tx",
    run: async (tx, { body, actor, params }) => {
      const reviewId = params.reviewId ?? "";
      const taken = await takeReviewDown(tx, {
        reviewId,
        actorUserId: actor.userId,
        reason: body.reason,
        reportId: body.reportId,
      });
      return {
        target: { kind: "ConsultantReview", id: reviewId },
        before: taken.before,
        after: { removedBy: "MODERATION" },
        response: {
          success: true,
          message: "Review removed and consultant rating recalculated",
        },
        afterCommit: () => {
          purgeReviewSurfaces(taken.expertProfileId);
          return flushNotificationsAfter(
            taken.notices,
            "moderation.review.remove",
          );
        },
      };
    },
  },
  { serializable: true },
);
