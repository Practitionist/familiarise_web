/** The public review list of an expert, newest first in keyset pages, and the counts its header shows. */
import type { Prisma } from "@prisma/client";
import type { PrismaLike } from "@/lib/prisma";
import {
  publicReviewSelect,
  sanitisePublicReviews,
} from "@/lib/data/review-public";
import {
  formatReviewCursor,
  reviewCursorSchema,
  type ReviewCursor,
} from "@/lib/data/review-cursor";
import {
  STAR_VALUES,
  type StarBreakdown,
  type StarValue,
} from "@/lib/reviews-display";
import type {
  TPublicConsultantReview,
  TReviewTrackPresence,
} from "@/types/review";

export const PUBLIC_REVIEWS_PAGE_SIZE = 20;

export interface PublicReviewsPage {
  reviews: TPublicConsultantReview[];
  /** Where the next page starts; null on the last page. */
  nextCursor: string | null;
}

const STARS: ReadonlySet<number> = new Set(STAR_VALUES);
const isStar = (rating: number): rating is StarValue => STARS.has(rating);

export interface ExpertReviewSummary {
  tracks: TReviewTrackPresence;
  breakdown: StarBreakdown;
}

function afterCursor(cursor: ReviewCursor): Prisma.ExpertReviewWhereInput {
  const at = new Date(cursor.ms);
  return {
    OR: [{ createdAt: { lt: at } }, { createdAt: at, id: { lt: cursor.id } }],
  };
}

/**
 * One page of live reviews matching `where`, newest first with the id as the
 * tie-break; `cursor` is the previous page's `nextCursor`. A removed review is never read.
 */
export async function readPublicReviewsPage(
  db: PrismaLike,
  where: Prisma.ExpertReviewWhereInput,
  cursor?: string | null,
): Promise<PublicReviewsPage> {
  const after = cursor ? reviewCursorSchema.parse(cursor) : null;
  const rows = await db.expertReview.findMany({
    relationLoadStrategy: "join",
    where: {
      AND: [where, { deletedAt: null }, ...(after ? [afterCursor(after)] : [])],
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: PUBLIC_REVIEWS_PAGE_SIZE + 1,
    select: publicReviewSelect,
  });
  const shown = rows.slice(0, PUBLIC_REVIEWS_PAGE_SIZE);
  const last = rows.length > shown.length ? shown.at(-1) : undefined;
  return {
    reviews: sanitisePublicReviews(shown),
    nextCursor: last ? formatReviewCursor(last) : null,
  };
}

/** Which tracks hold a live review, and the live reviews by stars, from one grouped read. */
export async function readExpertReviewSummary(
  db: PrismaLike,
  expertProfileId: string,
): Promise<ExpertReviewSummary> {
  const groups = await db.expertReview.groupBy({
    by: ["track", "rating"],
    where: { expertProfileId, deletedAt: null },
    _count: { _all: true },
  });
  const breakdown: StarBreakdown = { 5: 0, 4: 0, 3: 0, 2: 0, 1: 0 };
  const present = new Set(groups.map((g) => g.track));
  for (const group of groups) {
    if (isStar(group.rating)) breakdown[group.rating] += group._count._all;
  }
  return {
    tracks: {
      ONE_TO_ONE: present.has("ONE_TO_ONE"),
      GROUP: present.has("GROUP"),
    },
    breakdown,
  };
}
