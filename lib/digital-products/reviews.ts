import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import prisma, { type PrismaLike, type Tx } from "@/lib/prisma";
import { purgeDigitalProductSurfaces } from "@/lib/data/public-cache";
import { jsonError } from "@/lib/digital-products/creator";
import {
  buyerReviewState,
  type BuyerReviewState,
} from "@/lib/digital-products/review-display";
import {
  stageProductReviewReceivedBell,
  stageProductReviewRepliedBell,
} from "@/lib/digital-products/review-notices";
import type { StagedTrigger } from "@/lib/novu/outbox";

/** What a public surface purge needs to know about a product. */
export const PRODUCT_SURFACE_SELECT = {
  consultantProfileId: true,
  slug: true,
  organization: { select: { slug: true } },
} as const satisfies Prisma.DigitalProductSelect;

export type ProductSurface = Prisma.DigitalProductGetPayload<{
  select: typeof PRODUCT_SURFACE_SELECT;
}>;

/** After a review write commits: the product page and listings show its rating and text. */
export async function purgeReviewedProductSurfaces(
  productId: string,
): Promise<void> {
  const product = await prisma.digitalProduct.findUnique({
    where: { id: productId },
    select: PRODUCT_SURFACE_SELECT,
  });
  if (product) purgeDigitalProductSurfaces(product);
}

export type OwnReviewWrite =
  | { outcome: "created"; reviewId: string; bell: StagedTrigger | null }
  | { outcome: "edited" | "unchanged"; reviewId: string }
  | { outcome: "removed" }
  | { outcome: "not_eligible" };

interface LockedReview {
  id: string;
  rating: number;
  body: string | null;
  revisionNo: number;
  removedAt: Date | null;
}

/** The caller's own review of the product, row-locked to the end of the transaction. */
async function lockOwnReviewTx(
  tx: Tx,
  productId: string,
  buyerId: string,
): Promise<LockedReview | null> {
  const rows = await tx.$queryRaw<LockedReview[]>`
    SELECT "id", "rating"::int AS "rating", "body", "revisionNo", "removedAt"
    FROM "DigitalProductReview"
    WHERE "productId" = ${productId} AND "buyerId" = ${buyerId}
    FOR UPDATE`;
  return rows[0] ?? null;
}

/**
 * Inserts the review only when the same statement finds this buyer's SUCCEEDED,
 * opened purchase of this product, and links that purchase; null when it finds
 * none or a review already holds the (product, buyer) or purchase slot.
 */
export async function insertReviewForOpenedPurchaseTx(
  tx: Pick<Tx, "$queryRaw">,
  input: {
    productId: string;
    buyerId: string;
    rating: number;
    body: string | null;
  },
): Promise<string | null> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    INSERT INTO "DigitalProductReview"
      ("id", "productId", "buyerId", "purchaseId", "rating", "body", "createdAt", "updatedAt")
    SELECT ${randomUUID()}, p."productId", p."buyerId", p."id",
      ${input.rating}::smallint, ${input.body}::text, now(), now()
    FROM "DigitalProductPurchase" p
    WHERE p."productId" = ${input.productId}
      AND p."buyerId" = ${input.buyerId}
      AND p."status" = 'SUCCEEDED'
      AND p."firstDownloadedAt" IS NOT NULL
    LIMIT 1
    ON CONFLICT DO NOTHING
    RETURNING "id"`;
  return rows[0]?.id ?? null;
}

/** An edit keeps the replaced rating and text as a revision under the old number. */
async function editLockedReviewTx(
  tx: Tx,
  current: LockedReview,
  input: {
    productId: string;
    buyerId: string;
    rating: number;
    body: string | null;
  },
): Promise<OwnReviewWrite> {
  if (current.removedAt) return { outcome: "removed" };
  if (current.rating === input.rating && current.body === input.body) {
    return { outcome: "unchanged", reviewId: current.id };
  }
  await tx.digitalProductReviewRevision.create({
    data: {
      reviewId: current.id,
      revisionNo: current.revisionNo,
      rating: current.rating,
      body: current.body,
    },
  });
  const edited = await tx.digitalProductReview.updateMany({
    where: {
      id: current.id,
      productId: input.productId,
      buyerId: input.buyerId,
      removedAt: null,
      revisionNo: current.revisionNo,
    },
    data: {
      rating: input.rating,
      body: input.body,
      revisionNo: { increment: 1 },
      editedAt: new Date(),
    },
  });
  if (edited.count !== 1) throw new Error("A locked review changed mid-edit");
  return { outcome: "edited", reviewId: current.id };
}

/**
 * Creates the caller's review of the product, or edits the one they have. A
 * create racing another create edits the winner's row instead of adding one.
 * Only a create stages the seller's bell, in the same transaction.
 */
export function writeOwnReview(input: {
  productId: string;
  buyerId: string;
  rating: number;
  body: string | null;
}): Promise<OwnReviewWrite> {
  const { productId, buyerId } = input;
  return prisma.$transaction(async (tx) => {
    let current = await lockOwnReviewTx(tx, productId, buyerId);
    if (!current) {
      const created = await insertReviewForOpenedPurchaseTx(tx, input);
      if (created) {
        const bell = await stageProductReviewReceivedBell(tx, created);
        return { outcome: "created", reviewId: created, bell };
      }
      // Each statement reads afresh, so a concurrent create that won the slot is visible here.
      current = await lockOwnReviewTx(tx, productId, buyerId);
      if (!current) return { outcome: "not_eligible" };
    }
    return editLockedReviewTx(tx, current, input);
  });
}

/** Deletes the caller's own review and its revisions; a staff-removed one stays. */
export async function deleteOwnReview(
  db: PrismaLike,
  productId: string,
  buyerId: string,
): Promise<"deleted" | "removed" | "none"> {
  const deleted = await db.digitalProductReview.deleteMany({
    where: { productId, buyerId, removedAt: null },
  });
  if (deleted.count > 0) return "deleted";
  const left = await db.digitalProductReview.count({
    where: { productId, buyerId },
  });
  return left > 0 ? "removed" : "none";
}

/** The caller's review of the product and whether they may write one. */
export async function readOwnReviewState(
  db: PrismaLike,
  productId: string,
  buyerId: string,
): Promise<BuyerReviewState> {
  const [review, opened] = await Promise.all([
    db.digitalProductReview.findUnique({
      where: { productId_buyerId: { productId, buyerId } },
      select: { rating: true, body: true, removedAt: true },
    }),
    db.digitalProductPurchase.count({
      where: {
        productId,
        buyerId,
        status: "SUCCEEDED",
        firstDownloadedAt: { not: null },
      },
    }),
  ]);
  return buyerReviewState(review, opened > 0);
}

export type SellerReviewWrite =
  "done" | "not_found" | "reply_removed" | "conflict";

/** Whether staff removed this review's reply; a removed reply cannot be rewritten. */
async function replyRemovedByStaff(
  db: PrismaLike,
  productId: string,
  reviewId: string,
): Promise<boolean> {
  const found = await db.digitalProductReview.count({
    where: {
      id: reviewId,
      productId,
      removedAt: null,
      replyRemovedAt: { not: null },
    },
  });
  return found > 0;
}

/** Writes or replaces the seller's one reply on a live review of their product. */
export async function writeReviewReply(
  db: PrismaLike,
  input: { productId: string; reviewId: string; body: string },
): Promise<SellerReviewWrite> {
  const written = await db.digitalProductReview.updateMany({
    where: {
      id: input.reviewId,
      productId: input.productId,
      removedAt: null,
      replyRemovedAt: null,
    },
    data: { replyBody: input.body, repliedAt: new Date() },
  });
  if (written.count > 0) return "done";
  return (await replyRemovedByStaff(db, input.productId, input.reviewId))
    ? "reply_removed"
    : "not_found";
}

/**
 * The seller's reply in one transaction: a reply where there was none stages
 * the author's bell with it; a replacement stages nothing.
 */
export function replyToReview(input: {
  productId: string;
  reviewId: string;
  body: string;
}): Promise<{ result: SellerReviewWrite; bell: StagedTrigger | null }> {
  return prisma.$transaction(async (tx) => {
    const first = await tx.digitalProductReview.updateMany({
      where: {
        id: input.reviewId,
        productId: input.productId,
        removedAt: null,
        replyRemovedAt: null,
        replyBody: null,
      },
      data: { replyBody: input.body, repliedAt: new Date() },
    });
    if (first.count > 0) {
      const bell = await stageProductReviewRepliedBell(tx, input.reviewId);
      return { result: "done", bell };
    }
    return { result: await writeReviewReply(tx, input), bell: null };
  });
}

/** Clears the seller's own reply; a reply staff removed stays as their record. */
export async function clearReviewReply(
  db: PrismaLike,
  input: { productId: string; reviewId: string },
): Promise<SellerReviewWrite> {
  const cleared = await db.digitalProductReview.updateMany({
    where: {
      id: input.reviewId,
      productId: input.productId,
      removedAt: null,
      replyRemovedAt: null,
      replyBody: { not: null },
    },
    data: { replyBody: null, repliedAt: null },
  });
  if (cleared.count > 0) return "done";
  return (await replyRemovedByStaff(db, input.productId, input.reviewId))
    ? "reply_removed"
    : "not_found";
}

/** The seller reports a live review of their product, once. */
export async function reportReview(
  db: PrismaLike,
  input: { productId: string; reviewId: string; reason: string },
): Promise<SellerReviewWrite> {
  const reported = await db.digitalProductReview.updateMany({
    where: {
      id: input.reviewId,
      productId: input.productId,
      reportedAt: null,
      removedAt: null,
    },
    data: { reportReason: input.reason, reportedAt: new Date() },
  });
  if (reported.count > 0) return "done";
  const exists = await db.digitalProductReview.count({
    where: { id: input.reviewId, productId: input.productId },
  });
  return exists > 0 ? "conflict" : "not_found";
}

const SELLER_REFUSALS = {
  not_found: [404, "NOT_FOUND", "Review not found"],
  reply_removed: [
    409,
    "REPLY_REMOVED",
    "Our team removed your earlier reply to this review, so you can't reply again.",
  ],
  conflict: [
    409,
    "ALREADY_REPORTED",
    "This review was already reported, or our team removed it.",
  ],
} as const;

/** The refusal a seller's reply or report answers with, or null when it was written. */
export function sellerReviewRefusal(result: SellerReviewWrite) {
  if (result === "done") return null;
  const [status, code, message] = SELLER_REFUSALS[result];
  return jsonError(status, code, message);
}
