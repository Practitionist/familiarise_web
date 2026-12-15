import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import { runStaffReviewDoorTx } from "@/lib/backoffice/product-review-doors";

/** Resolve the seller's open report of a review and leave the review as it is. */
export const POST = withOpsAction(
  "moderation.manage",
  "digitalProductReview.dismissReport",
  {},
  {
    mode: "tx",
    run: (tx, { params, body }) =>
      runStaffReviewDoorTx(tx, "dismiss-report", params.id, body.reason),
  },
);
