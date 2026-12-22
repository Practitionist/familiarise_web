import {
  ORG_FILED_CASE_TITLE,
  canCorrespondOnCase,
  projectCaseForViewer,
  visibleCaseWhere,
} from "./case-access";
import prisma from "@/lib/prisma";
import type { OwnCaseRefund, OwnTicketCase } from "@/types/support-case";
import { caseKeyOf } from "./case-key";
import {
  REFUND_RETURNED_TO,
  fundingRailForIntent,
} from "@/lib/payments/funding-rail";
import { isPresenterAuthoredMessage } from "./case-message-actor";
import { ticketTopic } from "./case-topic";
import { TIMELINE_LIMIT, readPayment } from "./case-workspace";

/** The customer's half of `followUpPendingWhere()`: resolved, handled by a person, written to since, no staff answer yet. */
function followUpPending(c: {
  status: string;
  activeChannel: string;
  resolvedAt: Date | null;
  lastMessageAt: Date | null;
  awaitingUserSinceAt: Date | null;
}): boolean {
  return (
    c.status === "RESOLVED" &&
    c.activeChannel === "HUMAN" &&
    c.awaitingUserSinceAt === null &&
    !!c.resolvedAt &&
    !!c.lastMessageAt &&
    c.lastMessageAt > c.resolvedAt
  );
}

/**
 * The case's approved refunds that have a refund row: on its way while PENDING, returned once
 * SUCCEEDED (dated by the settle cascade's claim, else the row's last write), with where the
 * money went by funding rail. A failed or voided refund, or one not yet sent, shows nothing.
 */
async function readCaseRefunds(caseId: string): Promise<OwnCaseRefund[]> {
  const rows = await prisma.supportFinancialRecommendation.findMany({
    relationLoadStrategy: "join",
    where: {
      caseId,
      isApproved: true,
      voidedAt: null,
      refund: {
        is: { status: { in: ["PENDING", "SUCCEEDED"] }, deletedAt: null },
      },
    },
    orderBy: { createdAt: "asc" },
    select: {
      payment: { select: { paymentIntent: true } },
      refund: {
        select: {
          id: true,
          amountPaise: true,
          status: true,
          cascadedAt: true,
          updatedAt: true,
        },
      },
    },
  });
  return rows.flatMap(({ refund, payment }) => {
    if (!refund) return [];
    const settled = refund.status === "SUCCEEDED";
    return [
      {
        id: refund.id,
        amountPaise: refund.amountPaise,
        returnedTo:
          REFUND_RETURNED_TO[fundingRailForIntent(payment.paymentIntent)],
        state: settled ? ("REFUNDED" as const) : ("ON_ITS_WAY" as const),
        settledAt: settled
          ? (refund.cascadedAt ?? refund.updatedAt).toISOString()
          : null,
      },
    ];
  });
}

export async function readOwnSupportCase(
  caseId: string,
  userId: string,
): Promise<OwnTicketCase | null> {
  const visible = await visibleCaseWhere({ userId, role: "USER" });
  const c = await prisma.supportCase.findFirst({
    where: { AND: [{ id: caseId }, visible] },
    include: {
      organization: { select: { id: true, name: true } },
      subjects: true,
    },
  });
  if (!c) return null;
  const canReply = await canCorrespondOnCase(c, { userId, role: "USER" });
  if (!canReply && c.requesterUserId !== userId) return null;
  const redact =
    !canReply || projectCaseForViewer(c, userId, canReply).summaryOnly;
  const [payment, rows, refunds] = await Promise.all([
    redact
      ? null
      : readPayment(
          c.subjects.find((s) => s.subjectType === "PAYMENT")?.subjectId ??
            null,
        ),
    redact
      ? []
      : prisma.supportCaseMessage.findMany({
          where: { caseId: c.id, isInternal: false },
          orderBy: { seq: "asc" },
          take: -(TIMELINE_LIMIT + 1),
          include: { authorUser: { select: { name: true } } },
        }),
    redact ? [] : readCaseRefunds(c.id),
  ]);
  const messages = rows.slice(-TIMELINE_LIMIT);
  return {
    key: caseKeyOf({ kind: "case", id: c.id }),
    caseId: c.id,
    appointmentId: c.appointmentId,
    subject: redact ? ORG_FILED_CASE_TITLE : c.title,
    reference: c.referenceNumber,
    topic: ticketTopic(c),
    status: c.status,
    ackDueAt: c.ackDueAt?.toISOString() ?? null,
    firstReplyAt: c.firstAgentReplyAt?.toISOString() ?? null,
    // Only the person who can reply is told their follow-up is pending.
    followUpPending: !redact && followUpPending(c),
    resolvedAt: c.resolvedAt?.toISOString() ?? null,
    csatRating: redact ? null : c.csatRating,
    filedByOrganizationNotice: redact,
    canReply: !redact,
    createdAt: c.createdAt.toISOString(),
    // The customer view carries the payment without its funding rail.
    payment: payment && {
      id: payment.id,
      amountPaise: payment.amountPaise,
      currency: payment.currency,
      status: payment.status,
      createdAt: payment.createdAt,
    },
    organization: c.organization,
    timeline: messages.map((m) => ({
      id: m.id,
      seq: m.seq,
      author: m.sender,
      authorName: m.authorUser?.name ?? null,
      body: m.body,
      internal: false,
      actorKind: isPresenterAuthoredMessage(m.metadata)
        ? ("PRESENTER" as const)
        : undefined,
      at: m.createdAt.toISOString(),
    })),
    refunds,
    hasMore: rows.length > TIMELINE_LIMIT,
    nextBeforeSeq: messages[0]?.seq ?? null,
  };
}
