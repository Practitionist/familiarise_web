import type { Tx } from "@/lib/prisma";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal";
import { purgeDigitalProductSurfaces } from "@/lib/data/public-cache";
import { PRODUCT_SURFACE_SELECT } from "@/lib/digital-products/reviews";

export type StaffReviewDoorName = "remove" | "dismiss-report" | "remove-reply";

const NOTHING_TO_DO: Record<StaffReviewDoorName, [string, string]> = {
  remove: ["ALREADY_REMOVED", "This review is already removed."],
  "dismiss-report": ["NO_OPEN_REPORT", "This review has no open report."],
  "remove-reply": ["NO_REPLY", "This review has no reply to remove."],
};

/**
 * One staff act on a review, by a write whose WHERE holds the state it needs;
 * a miss is a typed refusal. `remove` also resolves an open report.
 */
export async function runStaffReviewDoorTx(
  tx: Tx,
  door: StaffReviewDoorName,
  reviewId: string,
  reason: string,
) {
  const now = new Date();
  const openReport = {
    id: reviewId,
    reportedAt: { not: null },
    reportResolvedAt: null,
  } as const;
  const acted =
    door === "remove"
      ? await tx.digitalProductReview.updateMany({
          where: { id: reviewId, removedAt: null },
          data: { removedAt: now, removalReason: reason },
        })
      : door === "dismiss-report"
        ? await tx.digitalProductReview.updateMany({
            where: openReport,
            data: { reportResolvedAt: now },
          })
        : await tx.digitalProductReview.updateMany({
            where: {
              id: reviewId,
              replyBody: { not: null },
              replyRemovedAt: null,
            },
            data: { replyRemovedAt: now },
          });
  if (acted.count === 0) {
    const exists = await tx.digitalProductReview.count({
      where: { id: reviewId },
    });
    if (!exists) throw new OpsRefusal("NOT_FOUND", "No such review.", 404);
    const [code, message] = NOTHING_TO_DO[door];
    throw new OpsRefusal(code, message);
  }
  if (door === "remove") {
    await tx.digitalProductReview.updateMany({
      where: openReport,
      data: { reportResolvedAt: now },
    });
  }
  const { product } = await tx.digitalProductReview.findUniqueOrThrow({
    where: { id: reviewId },
    select: { product: { select: PRODUCT_SURFACE_SELECT } },
  });
  const stamp =
    door === "remove"
      ? "removedAt"
      : door === "dismiss-report"
        ? "reportResolvedAt"
        : "replyRemovedAt";
  return {
    afterCommit: () => purgeDigitalProductSurfaces(product),
    target: { kind: "DigitalProductReview", id: reviewId },
    before: { [stamp]: null },
    after: { [stamp]: now.toISOString() },
    response: { id: reviewId, [stamp]: now.toISOString() },
  };
}
