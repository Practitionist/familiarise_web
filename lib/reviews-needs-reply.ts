import "server-only";

import type { Prisma } from "@prisma/client";

import prisma from "@/lib/prisma";

/** A live review with no live reply that the expert may still write. */
export const NEEDS_REPLY_WHERE = {
  OR: [
    { replyBody: null },
    { replyDeletedAt: { not: null }, replyRemovedBy: "AUTHOR" },
  ],
} satisfies Prisma.ExpertReviewWhereInput;

/** Live reviews of this expert still awaiting their reply. */
export function countReviewsNeedingReply(consultantProfileId: string) {
  return prisma.expertReview.count({
    where: {
      expertProfileId: consultantProfileId,
      deletedAt: null,
      ...NEEDS_REPLY_WHERE,
    },
  });
}
