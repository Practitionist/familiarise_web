import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import { runStaffReviewDoorTx } from "@/lib/backoffice/product-review-doors";

/** Hide the seller's reply to a review; the seller cannot write another. */
export const POST = withOpsAction(
  "moderation.manage",
  "digitalProductReview.removeReply",
  {},
  {
    mode: "tx",
    run: (tx, { params, body }) =>
      runStaffReviewDoorTx(tx, "remove-reply", params.id, body.reason),
  },
);
