import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import { runStaffReviewDoorTx } from "@/lib/backoffice/product-review-doors";

/** Remove a review that breaches policy: off the product page and out of its rating, its open report resolved. */
export const POST = withOpsAction(
  "moderation.manage",
  "digitalProductReview.remove",
  {},
  {
    mode: "tx",
    run: (tx, { params, body }) =>
      runStaffReviewDoorTx(tx, "remove", params.id, body.reason),
  },
);
