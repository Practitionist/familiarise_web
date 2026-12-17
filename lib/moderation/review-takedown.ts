/** A staff takedown of a public review, and the notice its author receives in the same transaction. */
import type { Tx } from "@/lib/prisma";
import { recomputeConsultantRating } from "@/lib/reviews";
import { stageAccountModerationEmail } from "@/lib/email/senders/people";
import { stageBell } from "@/lib/novu/stage-bell";
import type { StagedTrigger } from "@/lib/novu/outbox";
import type { StagedEmailBundleEntry } from "@/lib/novu/stage-then-attempt";
import { NOVU_WORKFLOWS } from "@/lib/novu/workflows";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import { formatReportReference } from "./report-reference";

/** "Your review of Asha Rao": the words that tell the author which review a notice is about. */
export function reviewSubject(expertName: string | null | undefined): string {
  return expertName ? `Your review of ${expertName}` : "Your review";
}

export interface StagedNotices {
  bells: StagedTrigger[];
  emails: StagedEmailBundleEntry[];
}

/** The author's bell and service email for a removed review; both name the review and how to contest it. */
export async function stageReviewTakedownNotice(
  tx: Tx,
  args: {
    authorUserId: string;
    expertName: string | null;
    /** The statement of reasons: the ground, human review, and the appeal route. */
    reason: string;
    dedupeKey: string;
  },
): Promise<StagedNotices> {
  const what = reviewSubject(args.expertName);
  const bell = await stageBell(tx, {
    workflowId: NOVU_WORKFLOWS.CONTENT_REMOVED_NOTICE,
    recipients: [args.authorUserId],
    payload: { what, reason: args.reason, supportUrl: "/support" },
    dedupeKey: args.dedupeKey,
  });
  const rows = await stageAccountModerationEmail(tx, {
    userId: args.authorUserId,
    kind: "CONTENT_REMOVED",
    contentLabel: what,
    reason: args.reason,
    supportUrl: "/support",
  });
  return {
    bells: bell ? [bell] : [],
    emails: [{ rows, emailType: "CONTENT_REMOVED_NOTICE" }],
  };
}

/** A removal decided outside a report names no report ground; the reference is the decision's own. */
export function directRemovalStatement(actionId: string): string {
  return `Removed by our moderation team. A human moderator reviewed it; no automated decision was used. If you disagree with this decision, open a request from Support and quote ${formatReportReference(actionId)}.`;
}

/**
 * Takes a review down for staff: the removal CAS'd in the WHERE (it lands on an
 * author's withdrawal, never on an earlier takedown), the action row, the score
 * recompute and the author's notice, all on `tx`.
 */
export async function takeReviewDown(
  tx: Tx,
  args: { reviewId: string; actorUserId: string; reason: string },
) {
  const review = await tx.expertReview.findUnique({
    where: { id: args.reviewId },
    select: {
      expertProfileId: true,
      deletedAt: true,
      removedBy: true,
      learnerProfile: { select: { userId: true } },
      expertProfile: { select: { user: { select: { name: true } } } },
    },
  });
  if (!review) throw new OpsRefusal("NOT_FOUND", "Review not found", 404);

  const removed = await tx.expertReview.updateMany({
    where: {
      id: args.reviewId,
      OR: [{ deletedAt: null }, { removedBy: "AUTHOR" }],
    },
    data: { deletedAt: new Date(), removedBy: "MODERATION" },
  });
  if (removed.count === 0) {
    throw new OpsRefusal(
      "REVIEW_ALREADY_REMOVED",
      "This review was already removed",
    );
  }
  const action = await tx.moderationAction.create({
    data: {
      actionType: "REVIEW_REMOVED",
      reviewId: args.reviewId,
      takenById: args.actorUserId,
      notes: args.reason,
    },
    select: { id: true },
  });
  await recomputeConsultantRating(tx, review.expertProfileId);
  const notices = await stageReviewTakedownNotice(tx, {
    authorUserId: review.learnerProfile.userId,
    expertName: review.expertProfile.user.name,
    reason: directRemovalStatement(action.id),
    dedupeKey: `content-removed:${action.id}`,
  });
  return {
    expertProfileId: review.expertProfileId,
    before: {
      deletedAt: review.deletedAt?.toISOString() ?? null,
      removedBy: review.removedBy,
    },
    notices,
  };
}
