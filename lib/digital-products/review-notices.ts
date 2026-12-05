import type { Tx } from "@/lib/prisma";
import { rolesWithOrgPermission } from "@/lib/auth/org-permissions";
import type { StagedTrigger } from "@/lib/novu/outbox";
import { stageBell } from "@/lib/novu/stage-bell";
import { NOVU_WORKFLOWS, notificationScope } from "@/lib/novu/workflows";
import { reviewerDisplayName } from "@/lib/digital-products/review-display";
import { digitalProductLibraryHref } from "@/lib/digital-products/constants";

/** The product page, where a review and its reply are read. */
function productUrl(slug: string): string {
  return `/explore/products/${encodeURIComponent(slug)}`;
}

/**
 * Who hears of a new review: the product's expert, or on an organisation's
 * product its active members who manage the catalogue, never the reviewer.
 */
async function sellerUserIds(
  tx: Tx,
  product: {
    consultantProfile: { userId: string } | null;
    organizationId: string | null;
  },
  reviewerId: string,
): Promise<string[]> {
  if (product.consultantProfile) {
    return product.consultantProfile.userId === reviewerId
      ? []
      : [product.consultantProfile.userId];
  }
  if (!product.organizationId) return [];
  const managers = await tx.membership.findMany({
    where: {
      organizationId: product.organizationId,
      status: "ACTIVE",
      role: { in: rolesWithOrgPermission("catalog.manage") },
      userId: { not: reviewerId },
    },
    select: { userId: true },
    orderBy: { userId: "asc" },
  });
  return [...new Set(managers.map((m) => m.userId))];
}

/** Inside the transaction that created the review: one bell to its seller. */
export async function stageProductReviewReceivedBell(
  tx: Tx,
  reviewId: string,
): Promise<StagedTrigger | null> {
  const review = await tx.digitalProductReview.findUniqueOrThrow({
    where: { id: reviewId },
    select: {
      rating: true,
      body: true,
      buyerId: true,
      buyer: { select: { name: true, erasedAt: true } },
      product: {
        select: {
          title: true,
          slug: true,
          organizationId: true,
          organization: { select: { name: true } },
          consultantProfile: { select: { userId: true } },
        },
      },
    },
  });
  const { product } = review;
  return stageBell(tx, {
    workflowId: NOVU_WORKFLOWS.PRODUCT_REVIEW_RECEIVED,
    recipients: await sellerUserIds(tx, product, review.buyerId),
    payload: {
      ...notificationScope(
        product.consultantProfile ? null : product.organizationId,
        product.organization?.name,
      ),
      reviewId,
      reviewerName: reviewerDisplayName(review.buyer),
      rating: review.rating,
      productTitle: product.title,
      ...(review.body ? { comment: review.body } : {}),
      productUrl: productUrl(product.slug),
    },
    dedupeKey: `product-review-received:${reviewId}`,
    entityRef: `digital-product-review:${reviewId}`,
  });
}

/** Inside the transaction that wrote the first reply: one bell to the review's author. */
export async function stageProductReviewRepliedBell(
  tx: Tx,
  reviewId: string,
): Promise<StagedTrigger | null> {
  const review = await tx.digitalProductReview.findUniqueOrThrow({
    where: { id: reviewId },
    select: {
      buyerId: true,
      replyBody: true,
      product: {
        select: {
          title: true,
          slug: true,
          organization: { select: { name: true } },
          consultantProfile: { select: { user: { select: { name: true } } } },
        },
      },
    },
  });
  const { product } = review;
  const sellerName =
    product.consultantProfile?.user.name ??
    product.organization?.name ??
    "The seller";
  return stageBell(tx, {
    workflowId: NOVU_WORKFLOWS.PRODUCT_REVIEW_REPLIED,
    recipients: [review.buyerId],
    payload: {
      ...notificationScope(null),
      reviewId,
      sellerName,
      productTitle: product.title,
      reply: review.replyBody ?? "",
      productUrl: productUrl(product.slug),
    },
    dedupeKey: `product-review-replied:${reviewId}`,
    entityRef: `digital-product-review:${reviewId}`,
  });
}

/** A purchase the reminder sweep found due, with what its bell needs. */
export interface DueReviewReminder {
  purchaseId: string;
  productId: string;
  buyerId: string;
  title: string;
  slug: string;
  consulteeProfileId: string | null;
  consultantProfileId: string | null;
}

/**
 * The one review reminder: stamps the purchase only while it is still due (no
 * stamp, no review, product up, buyer not erased) and stages the bell only if it did.
 */
export async function stageProductReviewReminderBell(
  tx: Tx,
  due: DueReviewReminder,
  now: Date,
): Promise<StagedTrigger | null> {
  const stamped = await tx.digitalProductPurchase.updateMany({
    where: {
      id: due.purchaseId,
      status: "SUCCEEDED",
      reviewReminderSentAt: null,
      buyer: { erasedAt: null },
      product: {
        takenDownAt: null,
        reviews: { none: { buyerId: due.buyerId } },
      },
    },
    data: { reviewReminderSentAt: now },
  });
  if (stamped.count === 0) return null;
  return stageBell(tx, {
    workflowId: NOVU_WORKFLOWS.PRODUCT_REVIEW_REMINDER,
    recipients: [due.buyerId],
    payload: {
      ...notificationScope(null),
      purchaseId: due.purchaseId,
      productTitle: due.title,
      libraryUrl: digitalProductLibraryHref(due) ?? productUrl(due.slug),
    },
    dedupeKey: `product-review-reminder:${due.productId}`,
    entityRef: `digital-product-purchase:${due.purchaseId}`,
  });
}
