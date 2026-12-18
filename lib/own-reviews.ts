/** "My reviews": every review a learner wrote, with its state as they may see it. */
import type { PrismaLike } from "@/lib/prisma";
import { reportReasonLabel } from "@/lib/labels/report-reasons";
import {
  reviewEngagementSelect,
  reviewEngagementTag,
  type ReviewEngagementTag,
} from "@/lib/reviews-engagement";

export type OwnReviewStatus =
  "PUBLISHED" | "WITHDRAWN" | "REMOVED_BY_MODERATION";

export interface OwnReview {
  id: string;
  expert: { id: string; name: string | null };
  rating: number;
  reviewDescription: string | null;
  createdAt: Date;
  editedAt: Date | null;
  isAnonymous: boolean;
  /** The session the review was last written from; the edit form opens on it. */
  appointmentId: string | null;
  engagement: ReviewEngagementTag | null;
  notCounted: boolean;
  status: OwnReviewStatus;
  /** The report ground staff removed it under, when the removal came from a report. */
  removalReason: string | null;
  reply: { body: string; repliedAt: Date | null } | null;
}

const REMOVAL_ACTIONS = ["CONTENT_REMOVED", "REVIEW_REMOVED"] as const;

function statusOf(row: {
  deletedAt: Date | null;
  removedBy: string | null;
}): OwnReviewStatus {
  if (!row.deletedAt) return "PUBLISHED";
  return row.removedBy === "AUTHOR" ? "WITHDRAWN" : "REMOVED_BY_MODERATION";
}

/** The reviews of this learner profile, newest first; never another person's. */
export async function readOwnReviews(
  db: PrismaLike,
  learnerProfileId: string,
): Promise<OwnReview[]> {
  const rows = await db.expertReview.findMany({
    relationLoadStrategy: "join",
    where: { learnerProfileId },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: {
      ...reviewEngagementSelect,
      id: true,
      rating: true,
      reviewDescription: true,
      createdAt: true,
      editedAt: true,
      isAnonymous: true,
      excludedFromAggregateAt: true,
      deletedAt: true,
      removedBy: true,
      replyBody: true,
      repliedAt: true,
      replyDeletedAt: true,
      expertProfile: {
        select: { id: true, user: { select: { name: true } } },
      },
      moderationActions: {
        where: { actionType: { in: [...REMOVAL_ACTIONS] } },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: 1,
        select: { report: { select: { reason: true } } },
      },
    },
  });
  return rows.map((row) => {
    const status = statusOf(row);
    const ground = row.moderationActions[0]?.report?.reason;
    return {
      id: row.id,
      expert: { id: row.expertProfile.id, name: row.expertProfile.user.name },
      rating: row.rating,
      reviewDescription: row.reviewDescription,
      createdAt: row.createdAt,
      editedAt: row.editedAt,
      isAnonymous: row.isAnonymous,
      appointmentId: row.appointmentId,
      engagement: reviewEngagementTag(row),
      notCounted: row.excludedFromAggregateAt !== null,
      status,
      removalReason:
        status === "REMOVED_BY_MODERATION" && ground
          ? reportReasonLabel(ground)
          : null,
      reply:
        row.replyBody && !row.replyDeletedAt
          ? { body: row.replyBody, repliedAt: row.repliedAt }
          : null,
    };
  });
}
