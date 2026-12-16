import type { Db, Tx } from "@/lib/prisma";
import { ERASED_RECIPIENT_PREFIX } from "@/lib/email/erased-recipient";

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

/**
 * Erases the text of every review the person wrote, and of its past versions, and shows the
 * review as anonymous. The rating stays, so no expert's score moves.
 */
export async function anonymiseOwnReviewsTx(
  tx: Pick<Tx, "expertReview" | "expertReviewRevision">,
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
}
