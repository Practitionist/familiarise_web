import type { Tx } from "@/lib/prisma";
import { rolesWithOrgPermission } from "@/lib/auth/org-permissions";
import type { StagedTrigger } from "@/lib/novu/outbox";
import { stageBell } from "@/lib/novu/stage-bell";
import {
  NOVU_WORKFLOWS,
  notificationScope,
  type ProductReviewReceivedPayload,
  type ProductReviewReminderPayload,
  type ProductReviewRepliedPayload,
} from "@/lib/novu/workflows";
import { digitalProductLibraryHref } from "@/lib/digital-products/constants";

/** The product page, where a review and its reply are read. */
function productUrl(slug: string): string {
  return `/explore/products/${encodeURIComponent(slug)}`;
}

/** The product page opened at one review, which it pins when the first page lacks it. */
function reviewOnProductUrl(slug: string, reviewId: string): string {
  const id = encodeURIComponent(reviewId);
  return `${productUrl(slug)}?review=${id}#review-${id}`;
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

/**
 * Inside the transaction that created the review: one bell to its seller. The
 * bell holds no rating, text or name, so a removal or an erasure leaves nothing behind in it.
 */
export async function stageProductReviewReceivedBell(
  tx: Tx,
  reviewId: string,
): Promise<StagedTrigger | null> {
  const review = await tx.digitalProductReview.findUniqueOrThrow({
    where: { id: reviewId },
    select: {
      buyerId: true,
      product: {
        select: {
          title: true,
          slug: true,
          organizationId: true,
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
      ),
      reviewId,
      productTitle: product.title,
      productUrl: reviewOnProductUrl(product.slug, reviewId),
    } satisfies ProductReviewReceivedPayload,
    dedupeKey: `product-review-received:${reviewId}`,
    entityRef: `digital-product-review:${reviewId}`,
  });
}

/** Inside the transaction that wrote the first reply: one bell to the review's author, naming no one. */
export async function stageProductReviewRepliedBell(
  tx: Tx,
  reviewId: string,
): Promise<StagedTrigger | null> {
  const review = await tx.digitalProductReview.findUniqueOrThrow({
    where: { id: reviewId },
    select: {
      buyerId: true,
      product: { select: { title: true, slug: true } },
    },
  });
  const { product } = review;
  return stageBell(tx, {
    workflowId: NOVU_WORKFLOWS.PRODUCT_REVIEW_REPLIED,
    recipients: [review.buyerId],
    payload: {
      ...notificationScope(null),
      reviewId,
      productTitle: product.title,
      productUrl: productUrl(product.slug),
    } satisfies ProductReviewRepliedPayload,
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
    } satisfies ProductReviewReminderPayload,
    dedupeKey: `product-review-reminder:${due.productId}`,
    entityRef: `digital-product-purchase:${due.purchaseId}`,
  });
}
