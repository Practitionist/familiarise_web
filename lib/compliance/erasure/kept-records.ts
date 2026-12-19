import type { Db, Tx } from "@/lib/prisma";
import { ERASED_RECIPIENT_PREFIX } from "@/lib/email/erased-recipient";
import { ERASED_SUPPORT_TEXT } from "@/lib/support/erasure";

/**
 * What an erased person's presence rows carry instead of their id: a pseudonym prefix, so the
 * intervals still merge per person for no-show and refund disputes but name nobody.
 */
export function erasedPresenceId(pseudonymousId: string): string {
  return `${ERASED_RECIPIENT_PREFIX}${pseudonymousId.slice(0, 16)}`;
}

/** Replaces the person's id on their call presence rows, which stay for the dispute window. */
export async function scrubPresenceTx(
  db: Pick<Tx | Db, "meetingPresence">,
  userId: string,
  pseudonymousId: string,
): Promise<number> {
  const { count } = await db.meetingPresence.updateMany({
    where: { userId },
    data: { userId: erasedPresenceId(pseudonymousId) },
  });
  return count;
}

/** The products whose pages show a review they wrote, or a reply or report they wrote as the seller. */
export function productsShowingTheirWords(
  db: Pick<Db, "digitalProduct">,
  userId: string,
) {
  return db.digitalProduct.findMany({
    where: {
      OR: [
        { reviews: { some: { buyerId: userId } } },
        { expertProfile: { userId }, reviews: { some: {} } },
      ],
    },
    select: {
      expertProfileId: true,
      slug: true,
      organization: { select: { slug: true } },
    },
  });
}

type ReviewTx = Pick<
  Tx,
  | "expertReview"
  | "expertReviewRevision"
  | "digitalProductReview"
  | "digitalProductReviewRevision"
>;

/**
 * Erases the text of every review the person wrote of an expert or a product, and of its past
 * versions, and of every reply they wrote as the expert or the seller. The ratings stay, so no
 * score moves; an expert review shows as anonymous, a product review as from a deleted user.
 */
export async function anonymiseOwnReviewsTx(
  tx: ReviewTx,
  userId: string,
): Promise<void> {
  const theirs = { learnerProfile: { userId } };
  await tx.expertReviewRevision.updateMany({
    where: { review: theirs, reviewDescription: { not: null } },
    data: { reviewDescription: null },
  });
  await tx.expertReview.updateMany({
    where: theirs,
    data: { reviewDescription: null, isAnonymous: true },
  });
  await tx.digitalProductReviewRevision.updateMany({
    where: { review: { buyerId: userId }, body: { not: null } },
    data: { body: null },
  });
  await tx.digitalProductReview.updateMany({
    where: { buyerId: userId, body: { not: null } },
    data: { body: null },
  });
  await clearOwnRepliesTx(tx, userId);
}

/**
 * The reviews they answered stay whole; a reply staff removed keeps the removal and when it was
 * written, and a report they made of a review keeps its dates without their words.
 */
async function clearOwnRepliesTx(tx: ReviewTx, userId: string): Promise<void> {
  await tx.expertReview.updateMany({
    where: {
      expertProfile: { userId },
      OR: [{ replyBody: { not: null } }, { repliedAt: { not: null } }],
    },
    data: { replyBody: null, repliedAt: null },
  });
  const theirProduct = { product: { expertProfile: { userId } } };
  await tx.digitalProductReview.updateMany({
    where: { ...theirProduct, replyRemovedAt: null, replyBody: { not: null } },
    data: { replyBody: null, repliedAt: null },
  });
  await tx.digitalProductReview.updateMany({
    where: {
      ...theirProduct,
      replyRemovedAt: { not: null },
      replyBody: { not: null },
    },
    data: { replyBody: null },
  });
  // The row's check pairs a reason with its report, so the words are replaced and the report stays.
  await tx.digitalProductReview.updateMany({
    where: { ...theirProduct, reportReason: { not: null } },
    data: { reportReason: ERASED_SUPPORT_TEXT },
  });
}
