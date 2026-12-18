import prisma, { type PrismaLike } from "@/lib/prisma";
import type { ReporterRelation } from "@/lib/moderation/review-relation-label";
import {
  countedLive,
  exclusionUnpublishesScore,
  planReviewsWhere,
  reviewPlan,
  scorableReviewSelect,
  type ScorableReview,
} from "@/lib/reviews";

export interface ReviewReportSignal {
  hasRefund: boolean;
  hasOpenTicket: boolean;
  hasDispute: boolean;
}

export interface ReviewReportContext {
  appointmentId: string;
  appointmentStatus: string;
  refundCount: number;
  latestRefundStatus: string | null;
  hasDispute: boolean;
  openSupportCount: number;
  signals: string[];
}

/** Batched booking context signals across review reports (constant 3 queries). */
export async function readReviewReportSignals(
  appointmentIds: string[],
): Promise<Record<string, ReviewReportSignal>> {
  const uniqueIds = [...new Set(appointmentIds.filter(Boolean))];
  if (uniqueIds.length === 0) return {};

  const [refundRows, openThreads, disputeRows] = await Promise.all([
    prisma.refund.findMany({
      where: {
        deletedAt: null,
        payment: { appointmentId: { in: uniqueIds } },
      },
      select: { payment: { select: { appointmentId: true } } },
    }),
    prisma.supportCase.findMany({
      where: {
        appointmentId: { in: uniqueIds },
        deletedAt: null,
        status: { notIn: ["RESOLVED", "CLOSED"] },
      },
      select: { appointmentId: true },
    }),
    prisma.dispute.findMany({
      where: {
        payment: { appointmentId: { in: uniqueIds } },
      },
      select: { payment: { select: { appointmentId: true } } },
    }),
  ]);

  const refundSet = new Set<string>();
  for (const row of refundRows) {
    if (row.payment.appointmentId) refundSet.add(row.payment.appointmentId);
  }

  const openTicketSet = new Set<string>(
    openThreads.flatMap((t) => (t.appointmentId ? [t.appointmentId] : [])),
  );

  const disputeSet = new Set<string>();
  for (const row of disputeRows) {
    if (row.payment.appointmentId) disputeSet.add(row.payment.appointmentId);
  }

  const out: Record<string, ReviewReportSignal> = {};
  for (const id of uniqueIds) {
    out[id] = {
      hasRefund: refundSet.has(id),
      hasOpenTicket: openTicketSet.has(id),
      hasDispute: disputeSet.has(id),
    };
  }
  return out;
}

/** Detailed non-judgmental booking and support context for a single review report. */
export async function readReviewReportContext(
  appointmentId: string,
): Promise<ReviewReportContext | null> {
  const appointment = await prisma.appointment.findUnique({
    relationLoadStrategy: "join",
    where: { id: appointmentId },
    select: {
      id: true,
      occurrences: {
        orderBy: { startsAt: "desc" },
        take: 1,
        select: { completionStatus: true },
      },
      expertReviews: {
        orderBy: { createdAt: "desc" },
        take: 1,
        select: { createdAt: true },
      },
      supportCases: {
        where: { deletedAt: null, status: { notIn: ["RESOLVED", "CLOSED"] } },
        select: { id: true },
      },
      payments: {
        select: {
          refunds: {
            where: { deletedAt: null },
            orderBy: { updatedAt: "desc" },
            select: { id: true, status: true, updatedAt: true },
          },
          disputes: {
            select: { id: true },
          },
        },
      },
    },
  });

  if (!appointment) return null;

  const refunds = appointment.payments
    .flatMap((p) => p.refunds)
    .toSorted((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());

  const refundCount = refunds.length;
  const latestRefund = refunds[0] ?? null;
  const latestRefundStatus = latestRefund?.status ?? null;
  const hasDispute = appointment.payments.some((p) => p.disputes.length > 0);
  const openSupportCount = appointment.supportCases.length;
  const signals: string[] = [];

  const latestReview = appointment.expertReviews[0];
  if (latestReview && latestRefund) {
    const elapsedDays = Math.max(
      0,
      Math.round(
        Math.abs(
          latestReview.createdAt.getTime() - latestRefund.updatedAt.getTime(),
        ) / 86_400_000,
      ),
    );
    signals.push(`Review posted within ${elapsedDays} days of refund decision`);
  }

  if (openSupportCount > 0) {
    signals.push("Open support case on this booking");
  }

  if (hasDispute) {
    signals.push("Payment dispute recorded on this booking");
  }

  return {
    appointmentId: appointment.id,
    appointmentStatus:
      appointment.occurrences[0]?.completionStatus ?? "UNSCHEDULED",
    refundCount,
    latestRefundStatus,
    hasDispute,
    openSupportCount,
    signals,
  };
}

/** Whether excluding this review would take the expert's score, or its webinar or class plan's score, below the publication gate. */
export async function readExclusionDropsBelowGate(
  reviewId: string,
): Promise<boolean> {
  const review = await prisma.expertReview.findUnique({
    relationLoadStrategy: "join",
    where: { id: reviewId },
    select: { ...scorableReviewSelect, expertProfileId: true },
  });
  if (!review) return false;
  const plan = reviewPlan(review);
  const live = await prisma.expertReview.findMany({
    relationLoadStrategy: "join",
    where: {
      deletedAt: null,
      OR: [
        { expertProfileId: review.expertProfileId },
        ...(plan ? [planReviewsWhere([plan])] : []),
      ],
    },
    select: { ...scorableReviewSelect, expertProfileId: true },
  });
  const counted = live.filter(countedLive);
  const samePlan = (r: ScorableReview) => {
    const other = reviewPlan(r);
    return other?.kind === plan?.kind && other?.id === plan?.id;
  };
  return (
    exclusionUnpublishesScore(
      counted.filter((r) => r.expertProfileId === review.expertProfileId),
      reviewId,
    ) ||
    (plan !== null &&
      exclusionUnpublishesScore(counted.filter(samePlan), reviewId))
  );
}

/** The reporter's relation to the expert a reported review is about: an accepted collaborator on their plans, or an active member of an organisation the expert is active in. */
export async function readReporterRelation(
  db: PrismaLike,
  reporterId: string,
  expertProfileId: string,
): Promise<ReporterRelation> {
  const expert = await db.expertProfile.findUnique({
    where: { id: expertProfileId },
    select: { userId: true },
  });
  if (expert?.userId === reporterId) return "REVIEWED_EXPERT";
  const [coPresenter, member] = await Promise.all([
    db.collaborator.findFirst({
      where: {
        status: "ACCEPTED",
        expertProfile: { userId: reporterId },
        OR: [
          { webinarPlan: { expertProfileId } },
          { classPlan: { expertProfileId } },
        ],
      },
      select: { id: true },
    }),
    db.orgMembership.findFirst({
      where: {
        userId: reporterId,
        status: "ACTIVE",
        organization: {
          orgMemberships: { some: { expertProfileId, status: "ACTIVE" } },
        },
      },
      select: { id: true },
    }),
  ]);
  if (coPresenter) return "CO_PRESENTER";
  return member ? "ORG_MEMBER" : "OTHER";
}

/** The reporter's relation to the expert a reported review is about: an accepted collaborator on their plans, or an active member of an organisation the expert is active in. */
export async function readReporterRelation(
  db: PrismaLike,
  reporterId: string,
  expertProfileId: string,
): Promise<ReporterRelation> {
  const expert = await db.expertProfile.findUnique({
    where: { id: expertProfileId },
    select: { userId: true },
  });
  if (expert?.userId === reporterId) return "REVIEWED_EXPERT";
  const [coPresenter, member] = await Promise.all([
    db.collaborator.findFirst({
      where: {
        status: "ACCEPTED",
        expertProfile: { userId: reporterId },
        OR: [
          { webinarPlan: { expertProfileId } },
          { classPlan: { expertProfileId } },
        ],
      },
      select: { id: true },
    }),
    db.orgMembership.findFirst({
      where: {
        userId: reporterId,
        status: "ACTIVE",
        organization: {
          orgMemberships: { some: { expertProfileId, status: "ACTIVE" } },
        },
      },
      select: { id: true },
    }),
  ]);
  if (coPresenter) return "CO_PRESENTER";
  return member ? "ORG_MEMBER" : "OTHER";
}
