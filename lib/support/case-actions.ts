import { asPersonRefunds } from "@/lib/payments/billing/paid-by-member";
import { moneyEffectRefusal } from "@/lib/maintenance-money-gate";
import { TYPED_CONFIRM_WORDS, needsTypedConfirm } from "@/lib/ui/typed-confirm";
import { CONDUCT_REMOVAL_CATEGORY } from "./case-topic";
import {
  Prisma,
  type RefundPurpose,
  type SupportCase,
  type SupportCaseDecision,
  type SupportCaseEventKind,
  type PlatformRole,
} from "@prisma/client";
import { z } from "zod";
import prisma, { type PrismaLike, type Tx } from "@/lib/prisma";
import { withSerializableRetry } from "@/lib/db/serializable-retry";
import {
  hasBackofficePermission,
  type BackofficeSurface,
} from "@/lib/auth/backoffice-permissions";
import { canCorrespondOnCase, caseCorrespondentIds } from "./case-access";
import { reverseAppealedModeration } from "./appeal-reversal";
import { purgeReviewSurfaces } from "@/lib/data/public-cache";
import {
  caseDecidedDetail,
  executePatchLifecycleTx,
  latestCaseDecisionTx,
} from "./case-service";
import { stageBell } from "@/lib/novu/stage-bell";
import { NOVU_WORKFLOWS, notificationScope } from "@/lib/novu/workflows";
import { decisionNoticeText, stageCaseNotice } from "./case-notice";
import { stageExternalRequesterEmail } from "./external-requester";
import { refundBookingPayment } from "@/lib/payments/operations/booking-refund";
import { RefundReplayExpiredError } from "@/lib/payments/operations/refund";
import { recordOpsAction } from "@/lib/backoffice/ops-action-log";
import {
  chargeOn,
  readCommittedRefunds,
  chargesWithMembers,
  refundCharges,
} from "@/lib/backoffice/session-refund-charges";
import { refundInFlightOr } from "@/lib/backoffice/refund-doors";
import {
  isDiscountFreeBooking,
  REFUND_DOOR_SELECT,
  refundDoorRefusal,
  type RefundDoorPayment,
  type RefundDoorRefusal,
} from "@/lib/backoffice/refund-eligibility";
import {
  CaseRefundReviewSchema,
  hasRefundablePreview,
  REFUNDABLE_PREVIEW_REQUIRED,
} from "@/schemas/support-refund-review";
import { CaseRefundRecommendSchema } from "@/schemas/support-refund-recommend";
import { WaiveChargeSchema } from "@/schemas/support-charge-waive";
import { CaseDecisionSchema } from "@/schemas/support-case-decision";
import { refundableBalancePaise } from "@/lib/payments/refundable-balance";
import { DISPUTE_INACTIVE_FOR_GATING } from "@/lib/payments/dispute-status";
import {
  fundingRailForIntent,
  type FundingRail,
} from "@/lib/payments/funding-rail";
import { creditStillUsedPaise } from "@/lib/payments/operations/credit-plan-return";
import { isUniqueViolation } from "@/lib/db/pg-errors";
import {
  assertBoundedRefund,
  type RefundCharge,
  SUPPORT_REFUND_SEND_GRACE_MS,
} from "./money-policy";
import { STAFF_REFUND_PER_PAYMENT_PAISE } from "./staff-refund-limits";
import { deliveringPartiesByAppointment } from "./evidence-parties";
import { bookingPaymentWhere, financialPaymentScope } from "./case-payment";
import { readCaseCharges, unpaidCaseCharge } from "./case-charges";
import { waiveMemberCharge } from "@/lib/payments/operations/waive-member-charge";
import {
  type MemberReturn,
  planPricing,
  sessionCountShares,
} from "@/lib/payments/billing/plan-payers-read";
import { refundTotalPaise } from "@/lib/backoffice/staff-refund-reservation";
import {
  planRefundBasis,
  removePlanSessions,
  takenOffByName,
  restorePlanSessions,
  type PlanSessionsChange,
} from "@/lib/booking/plan-refund";
import { refundPurposeProblem } from "@/lib/booking/refund-purpose-choice";
import {
  activeHolds,
  caseHoldEvents,
  holdPaymentForCase,
  payBehind,
  releaseCaseHoldRows,
} from "./case-holds";
import {
  conductRemovalDecidedTx,
  removalRejoinPathTx,
  removalCaseRefundsPaymentTx,
  removalRefundOutstandingTx,
  settleDecidedRemoval,
} from "./conduct-removal-case";
import {
  removalDecisionNotice,
  reviewedRemovalCaseId,
} from "./conduct-removal-state";

const id = z.string().min(1).max(128);
const reason = z.string().trim().min(1).max(10_000);
const base = z.object({
  clientActionId: id,
  expectedUpdatedAt: z.string().datetime(),
});
export const ApplyHoldSchema = base.extend({
  action: z.literal("APPLY_HOLD"),
  paymentId: id,
  reason,
});
export const ReleaseHoldSchema = base.extend({
  action: z.literal("RELEASE_HOLD"),
  holdId: id,
  reason,
});
export const VoidRecommendationSchema = base.extend({
  action: z.literal("VOID_RECOMMENDATION"),
  recommendationId: id,
  reason,
});
export const CaseActionSchema = z.discriminatedUnion("action", [
  base.extend({
    action: z.literal("REQUEST_EVIDENCE"),
    recipientUserId: id,
    prompt: reason,
    dueAt: z.string().datetime().optional(),
  }),
  base.extend({ action: z.literal("CANCEL_EVIDENCE"), requestId: id, reason }),
  CaseDecisionSchema,
  CaseRefundRecommendSchema,
  CaseRefundReviewSchema,
  VoidRecommendationSchema,
  ApplyHoldSchema,
  ReleaseHoldSchema,
  WaiveChargeSchema,
]);
/** The route's parse: an approval must carry the refundable balance it previewed. */
export const CaseActionRequestSchema = CaseActionSchema.superRefine(
  (body, ctx) => {
    if (body.action === "REVIEW_REFUND" && !hasRefundablePreview(body))
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["expectedRefundablePaise"],
        message: REFUNDABLE_PREVIEW_REQUIRED,
      });
  },
);
export type CaseAction = z.infer<typeof CaseActionSchema>;
export type CaseActor = {
  userId: string;
  role: PlatformRole | null;
  /** Re-authenticated within the step-up window; a decision that releases payout holds needs it. */
  freshSession?: boolean;
  /** The refund door's audit row that already reserves this approval against the STAFF rolling limit. */
  reservingOpsActionId?: string;
};

export class CaseActionError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 409,
    /** Extra fields for the response body, such as the decision in force. */
    readonly detail: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "CaseActionError";
  }
}

/** The ops-log action that marks an appeal decision as decided by the operator whose decision was appealed. */
export const SELF_REVIEW_ACTION = "support.appeal.self-review";

/** Whether the actor made the decision or moderation action this appeal is against. */
export async function reviewsOwnDecisionTx(
  db: Pick<Tx, "supportCaseDecision" | "moderationAction">,
  supportCase: {
    appealOfDecisionId: string | null;
    appealOfModerationActionId: string | null;
  },
  actorId: string,
): Promise<boolean> {
  const original = supportCase.appealOfDecisionId
    ? await db.supportCaseDecision.findUnique({
        where: { id: supportCase.appealOfDecisionId },
        select: { decidedById: true },
      })
    : null;
  const moderation = supportCase.appealOfModerationActionId
    ? await db.moderationAction.findUnique({
        where: { id: supportCase.appealOfModerationActionId },
        select: { takenById: true },
      })
    : null;
  return original?.decidedById === actorId || moderation?.takenById === actorId;
}

/** A typed audit row on the case timeline; `toValue` names the row it acted on. */
async function caseEvent(
  tx: Tx,
  caseId: string,
  actorId: string,
  kind: SupportCaseEventKind,
  toValue: string,
  note?: string,
) {
  await tx.supportCaseEvent.create({
    data: { caseId, actorId, kind, toValue, note, createdAt: new Date() },
  });
}

async function linkedPayment(tx: Tx, caseId: string, paymentId: string) {
  const supportCase = await tx.supportCase.findUniqueOrThrow({
    where: { id: caseId },
    select: {
      appointmentId: true,
      requesterUserId: true,
      ownershipScope: true,
      organizationId: true,
    },
  });
  const subject = await tx.supportCaseSubject.findFirst({
    where: { caseId, subjectType: "PAYMENT", subjectId: paymentId },
    select: { id: true },
  });
  const financialScope = financialPaymentScope(supportCase);
  // A payment is linked by a PAYMENT subject or by the case's own booking.
  const payment =
    subject || supportCase.appointmentId
      ? await tx.payment.findFirst({
          relationLoadStrategy: "join",
          where: {
            ...financialScope,
            id: paymentId,
            deletedAt: null,
            ...(!subject ? { appointmentId: supportCase.appointmentId } : {}),
          },
          select: { organizationId: true, ...REFUND_DOOR_SELECT },
        })
      : null;
  if (!payment)
    throw new CaseActionError(
      "PAYMENT_NOT_LINKED",
      "Choose a payment linked to this case.",
      404,
    );
  return asPersonRefunds(tx, payment);
}

type EvidenceRecipientDb = Pick<
  Tx,
  "appointment" | "expertProfile" | "orgMembership" | "user"
>;

/**
 * Current evidence parties per appointment: the delivering parties plus the
 * host organization's operators. Pure reads: pass `prisma` outside a
 * transaction, `tx` inside one.
 */
export async function evidenceRecipientsByAppointment(
  db: EvidenceRecipientDb,
  appointmentIds: readonly string[],
): Promise<Map<string, { id: string; name: string }[]>> {
  const result = new Map<string, { id: string; name: string }[]>();
  if (appointmentIds.length === 0) return result;
  const parties = await deliveringPartiesByAppointment(db, appointmentIds);
  const allHostIds = [
    ...new Set(
      [...parties.values()].flatMap((p) => [...p.hostOrganizationIds]),
    ),
  ];
  const operators = allHostIds.length
    ? await db.orgMembership.findMany({
        where: {
          organizationId: { in: allHostIds },
          status: "ACTIVE",
          role: { in: ["OWNER", "MAINTAINER", "MANAGER", "SUPPORT"] },
        },
        select: { organizationId: true, userId: true },
      })
    : [];
  const peopleByBooking = new Map(
    [...parties].map(([bookingId, booking]) => {
      const people = new Set(booking.deliveringIds);
      for (const m of operators)
        if (booking.hostOrganizationIds.has(m.organizationId))
          people.add(m.userId);
      return [bookingId, people] as const;
    }),
  );
  const everyone = [
    ...new Set([...peopleByBooking.values()].flatMap((p) => [...p])),
  ];
  const users = everyone.length
    ? await db.user.findMany({
        where: { id: { in: everyone }, banned: { not: true } },
        select: { id: true, name: true },
      })
    : [];
  for (const [bookingId, people] of peopleByBooking)
    result.set(
      bookingId,
      users.filter((user) => people.has(user.id)),
    );
  return result;
}

export async function evidenceRecipients(
  db: EvidenceRecipientDb,
  appointmentId: string | null,
) {
  if (!appointmentId) return [];
  const byAppointment = await evidenceRecipientsByAppointment(db, [
    appointmentId,
  ]);
  return byAppointment.get(appointmentId) ?? [];
}

const LIVE_REFUND_STATUSES = new Set(["PENDING", "SUCCEEDED"]);

/** A refund that moved money or is about to; FAILED and CANCELLED moved none. */
function isLiveRefund(refund: { status: string } | null): boolean {
  return refund !== null && LIVE_REFUND_STATUSES.has(refund.status);
}

type HoldSummary = {
  id: string;
  paymentId: string;
  reason: string;
  createdAt: Date;
  releasedAt: Date | null;
  /** Unpaid earnings this hold freezes now; 0 once released or when none were unpaid. */
  earningsHeld: number;
};

async function readCaseHolds(tx: Tx, caseId: string): Promise<HoldSummary[]> {
  const events = await caseHoldEvents(tx, [caseId]);
  const rows = await tx.earningsHold.findMany({
    where: { reason: "SUPPORT_CASE", sourceRef: caseId, releasedAt: null },
    select: {
      expertEarnings: { select: { paymentId: true } },
      organizationEarnings: { select: { paymentId: true } },
    },
  });
  const heldByPayment = new Map<string, number>();
  for (const row of rows) {
    const paymentId =
      row.expertEarnings?.paymentId ?? row.organizationEarnings?.paymentId;
    if (paymentId)
      heldByPayment.set(paymentId, (heldByPayment.get(paymentId) ?? 0) + 1);
  }
  const open = new Map<string, HoldSummary>();
  const holds: HoldSummary[] = [];
  for (const event of [...events].reverse()) {
    if (!event.toValue) continue;
    if (event.kind === "HOLD_APPLIED") {
      const hold: HoldSummary = {
        id: event.id,
        paymentId: event.toValue,
        reason: event.note ?? "",
        createdAt: event.createdAt,
        releasedAt: null,
        earningsHeld: 0,
      };
      open.set(event.toValue, hold);
      holds.push(hold);
    } else {
      const hold = open.get(event.toValue);
      if (hold) hold.releasedAt = event.createdAt;
      open.delete(event.toValue);
    }
  }
  for (const hold of open.values()) {
    const behind = await payBehind(tx, hold.paymentId);
    hold.earningsHeld = behind.reduce(
      (sum, id) => sum + (heldByPayment.get(id) ?? 0),
      0,
    );
  }
  return holds.reverse();
}

/**
 * The captured plan payment the case is about (the payment it names, else its
 * booking's) and how many sessions can still come off it; null when that
 * payment is no plan's or is outside the case's financial scope.
 */
async function casePlanRefund(
  supportCase: Pick<
    SupportCase,
    | "id"
    | "ownershipScope"
    | "requesterUserId"
    | "organizationId"
    | "appointmentId"
  >,
) {
  const subject = await prisma.supportCaseSubject.findFirst({
    where: { caseId: supportCase.id, subjectType: "PAYMENT" },
    orderBy: { id: "asc" },
    select: { subjectId: true },
  });
  const linked = subject
    ? {
        ...financialPaymentScope(supportCase),
        id: subject.subjectId,
        paymentStatus: "SUCCEEDED" as const,
        deletedAt: null,
      }
    : bookingPaymentWhere(supportCase);
  if (!linked) return null;
  const payment = await prisma.payment.findFirst({
    where: { AND: [linked, { appointment: { mentorshipId: { not: null } } }] },
    select: {
      id: true,
      amountPaise: true,
      organizationId: true,
      paymentIntent: true,
    },
  });
  if (!payment || payment.paymentIntent.startsWith("free_")) return null;
  const basis = await planRefundBasis(prisma, payment.id);
  if (!basis) return null;
  const quote = await prisma.$transaction((tx) =>
    quoteCaseRefund(tx, supportCase.id, { paymentId: payment.id }),
  );
  const refunded = await takenOffByName(
    prisma,
    payment.id,
    basis.voided.map((o) => o.id),
  );
  return {
    paymentId: payment.id,
    refundablePaise: quote.refundablePaise,
    shares: await prisma.$transaction((tx) =>
      sessionCountShares(tx, payment, basis),
    ),
    sessionsTotal: basis.sessionsTotal,
    sessionsRefunded: basis.sessionsRefunded,
    removable: basis.removable,
    voided: basis.voided.filter((o) => !refunded.has(o.id)),
  };
}

export async function readCaseResolution(caseId: string, actor: CaseActor) {
  const supportCase = await prisma.supportCase.findFirst({
    where: { id: caseId, deletedAt: null },
  });
  if (!supportCase || !(await canCorrespondOnCase(supportCase, actor)))
    return null;
  const staff = hasBackofficePermission(actor.role, "tickets.manage");
  const moneyRead = hasBackofficePermission(actor.role, "payments.read");
  const [decisions, recommendations, holds, requests, recipients] =
    await prisma.$transaction(async (tx) =>
      Promise.all([
        tx.supportCaseDecision.findMany({
          where: { caseId },
          orderBy: { createdAt: "asc" },
          select: {
            id: true,
            outcome: true,
            explanation: true,
            createdAt: true,
            appealUntil: true,
            supersedesDecisionId: true,
            ...(staff ? { privateRationale: true, decidedById: true } : {}),
          },
        }),
        moneyRead
          ? tx.supportFinancialRecommendation.findMany({
              where: { caseId },
              include: {
                refund: {
                  select: { id: true, status: true, amountPaise: true },
                },
              },
              orderBy: { createdAt: "desc" },
            })
          : [],
        moneyRead ? readCaseHolds(tx, caseId) : [],
        staff
          ? tx.supportCaseEvidenceRequest.findMany({
              where: { caseId },
              orderBy: { createdAt: "desc" },
            })
          : [],
        staff ? evidenceRecipients(tx, supportCase.appointmentId) : [],
      ]),
    );
  const selfReviews = staff
    ? await prisma.opsActionLog.findMany({
        where: {
          action: SELF_REVIEW_ACTION,
          targetKind: "SupportCaseDecision",
          targetId: { in: decisions.map((decision) => decision.id) },
        },
        select: { targetId: true, reason: true },
      })
    : [];
  const selfReviewReasons = new Map(
    selfReviews.map((row) => [row.targetId, row.reason]),
  );
  const isAppeal = Boolean(
    supportCase.appealOfDecisionId || supportCase.appealOfModerationActionId,
  );
  return {
    /** Staff read a self-reviewed decision's reason; it is null on every other decision. */
    decisions: decisions.map((decision) => ({
      ...decision,
      ...(staff
        ? { selfReviewReason: selfReviewReasons.get(decision.id) ?? null }
        : {}),
    })),
    recommendations,
    holds,
    evidenceRequests: requests,
    recipients,
    canManage: staff,
    canExecuteMoney: hasBackofficePermission(
      actor.role,
      "supportRefunds.executeBounded",
    ),
    canManageHolds: hasBackofficePermission(actor.role, "supportHolds.manage"),
    canVoidRecommendations: hasBackofficePermission(
      actor.role,
      "refunds.manage",
    ),
    /** Per-payment cumulative refund ceiling for this operator; null is unbounded. */
    refundLimitPaise:
      actor.role === "ADMIN" ? null : STAFF_REFUND_PER_PAYMENT_PAISE,
    planRefund: moneyRead ? await casePlanRefund(supportCase) : null,
    /** A member's extra charges on the case's booking: still asked, or waived by our team. */
    memberCharges: moneyRead ? await readCaseCharges(prisma, supportCase) : [],
    ownershipScope: supportCase.ownershipScope,
    updatedAt: supportCase.updatedAt,
    caseKind: supportCase.caseKind,
    isAppeal,
    /** The viewer made the decision under appeal, so deciding it needs a self-review reason. */
    selfReviewRequired:
      staff &&
      isAppeal &&
      (await reviewsOwnDecisionTx(prisma, supportCase, actor.userId)),
    /** A host's conduct removal is upheld or overturned, like an appeal. */
    reviewsRemoval: supportCase.category === CONDUCT_REMOVAL_CATEGORY,
    legalHoldAt: staff ? supportCase.legalHoldAt : null,
    /** Supersede and legal hold are admin-only. */
    isAdmin: actor.role === "ADMIN",
  };
}

/** The refund door's refusals in the preview's words, completed by "This refund can't be sent. …". */
const DOOR_BLOCK_REASON: Record<RefundDoorRefusal["code"], string> = {
  PAYMENT_NOT_SUCCEEDED: "Payment is not captured",
  PRICE_FREE_PAYMENT:
    "This seat was free, so nothing was paid and there is nothing to refund",
  MEMBER_NOT_PAID: "The learner has not paid for this booking yet",
  ALREADY_FULLY_REFUNDED: "Nothing is left to refund on this payment",
  REFUND_BLOCKED_BY_DISPUTE: "A gateway chargeback is active",
};

const INACTIVE_DISPUTE_STATUSES: ReadonlySet<string> = new Set(
  DISPUTE_INACTIVE_FOR_GATING,
);

/** What stops Support refunding a payment: the refund door's refusal, then a live chargeback, which Support waits out on every rail. */
function supportRefundBlocker(
  payment: RefundDoorPayment,
): { code: string; message: string; reason: string } | null {
  const refusal = refundDoorRefusal(payment);
  if (refusal) return { ...refusal, reason: DOOR_BLOCK_REASON[refusal.code] };
  if (
    payment.disputes.some(
      (dispute) => !INACTIVE_DISPUTE_STATUSES.has(dispute.status),
    )
  )
    return {
      code: "REFUND_BLOCKED_BY_DISPUTE",
      message:
        "This payment has an active chargeback. Wait for its outcome before recommending a refund.",
      reason: DOOR_BLOCK_REASON.REFUND_BLOCKED_BY_DISPUTE,
    };
  return null;
}

/** The preview's line for a 100% discount booking, which an approval ends at ₹0. */
const DISCOUNT_FREE_NOTE =
  "This booking was free with a discount code; ending it returns no money but reverses the expert's earnings.";

/** A removal case never refunds the order of a sale made after its removal. */
const AFTER_REMOVAL_BLOCK = {
  code: "PAYMENT_AFTER_REMOVAL",
  reason:
    "This payment now carries an order bought after the removal this case reviews; the case for any later removal refunds it",
};

const caseScope = (db: Pick<Tx, "supportCase">, caseId: string) =>
  db.supportCase.findUniqueOrThrow({
    where: { id: caseId },
    select: { id: true, category: true, appealOfDecisionId: true },
  });

/** Refuses a removal case's refund of a payment whose order was bought after its removal. */
async function assertRemovalOrder(
  db: PrismaLike,
  caseId: string,
  paymentId: string,
) {
  if (
    !(await removalCaseRefundsPaymentTx(
      db,
      await caseScope(db, caseId),
      paymentId,
    ))
  )
    throw new CaseActionError(
      AFTER_REMOVAL_BLOCK.code,
      `${AFTER_REMOVAL_BLOCK.reason}.`,
    );
}

/**
 * What a recommendation may still refund: the payment's refundable balance
 * less other approved support remedies on it that have no live refund yet,
 * plus what other refunds and remedies already committed on the payment and
 * any blocker.
 */
export async function quoteCaseRefund(
  tx: Tx,
  caseId: string,
  /** No id: a quote for a remedy not yet recommended, so none is left out. */
  recommendation: {
    id?: string;
    paymentId: string;
    amountPaise?: number | bigint;
    purpose?: RefundPurpose | null;
    sessionsRemoved?: number | null;
    isApproved?: boolean | null;
  },
) {
  const payment = await linkedPayment(tx, caseId, recommendation.paymentId);
  // A refund that is not goodwill pays what the payment owes first, so that part is not added again.
  const [{ priorPaise: committedPaise }, ...memberCharges] =
    await caseRefundCharges(tx, payment, recommendation);
  const others = await tx.supportFinancialRecommendation.findMany({
    where: {
      paymentId: recommendation.paymentId,
      isApproved: true,
      ...(recommendation.id ? { id: { not: recommendation.id } } : {}),
    },
    select: { amountPaise: true, refund: { select: { status: true } } },
  });
  const unrefundedPaise = others
    .filter((other) => !isLiveRefund(other.refund))
    .reduce((sum, other) => sum + Number(other.amountPaise), 0);
  let blocked: { code: string; reason: string } | null = null;
  const blocker = supportRefundBlocker(payment);
  if (
    !(await removalCaseRefundsPaymentTx(
      tx,
      await caseScope(tx, caseId),
      payment.id,
    ))
  )
    blocked = AFTER_REMOVAL_BLOCK;
  else if (blocker) blocked = { code: blocker.code, reason: blocker.reason };
  return {
    refundablePaise: Math.max(
      0,
      refundableBalancePaise(Number(payment.amountPaise), payment) -
        unrefundedPaise,
    ),
    committedPaise,
    /** What it also gives back on a member's own payments for sessions past the limit. */
    memberCharges,
    rail: fundingRailForIntent(payment.paymentIntent),
    blocked,
    note:
      !blocked && isDiscountFreeBooking(payment) ? DISCOUNT_FREE_NOTE : null,
  };
}

/** What a remedy gives back in cash, on its booking's payment first and then on each payment of a member's beside it. */
async function caseRefundCharges(
  tx: Tx,
  payment: { id: string; amountPaise: number; organizationId: string | null },
  recommendation: Parameters<typeof quoteCaseRefund>[2],
): Promise<RefundCharge[]> {
  const { sessionsRemoved, isApproved, purpose } = recommendation;
  const on = await readCommittedRefunds(tx, payment.id, {
    excludeRecommendationId: recommendation.id,
  });
  const newPaise = Number(recommendation.amountPaise ?? 0);
  const isGoodwill = purpose === "GOODWILL";
  const pays = isGoodwill ? "none" : "owed";
  // The money is the member's, so their payment carries the limit.
  const memberPaymentId = on.paidByMember?.paymentId;
  if (memberPaymentId) {
    const [, ...members] = await chargesWithMembers(
      tx,
      { paymentId: payment.id, newPaise, pays },
      on,
      [{ paymentId: memberPaymentId, paise: newPaise }],
    );
    return members;
  }
  if (!payment.organizationId || newPaise <= 0) {
    return [chargeOn(payment.id, on, newPaise, pays)];
  }
  let member: MemberReturn[] = [];
  if (sessionsRemoved) {
    const pricing = await planPricing(tx, payment);
    // An approval took its sessions off the plan already, so a retry returns what is off it now.
    member = await pricing.memberOnceOff(isApproved ? 0 : sessionsRemoved);
  }
  return refundCharges(
    tx,
    { paymentId: payment.id, newPaise, pays },
    { on, isGoodwill, member },
  );
}

/**
 * What a remedy moves for the staff limits: its cash amount, or on a
 * credit-funded payment the referral credit it restores.
 */
async function remedyValuePaise(
  db: Pick<Tx, "referralCreditUsage">,
  rail: FundingRail,
  recommendation: { paymentId: string; amountPaise: number | bigint },
): Promise<number> {
  return rail === "CREDITS"
    ? creditStillUsedPaise(db, recommendation.paymentId)
    : Number(recommendation.amountPaise);
}

/** What a claimed approval sends: to its booking's payer, and to a member beside it. */
export interface AcceptedRefund {
  paise: number;
  memberPaise: number;
}
const NOTHING_SENT: AcceptedRefund = { paise: 0, memberPaise: 0 };

const previewChanged = () =>
  new CaseActionError(
    "PREVIEW_CHANGED",
    "Refresh the refund preview before approving.",
  );

/**
 * The checks an approval or a retry must pass before any money moves, in the transaction that
 * claims the send: a cash amount at or above the typed-confirm line needs REFUND here, whatever the precheck saw.
 */
async function assertRefundExecutable(
  tx: Tx,
  caseId: string,
  actor: CaseActor,
  recommendation: {
    id: string;
    paymentId: string;
    amountPaise: number | bigint;
    purpose: RefundPurpose | null;
    sessionsRemoved: number | null;
    isApproved: boolean | null;
    proposedById: string;
  },
  input: {
    expectedRefundablePaise?: number;
    expectedMemberPaise?: number;
    confirm?: string;
  },
): Promise<AcceptedRefund> {
  const { expectedRefundablePaise, expectedMemberPaise = 0 } = input;
  const quote = await quoteCaseRefund(tx, caseId, recommendation);
  if (quote.blocked)
    throw new CaseActionError(quote.blocked.code, `${quote.blocked.reason}.`);
  const memberPaise = refundTotalPaise(quote.memberCharges);
  if (
    expectedRefundablePaise !== quote.refundablePaise ||
    expectedMemberPaise !== memberPaise
  )
    throw previewChanged();
  const amountPaise = Number(recommendation.amountPaise);
  if (amountPaise > quote.refundablePaise)
    throw new CaseActionError(
      "AMOUNT_EXCEEDS_REFUNDABLE",
      "The recommendation exceeds the refundable balance.",
    );
  if (
    needsTypedConfirm(amountPaise) &&
    input.confirm !== TYPED_CONFIRM_WORDS.refund
  )
    throw new CaseActionError(
      "CONFIRM_WORD_REQUIRED",
      `Type ${TYPED_CONFIRM_WORDS.refund} to confirm.`,
      400,
    );
  const paise = await remedyValuePaise(tx, quote.rail, recommendation);
  await assertBoundedRefund(tx, actor, [
    {
      paymentId: recommendation.paymentId,
      newPaise: paise,
      priorPaise: quote.committedPaise,
    },
    ...quote.memberCharges,
  ]);
  return { paise, memberPaise };
}

/**
 * The refund door's precheck and reservation: an unknown or already decided recommendation,
 * a blocked payment or a staff limit refuses here; otherwise the paise an approval would move (0 for none), and what
 * it gives a member back beside them.
 */
export async function assertCaseRefundReviewable(
  tx: Tx,
  caseId: string,
  actor: CaseActor,
  input: { recommendationId: string; approve: boolean },
): Promise<AcceptedRefund> {
  const recommendation = await tx.supportFinancialRecommendation.findFirst({
    where: { id: input.recommendationId, caseId },
    include: { refund: { select: { status: true } } },
  });
  if (!recommendation)
    throw new CaseActionError("NOT_FOUND", "Recommendation not found.", 404);
  if (
    recommendation.decidedAt &&
    (recommendation.isApproved !== input.approve || recommendation.voidedAt)
  )
    throw new CaseActionError(
      "ALREADY_DECIDED",
      "This recommendation already has a decision.",
    );
  if (!input.approve || isLiveRefund(recommendation.refund)) {
    return NOTHING_SENT;
  }
  const quote = await quoteCaseRefund(tx, caseId, recommendation);
  if (quote.blocked)
    throw new CaseActionError(quote.blocked.code, `${quote.blocked.reason}.`);
  const newPaise = await remedyValuePaise(tx, quote.rail, recommendation);
  await assertBoundedRefund(tx, actor, [
    {
      paymentId: recommendation.paymentId,
      newPaise,
      priorPaise: quote.committedPaise,
    },
    ...quote.memberCharges,
  ]);
  return {
    paise: newPaise,
    memberPaise: refundTotalPaise(quote.memberCharges),
  };
}

type ActionInput<Action extends CaseAction["action"]> = Extract<
  CaseAction,
  { action: Action }
>;

function idempotencyKeyReused() {
  return new CaseActionError(
    "IDEMPOTENCY_KEY_REUSED",
    "This action was already submitted with different details.",
  );
}

const sameIds = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((id) => b.includes(id));

/**
 * The stored row for a retried action. The same `clientActionId` with other
 * details, another actor or another action kind is refused, never replayed.
 */
async function replayCaseActionTx(
  tx: Tx,
  caseId: string,
  actor: CaseActor,
  input: CaseAction,
) {
  if (
    input.action !== "REQUEST_EVIDENCE" &&
    input.action !== "RECOMMEND_REFUND" &&
    input.action !== "DECIDE"
  )
    return null;
  const where = {
    caseId_clientActionId: { caseId, clientActionId: input.clientActionId },
  };
  const evidence = await tx.supportCaseEvidenceRequest.findUnique({ where });
  const recommendation = await tx.supportFinancialRecommendation.findUnique({
    where,
  });
  const decision = await tx.supportCaseDecision.findUnique({ where });
  if (!evidence && !recommendation && !decision) return null;
  if (input.action === "REQUEST_EVIDENCE") {
    if (
      evidence?.recipientUserId !== input.recipientUserId ||
      evidence.prompt !== input.prompt ||
      evidence.requestedById !== actor.userId
    )
      throw idempotencyKeyReused();
    return evidence;
  }
  if (input.action === "RECOMMEND_REFUND") {
    if (
      recommendation?.paymentId !== input.paymentId ||
      Number(recommendation.amountPaise) !== input.amountPaise ||
      recommendation.reason !== input.reason ||
      recommendation.releasesSeat !== input.releasesSeat ||
      recommendation.sessionsRemoved !== (input.sessions ?? null) ||
      recommendation.purpose !== (input.purpose ?? null) ||
      !sameIds(
        recommendation.coveredOccurrenceIds,
        input.coveredOccurrenceIds ?? [],
      ) ||
      recommendation.proposedById !== actor.userId
    )
      throw idempotencyKeyReused();
    return recommendation;
  }
  if (
    decision?.outcome !== input.outcome ||
    decision.explanation !== input.explanation ||
    decision.privateRationale !== (input.privateRationale ?? null) ||
    decision.supersedesDecisionId !== (input.supersedesDecisionId ?? null) ||
    decision.decidedById !== actor.userId
  )
    throw idempotencyKeyReused();
  // A self-reviewed decision replays only for the reason it was recorded with.
  const selfReview = await tx.opsActionLog.findFirst({
    where: {
      action: SELF_REVIEW_ACTION,
      targetKind: "SupportCaseDecision",
      targetId: decision.id,
    },
    select: { reason: true },
  });
  if (selfReview && selfReview.reason !== input.selfReviewReason)
    throw idempotencyKeyReused();
  return decision;
}

/** A removed learner hears of the decision on their removal whatever their switches say; null for any other case. */
async function removalNoticeFor(
  tx: Tx,
  supportCase: SupportCase,
  outcome: SupportCaseDecision["outcome"],
) {
  if (outcome !== "OVERTURNED" && outcome !== "UPHELD") return null;
  if (!(await reviewedRemovalCaseId(tx, supportCase))) return null;
  if (outcome === "UPHELD") return removalDecisionNotice(outcome);
  return removalDecisionNotice(
    outcome,
    await removalRejoinPathTx(tx, supportCase),
  );
}

async function stageDecisionNotificationsTx(
  tx: Tx,
  supportCase: SupportCase,
  decision: SupportCaseDecision,
  selfReview: boolean,
) {
  const caseId = supportCase.id;
  if (supportCase.externalRequesterEmail) {
    await stageExternalRequesterEmail(
      {
        caseId,
        reference: supportCase.referenceNumber,
        to: supportCase.externalRequesterEmail,
        subject: `Support decision — ${supportCase.referenceNumber}`,
        text: `Reference: ${supportCase.referenceNumber}\n\n${decisionNoticeText(decision.explanation, selfReview)}`,
        emailType: "SUPPORT_TICKET_UPDATE",
        entityRef: `decision:${decision.id}`,
      },
      tx,
    );
  } else {
    const removal = await removalNoticeFor(tx, supportCase, decision.outcome);
    await stageCaseNotice(
      tx,
      supportCase,
      await caseCorrespondentIds(supportCase, tx),
      decisionNoticeText(removal?.message ?? "A decision is ready", selfReview),
      `decision:${decision.id}`,
      removal?.required,
    );
  }
  const affectedRequests = await tx.supportCaseEvidenceRequest.findMany({
    where: { caseId, cancelledAt: null },
    distinct: ["recipientUserId"],
    select: { id: true, recipientUserId: true },
  });
  // Stage outbox rows sequentially on this transaction's single connection.
  for (const request of affectedRequests) {
    await stageBell(tx, {
      workflowId: NOVU_WORKFLOWS.SUPPORT_TICKET_UPDATE,
      recipients: [request.recipientUserId],
      dedupeKey: `decision:${decision.id}:${request.recipientUserId}`,
      entityRef: `decision:${decision.id}`,
      payload: {
        ticketId: request.id,
        ticketTitle: "Platform decision",
        status: decisionNoticeText("A decision is ready", selfReview),
        dashboardUrl: `/dashboard/evidence/${request.id}`,
        ...notificationScope(null),
      },
    });
  }
}

/** A refund outcome must match the money: approved needs a live refund, declined none approved. */
async function assertDecisionMatchesMoney(
  tx: Tx,
  caseId: string,
  outcome: ActionInput<"DECIDE">["outcome"],
) {
  if (outcome === "REFUND_APPROVED") {
    const live = await tx.supportFinancialRecommendation.findFirst({
      where: {
        caseId,
        isApproved: true,
        refund: { status: { in: ["PENDING", "SUCCEEDED"] } },
      },
      select: { id: true },
    });
    if (!live)
      throw new CaseActionError(
        "REFUND_NOT_LIVE",
        "Record a refund approval once an approved refund is pending or sent.",
      );
  }
  if (outcome === "REFUND_DECLINED") {
    const approved = await tx.supportFinancialRecommendation.findFirst({
      where: { caseId, isApproved: true },
      select: { id: true },
    });
    if (approved)
      throw new CaseActionError(
        "REFUND_APPROVED_EXISTS",
        "This case has an approved refund. Void it before recording a decline.",
      );
  }
}

/**
 * An overturned removal is refunded first: a first decision through the recommendation and its
 * bounded review, an admin's correction of a decided case through the admin Refunds door.
 */
async function assertRemovalRefundedFirst(
  tx: Tx,
  supportCase: SupportCase,
  outcome: ActionInput<"DECIDE">["outcome"],
  correcting: boolean,
) {
  if (outcome !== "OVERTURNED") return;
  const outstanding = await removalRefundOutstandingTx(tx, supportCase);
  if (!outstanding) return;
  const { owed, paymentId } = outstanding;
  const what =
    owed === "credits"
      ? "Restore this seat's credits"
      : `Refund the ₹${(owed / 100).toFixed(2)} still unrefunded on this seat`;
  throw new CaseActionError(
    "REFUND_FIRST",
    correcting
      ? `${what} first with Issue refund on payment ${paymentId} (/dashboard/admin/payments/${paymentId}?refund=1, the admin Refunds door), then come back and record the overturn.`
      : `${what} first: recommend it and have it approved (an admin approves above your limit), then record the overturn.`,
    409,
    { paymentId },
  );
}

/** Deciding releases the case's payout holds, so every recommendation must be reviewed or voided first. */
async function assertNoOpenRecommendation(tx: Tx, caseId: string) {
  const open = await tx.supportFinancialRecommendation.findFirst({
    where: { caseId, decidedAt: null, voidedAt: null },
    select: { id: true },
  });
  if (open)
    throw new CaseActionError(
      "RECOMMENDATION_OPEN",
      "This case has a refund recommendation awaiting review. Review or void it before recording a decision.",
    );
}

/** A decision released the case's holds; only a failed refund under REFUND_APPROVED may still be retried. */
async function assertUndecidedForApproval(
  tx: Tx,
  caseId: string,
  retry: boolean,
) {
  const decision = await latestCaseDecisionTx(tx, caseId);
  if (!decision || (retry && decision.outcome === "REFUND_APPROVED")) return;
  throw new CaseActionError(
    "CASE_ALREADY_DECIDED",
    "This case already has a decision, so its refund recommendations can only be declined.",
    409,
    caseDecidedDetail(decision),
  );
}

const APPEAL_OUTCOMES: ReadonlySet<string> = new Set(["UPHELD", "OVERTURNED"]);

/** Problems are resolved, not decided; appeals and conduct removals are upheld or overturned; incidents get a remedy outcome. */
function assertDecisionFitsCase(
  supportCase: SupportCase,
  outcome: ActionInput<"DECIDE">["outcome"],
) {
  if (supportCase.caseKind === "PROBLEM")
    throw new CaseActionError(
      "DECISION_NOT_ALLOWED",
      "A problem record is resolved, not decided. Record decisions on its linked incidents.",
      400,
    );
  if (supportCase.status === "CLOSED")
    throw new CaseActionError(
      "CASE_CLOSED",
      "This case is closed, so a decision can no longer be recorded.",
    );
  const appeal = Boolean(
    supportCase.appealOfDecisionId || supportCase.appealOfModerationActionId,
  );
  const removal = supportCase.category === CONDUCT_REMOVAL_CATEGORY;
  if ((appeal || removal) !== APPEAL_OUTCOMES.has(outcome))
    throw new CaseActionError(
      "OUTCOME_NOT_ALLOWED",
      appeal || removal
        ? "An appeal or a conduct removal is decided as upheld or overturned."
        : "Upheld and overturned apply only to appeals and conduct removals.",
      400,
    );
}

async function reverseModerationIfOverturned(
  tx: Tx,
  supportCase: SupportCase,
  actor: CaseActor,
  input: ActionInput<"DECIDE">,
): Promise<string | undefined> {
  if (input.outcome !== "OVERTURNED" || !supportCase.appealOfModerationActionId)
    return undefined;
  const reversal = await reverseAppealedModeration(
    tx,
    supportCase.appealOfModerationActionId,
    actor,
    input.explanation,
  );
  if (!reversal.ok)
    throw new CaseActionError("COMPENSATING_ACTION_REQUIRED", reversal.error);
  return reversal.expertProfileId;
}

/**
 * The reason an operator gives for deciding an appeal of their own decision or
 * moderation action; null for anyone else, who decides with no reason.
 */
async function selfReviewReasonTx(
  tx: Tx,
  supportCase: SupportCase,
  actor: CaseActor,
  input: ActionInput<"DECIDE">,
): Promise<string | null> {
  if (
    !supportCase.appealOfDecisionId &&
    !supportCase.appealOfModerationActionId
  )
    return null;
  if (!(await reviewsOwnDecisionTx(tx, supportCase, actor.userId))) return null;
  if (!input.selfReviewReason)
    throw new CaseActionError(
      "SELF_REVIEW_REASON_REQUIRED",
      "You made the decision under appeal. Say why you are reviewing it yourself; the appellant is told it was reviewed by the same officer.",
      403,
    );
  return input.selfReviewReason;
}

/** The self-review's audit row, on the decision it marks, in the decision's transaction. */
async function recordSelfReviewTx(
  tx: Tx,
  supportCase: SupportCase,
  actor: CaseActor,
  decision: SupportCaseDecision,
  reason: string,
) {
  await recordOpsAction(tx, {
    actorUserId: actor.userId,
    actorRole: actor.role ?? "UNKNOWN",
    surface: "tickets.manage",
    action: SELF_REVIEW_ACTION,
    targetKind: "SupportCaseDecision",
    targetId: decision.id,
    reason,
    after: {
      caseId: supportCase.id,
      appealOfDecisionId: supportCase.appealOfDecisionId,
      appealOfModerationActionId: supportCase.appealOfModerationActionId,
      outcome: decision.outcome,
    },
    correlationId: `support-case:${supportCase.id}`,
  });
}

async function recordCaseDecisionTx(
  tx: Tx,
  supportCase: SupportCase,
  actor: CaseActor,
  input: ActionInput<"DECIDE">,
) {
  const caseId = supportCase.id;
  assertDecisionFitsCase(supportCase, input.outcome);
  const selfReviewReason = await selfReviewReasonTx(
    tx,
    supportCase,
    actor,
    input,
  );
  const latest = await latestCaseDecisionTx(tx, caseId);
  if (input.supersedesDecisionId)
    return supersedeDecisionTx(
      tx,
      supportCase,
      actor,
      input,
      latest,
      selfReviewReason,
    );
  if (latest)
    throw new CaseActionError(
      "CASE_ALREADY_DECIDED",
      "This case already has a decision. An admin can supersede it while its appeal window is open.",
      409,
      caseDecidedDetail(latest),
    );
  await assertDecisionMatchesMoney(tx, caseId, input.outcome);
  await assertRemovalRefundedFirst(tx, supportCase, input.outcome, false);
  await assertNoOpenRecommendation(tx, caseId);
  const restoredExpertProfileId = await reverseModerationIfOverturned(
    tx,
    supportCase,
    actor,
    input,
  );
  // Written before the move, so an appeal's move to RESOLVED sees its decision in this transaction.
  const decision = await tx.supportCaseDecision.create({
    data: {
      caseId,
      decidedById: actor.userId,
      clientActionId: input.clientActionId,
      outcome: input.outcome,
      explanation: input.explanation,
      privateRationale: input.privateRationale,
      appealUntil: new Date(Date.now() + 7 * 86_400_000),
    },
  });
  const moved = await executePatchLifecycleTx(
    tx,
    {
      caseId,
      actorId: actor.userId,
      expectedUpdatedAt: input.expectedUpdatedAt,
      status: "RESOLVED",
    },
    new Date(),
    { actorRole: actor.role ?? "UNKNOWN", freshSession: !!actor.freshSession },
  );
  if (!moved.ok)
    throw new CaseActionError(moved.code, moved.error, moved.status);
  await caseEvent(
    tx,
    caseId,
    actor.userId,
    "DECISION_RECORDED",
    decision.id,
    input.outcome,
  );
  if (selfReviewReason)
    await recordSelfReviewTx(
      tx,
      supportCase,
      actor,
      decision,
      selfReviewReason,
    );
  await stageDecisionNotificationsTx(
    tx,
    supportCase,
    decision,
    selfReviewReason !== null,
  );
  await conductRemovalDecidedTx(tx, supportCase, input.outcome, actor.userId);
  return { ...decision, restoredExpertProfileId };
}

/** A correction may not orphan what the decision in force already did: a reversed moderation action or a live refund. */
async function assertSupersedeKeepsEffects(
  tx: Tx,
  supportCase: SupportCase,
  latest: SupportCaseDecision,
  outcome: ActionInput<"DECIDE">["outcome"],
) {
  // Reinstating a reversed moderation action is not automated.
  if (
    latest.outcome === "OVERTURNED" &&
    outcome !== "OVERTURNED" &&
    supportCase.appealOfModerationActionId
  )
    throw new CaseActionError(
      "COMPENSATING_ACTION_REQUIRED",
      "The moderation action was already reversed. Reinstate it from moderation first.",
    );
  // An overturned removal was refunded and unblocked; upholding it again cannot undo either.
  if (
    latest.outcome === "OVERTURNED" &&
    outcome !== "OVERTURNED" &&
    (await reviewedRemovalCaseId(tx, supportCase))
  )
    throw new CaseActionError(
      "COMPENSATING_ACTION_REQUIRED",
      "The removal was overturned: its seat was refunded and its call block lifted. It cannot be upheld again.",
    );
  if (latest.outcome !== "REFUND_APPROVED" || outcome === "REFUND_APPROVED")
    return;
  const live = await tx.supportFinancialRecommendation.findFirst({
    where: {
      caseId: supportCase.id,
      isApproved: true,
      refund: { status: { in: ["PENDING", "SUCCEEDED"] } },
    },
    select: { id: true },
  });
  if (live)
    throw new CaseActionError(
      "REFUND_APPROVED_EXISTS",
      "A refund under this decision is pending or sent. Void or reconcile it before superseding.",
    );
}

/**
 * An admin correction of the decision in force, while its appeal window is
 * open and before anyone appeals. It keeps the original appeal deadline and
 * leaves the resolution time, and so the auto-close and CSAT prompt, alone.
 */
async function supersedeDecisionTx(
  tx: Tx,
  supportCase: SupportCase,
  actor: CaseActor,
  input: ActionInput<"DECIDE">,
  latest: SupportCaseDecision | null,
  selfReviewReason: string | null,
) {
  const caseId = supportCase.id;
  if (actor.role !== "ADMIN")
    throw new CaseActionError(
      "FORBIDDEN",
      "Only an admin can supersede a decision.",
      403,
    );
  if (!latest || latest.id !== input.supersedesDecisionId)
    throw new CaseActionError(
      "DECISION_SUPERSEDED",
      "That is not the decision in force on this case. Refresh and try again.",
      409,
      latest ? caseDecidedDetail(latest) : {},
    );
  if (Date.now() > latest.appealUntil.getTime())
    throw new CaseActionError(
      "SUPERSEDE_WINDOW_CLOSED",
      "The appeal window for this decision has ended, so it can no longer be superseded.",
    );
  const appealed = await tx.supportCaseDecision.findFirst({
    where: { caseId, appeals: { some: {} } },
    select: { id: true },
  });
  if (appealed)
    throw new CaseActionError(
      "DECISION_APPEALED",
      "This decision has been appealed. Record the outcome on the appeal instead.",
    );
  await assertSupersedeKeepsEffects(tx, supportCase, latest, input.outcome);
  await assertDecisionMatchesMoney(tx, caseId, input.outcome);
  await assertRemovalRefundedFirst(tx, supportCase, input.outcome, true);
  const restoredExpertProfileId =
    latest.outcome === "OVERTURNED"
      ? undefined
      : await reverseModerationIfOverturned(tx, supportCase, actor, input);
  await touchCase(tx, caseId, input.expectedUpdatedAt);
  const decision = await tx.supportCaseDecision.create({
    data: {
      caseId,
      decidedById: actor.userId,
      clientActionId: input.clientActionId,
      outcome: input.outcome,
      explanation: input.explanation,
      privateRationale: input.privateRationale,
      appealUntil: latest.appealUntil,
      supersedesDecisionId: latest.id,
    },
  });
  await tx.supportCaseEvent.create({
    data: {
      caseId,
      actorId: actor.userId,
      kind: "DECISION_RECORDED",
      fromValue: latest.id,
      toValue: decision.id,
      note: input.outcome,
      createdAt: new Date(),
    },
  });
  if (selfReviewReason)
    await recordSelfReviewTx(
      tx,
      supportCase,
      actor,
      decision,
      selfReviewReason,
    );
  await stageDecisionNotificationsTx(
    tx,
    supportCase,
    decision,
    selfReviewReason !== null,
  );
  if (latest.outcome !== "OVERTURNED")
    await conductRemovalDecidedTx(tx, supportCase, input.outcome, actor.userId);
  return { ...decision, restoredExpertProfileId };
}

async function requestEvidenceTx(
  tx: Tx,
  supportCase: SupportCase,
  actor: CaseActor,
  input: ActionInput<"REQUEST_EVIDENCE">,
) {
  const caseId = supportCase.id;
  const recipients = await evidenceRecipients(tx, supportCase.appointmentId);
  if (!recipients.some((p) => p.id === input.recipientUserId))
    throw new CaseActionError(
      "INVALID_RECIPIENT",
      "Choose a delivery participant or authorized host representative.",
      400,
    );
  const dueAt = new Date(
    Math.min(
      input.dueAt
        ? new Date(input.dueAt).getTime()
        : Date.now() + 48 * 3_600_000,
      supportCase.statutoryDueAt?.getTime() ?? Infinity,
    ),
  );
  if (dueAt <= new Date())
    throw new CaseActionError(
      "DEADLINE_PASSED",
      "This case needs immediate review; its evidence deadline has passed.",
    );
  const request = await tx.supportCaseEvidenceRequest.create({
    data: {
      caseId,
      recipientUserId: input.recipientUserId,
      requestedById: actor.userId,
      clientActionId: input.clientActionId,
      prompt: input.prompt,
      dueAt,
    },
  });
  await caseEvent(tx, caseId, actor.userId, "EVIDENCE_REQUESTED", request.id);
  await stageBell(tx, {
    workflowId: NOVU_WORKFLOWS.SUPPORT_TICKET_UPDATE,
    recipients: [input.recipientUserId],
    dedupeKey: `evidence-request:${request.id}`,
    entityRef: `evidence-request:${request.id}`,
    payload: {
      ticketId: request.id,
      ticketTitle: "Evidence request",
      status: "Please respond to an evidence request",
      dashboardUrl: `/dashboard/evidence/${request.id}`,
      ...notificationScope(null),
    },
  });
  return request;
}

async function cancelEvidenceTx(
  tx: Tx,
  caseId: string,
  actor: CaseActor,
  input: ActionInput<"CANCEL_EVIDENCE">,
) {
  const cancelled = await tx.supportCaseEvidenceRequest.updateMany({
    where: {
      id: input.requestId,
      caseId,
      respondedAt: null,
      cancelledAt: null,
    },
    data: { cancelledAt: new Date() },
  });
  if (!cancelled.count)
    throw new CaseActionError(
      "CONFLICT",
      "Evidence was already submitted or cancelled.",
    );
  await caseEvent(
    tx,
    caseId,
    actor.userId,
    "EVIDENCE_CANCELLED",
    input.requestId,
    input.reason,
  );
  return { ok: true };
}

async function recommendRefundTx(
  tx: Tx,
  caseId: string,
  actor: CaseActor,
  input: ActionInput<"RECOMMEND_REFUND">,
) {
  const linked = await linkedPayment(tx, caseId, input.paymentId);
  await assertRemovalOrder(tx, caseId, input.paymentId);
  // The quote's own blockers, so a recommendation is never opened that approval must refuse.
  const blocker = supportRefundBlocker(linked);
  if (blocker) throw new CaseActionError(blocker.code, blocker.message);
  const creditFunded = linked.paymentIntent.startsWith("free_");
  // The credits rail returns a booking whole, so approving it always ends the seat.
  if (creditFunded && !input.releasesSeat)
    throw new CaseActionError(
      "SEAT_RELEASE_REQUIRED",
      "A booking paid with credits is returned whole, so approving this refund ends the booking. Tick release seat to continue.",
      400,
    );
  if (
    (creditFunded && input.amountPaise !== 0) ||
    (!creditFunded && input.amountPaise <= 0)
  )
    throw new CaseActionError(
      "INVALID_AMOUNT",
      creditFunded
        ? "Request a full credit restoration with zero cash amount."
        : "Enter a positive refund amount.",
      400,
    );
  const open = await tx.supportFinancialRecommendation.findFirst({
    where: { paymentId: input.paymentId, decidedAt: null },
    select: { id: true },
  });
  if (open) throw openRecommendationError();
  const problem = refundPurposeProblem({
    isPlan: !!linked.appointment?.mentorshipId,
    moneyOnly: !creditFunded && input.sessions === undefined,
    purpose: input.purpose,
  });
  if (problem) throw new CaseActionError(problem.code, problem.message, 400);
  if (input.coveredOccurrenceIds?.length)
    await assertSessionsLost(tx, input, input.coveredOccurrenceIds);
  if (input.sessions !== undefined)
    await assertSessionShare(
      tx,
      caseId,
      linked,
      input.amountPaise,
      input.sessions,
    );
  const recommendation = await tx.supportFinancialRecommendation.create({
    data: {
      caseId,
      paymentId: input.paymentId,
      proposedById: actor.userId,
      clientActionId: input.clientActionId,
      amountPaise: input.amountPaise,
      reason: input.reason,
      releasesSeat: input.releasesSeat,
      sessionsRemoved: input.sessions ?? null,
      coveredOccurrenceIds: input.coveredOccurrenceIds ?? [],
      purpose: input.purpose ?? null,
    },
  });
  await caseEvent(
    tx,
    caseId,
    actor.userId,
    "RECOMMENDATION_PROPOSED",
    recommendation.id,
  );
  return recommendation;
}

/** The sessions a refund by session count names were voided on this plan, not refunded by an earlier one, and are no more than it refunds. */
async function assertSessionsLost(
  tx: Tx,
  { paymentId, sessions }: { paymentId: string; sessions?: number },
  covered: readonly string[],
) {
  const plan = await planRefundBasis(tx, paymentId);
  const voided = new Set(plan?.voided.map((o) => o.id));
  if (
    new Set(covered).size !== covered.length ||
    covered.length > (sessions ?? 0) ||
    covered.some((id) => !voided.has(id)) ||
    (await takenOffByName(tx, paymentId, covered)).size > 0
  )
    throw new CaseActionError(
      "INVALID_SESSIONS",
      "Name only sessions of this plan that were lost and not refunded yet, and no more of them than you refund.",
      400,
    );
}

/**
 * A session-count remedy refunds exactly those sessions' share of the plan,
 * capped at the refundable balance, and only sessions not yet held.
 */
async function assertSessionShare(
  tx: Tx,
  caseId: string,
  payment: {
    id: string;
    amountPaise: number;
    organizationId: string | null;
    paymentIntent: string;
  },
  amountPaise: number,
  sessions: number,
) {
  if (payment.paymentIntent.startsWith("free_"))
    throw new CaseActionError(
      "INVALID_SESSIONS",
      "A plan paid with credits returns its credits in full. Recommend it without a session count.",
      400,
    );
  const basis = await planRefundBasis(tx, payment.id);
  if (!basis)
    throw new CaseActionError(
      "INVALID_SESSIONS",
      "Session counts apply to plan payments only.",
      400,
    );
  if (!basis.open) throw planClosedError();
  if (sessions > basis.removable)
    throw new CaseActionError(
      "SESSIONS_EXCEED_PLAN",
      `Only ${basis.removable} session${basis.removable === 1 ? "" : "s"} on this plan ${basis.removable === 1 ? "is" : "are"} not booked or delivered yet. Cancel booked sessions first to remove more.`,
    );
  if (
    amountPaise !==
    (await shareOfSessions(tx, caseId, { payment, basis, sessions }))
  )
    throw new CaseActionError(
      "PREVIEW_CHANGED",
      "The plan or its refundable balance changed. Refresh and enter the sessions again.",
    );
}

/** What `sessions` taken off the plan refund now, capped at what its payment can still send. */
async function shareOfSessions(
  tx: Tx,
  caseId: string,
  of: {
    payment: { id: string; amountPaise: number; organizationId: string | null };
    basis: NonNullable<Awaited<ReturnType<typeof planRefundBasis>>>;
    sessions: number;
    recommendationId?: string;
  },
): Promise<number> {
  const quote = await quoteCaseRefund(tx, caseId, {
    id: of.recommendationId,
    paymentId: of.payment.id,
  });
  const shares = await sessionCountShares(tx, of.payment, of.basis);
  return Math.min(shares[of.sessions - 1].paise, quote.refundablePaise);
}

/** An approved remedy sends the sessions' price as it stands: who pays for them can change after it was recommended. */
async function assertShareStands(
  tx: Tx,
  caseId: string,
  recommendation: {
    id: string;
    paymentId: string;
    amountPaise: number | bigint;
    sessionsRemoved: number | null;
  },
) {
  const { id, paymentId, sessionsRemoved } = recommendation;
  if (!sessionsRemoved) return;
  const basis = await planRefundBasis(tx, paymentId);
  // A plan that closed, or has fewer sessions left to take off, is refused as they come off it.
  if (!basis?.open || sessionsRemoved > basis.removable) return;
  const share = await shareOfSessions(tx, caseId, {
    payment: await linkedPayment(tx, caseId, paymentId),
    basis,
    sessions: sessionsRemoved,
    recommendationId: id,
  });
  if (Number(recommendation.amountPaise) !== share)
    throw new CaseActionError(
      "PREVIEW_CHANGED",
      "The price of these sessions changed since this was recommended. Decline it and recommend it again.",
    );
}

/** A cancelled, ended or settling plan is paid by its own settlement, not by a session count. */
function planClosedError() {
  return new CaseActionError(
    "INVALID_SESSIONS",
    "This plan has ended, been cancelled or is settling. Refund by amount if anything is still owed.",
    400,
  );
}

/** The CAS on the plan's removed-session count lost, or the plan moved under the remedy. */
function planSessionsError(change: Exclude<PlanSessionsChange, { ok: true }>) {
  if (change.reason === "PLAN_CLOSED") return planClosedError();
  if (change.reason === "PLAN_SETTLED")
    return new CaseActionError(
      "NOT_VOIDABLE",
      "This plan settled without these sessions, so their refund is still owed. Retry it instead of voiding it.",
    );
  if (change.reason === "NOT_REMOVED")
    return new CaseActionError(
      "CONFLICT",
      "The plan has fewer removed sessions than this refund took off. Ask engineering to check it before voiding.",
    );
  if (change.reason === "EXCEEDS_REMOVABLE")
    return new CaseActionError(
      "SESSIONS_EXCEED_PLAN",
      `The plan changed: only ${change.removable} session${change.removable === 1 ? "" : "s"} can still be removed. Decline this recommendation and recommend again.`,
    );
  return new CaseActionError(
    "CONFLICT",
    "The plan changed while you were reviewing. Refresh and try again.",
  );
}

/** The approval takes a session-count remedy's sessions off the plan in the same commit. */
async function removeApprovedSessions(
  tx: Tx,
  recommendation: { paymentId: string; sessionsRemoved: number | null },
) {
  if (!recommendation.sessionsRemoved) return;
  const change = await removePlanSessions(
    tx,
    recommendation.paymentId,
    recommendation.sessionsRemoved,
  );
  if (!change.ok) throw planSessionsError(change);
}

/**
 * A named session given back as held since the recommendation is not refunded. The payment is locked as the session
 * door locks it, then the sessions' rows, so a change that commits meanwhile restarts this Serializable approval.
 */
async function assertNamedStillLost(
  tx: Tx,
  recommendation: {
    paymentId: string;
    sessionsRemoved: number | null;
    coveredOccurrenceIds: string[];
  },
) {
  const { paymentId, sessionsRemoved, coveredOccurrenceIds } = recommendation;
  if (!sessionsRemoved) return;
  await tx.$queryRaw`SELECT id FROM "Payment" WHERE id = ${paymentId} FOR UPDATE`;
  if (coveredOccurrenceIds.length === 0) return;
  await tx.$queryRaw`SELECT id FROM "AppointmentOccurrence" WHERE id = ANY(${coveredOccurrenceIds}) ORDER BY id FOR SHARE`;
  await assertSessionsLost(
    tx,
    { paymentId, sessions: sessionsRemoved },
    coveredOccurrenceIds,
  );
}

function openRecommendationError() {
  return new CaseActionError(
    "RECOMMENDATION_OPEN",
    "This payment already has a refund recommendation awaiting review.",
  );
}

/** What the claim allows after it commits: a new send, a retry of a failed one, or only the answer of a live refund. */
type RefundDispatch = "SEND" | "RETRY" | "REPLAY";

/**
 * Claims the decision on a recommendation. It is guarded by the
 * recommendation's own `decidedAt` CAS and the previewed refundable balance,
 * not by the case version, so an approval survives a message on the case.
 * An approved recommendation whose refund failed or never started may be
 * retried through the same checks.
 */
async function reviewRefundTx(
  tx: Tx,
  caseId: string,
  actor: CaseActor,
  input: ActionInput<"REVIEW_REFUND">,
) {
  const dispatched = <Row extends object>(
    row: Row,
    refundDispatch: RefundDispatch,
    accepted = NOTHING_SENT,
  ) => ({ ...row, refundDispatch, accepted });
  const recommendation = await tx.supportFinancialRecommendation.findFirst({
    where: { id: input.recommendationId, caseId },
    include: { refund: { select: { id: true, status: true } } },
  });
  if (!recommendation)
    throw new CaseActionError("NOT_FOUND", "Recommendation not found.", 404);
  if (recommendation.decidedAt) {
    if (recommendation.isApproved !== input.approve || recommendation.voidedAt)
      throw new CaseActionError(
        "ALREADY_DECIDED",
        "This recommendation already has a decision.",
      );
    // A serializable retry of a lost claim lands here; only the decider may retry the refund.
    if (recommendation.decidedById !== actor.userId)
      throw new CaseActionError(
        "CONFLICT",
        "Someone else reviewed this recommendation first. Reload the case to see their decision.",
      );
    if (input.approve && !isLiveRefund(recommendation.refund)) {
      await assertUndecidedForApproval(tx, caseId, true);
      return dispatched(
        recommendation,
        "RETRY",
        await claimRefundRetry(tx, caseId, actor, recommendation, input),
      );
    }
    // A live refund was not confirmed by this request, so it may only answer that refund.
    return dispatched(recommendation, "REPLAY");
  }
  let accepted = NOTHING_SENT;
  if (input.approve) {
    await assertUndecidedForApproval(tx, caseId, false);
    await assertNamedStillLost(tx, recommendation);
    accepted = await assertRefundExecutable(
      tx,
      caseId,
      actor,
      recommendation,
      input,
    );
    await assertShareStands(tx, caseId, recommendation);
  }
  const decidedAt = new Date();
  const claimed = await tx.supportFinancialRecommendation.updateMany({
    where: { id: recommendation.id, decidedAt: null },
    data: {
      decidedAt,
      decidedById: actor.userId,
      isApproved: input.approve,
      decisionReason: input.reason,
    },
  });
  if (!claimed.count)
    throw new CaseActionError(
      "CONFLICT",
      "Someone else reviewed this recommendation first. Reload the case to see their decision.",
    );
  if (input.approve) await removeApprovedSessions(tx, recommendation);
  await caseEvent(
    tx,
    caseId,
    actor.userId,
    "RECOMMENDATION_DECIDED",
    recommendation.id,
    input.approve ? "APPROVED" : "DECLINED",
  );
  return dispatched(
    {
      ...recommendation,
      decidedAt,
      decidedById: actor.userId,
      isApproved: input.approve,
      decisionReason: input.reason,
    },
    "SEND",
    accepted,
  );
}

/**
 * A retry of an approval whose refund failed or never started. It locks the
 * row against a concurrent void and leaves a RETRIED event the void honours
 * for the send grace, since the refund itself is sent after this commits.
 */
async function claimRefundRetry(
  tx: Tx,
  caseId: string,
  actor: CaseActor,
  recommendation: {
    id: string;
    paymentId: string;
    amountPaise: number | bigint;
    purpose: RefundPurpose | null;
    sessionsRemoved: number | null;
    isApproved: boolean | null;
    proposedById: string;
  },
  input: ActionInput<"REVIEW_REFUND">,
): Promise<AcceptedRefund> {
  const accepted = await assertRefundExecutable(
    tx,
    caseId,
    actor,
    recommendation,
    input,
  );
  const claimed = await tx.supportFinancialRecommendation.updateMany({
    where: { id: recommendation.id, isApproved: true, voidedAt: null },
    data: { decisionReason: input.reason },
  });
  if (!claimed.count)
    throw new CaseActionError(
      "ALREADY_DECIDED",
      "This recommendation was voided; it cannot be retried.",
    );
  await caseEvent(
    tx,
    caseId,
    actor.userId,
    "RECOMMENDATION_DECIDED",
    recommendation.id,
    RETRIED,
  );
  return accepted;
}

const RETRIED = "RETRIED";

/** Withdraws an approval whose refund never went live, so the case can move on. */
async function voidRecommendationTx(
  tx: Tx,
  caseId: string,
  actor: CaseActor,
  input: ActionInput<"VOID_RECOMMENDATION">,
) {
  const voidedAt = new Date();
  const graceStart = new Date(
    voidedAt.getTime() - SUPPORT_REFUND_SEND_GRACE_MS,
  );
  // The CAS takes the row lock first, so a concurrent retry either commits
  // before the checks below read it or finds the row voided.
  const voided = await tx.supportFinancialRecommendation.updateMany({
    where: {
      id: input.recommendationId,
      caseId,
      isApproved: true,
      voidedAt: null,
      OR: [
        { refundId: null, decidedAt: { lte: graceStart } },
        { refund: { status: { in: ["FAILED", "CANCELLED"] } } },
      ],
    },
    data: { isApproved: false, voidedAt, voidedById: actor.userId },
  });
  if (voided.count) {
    const sending = await tx.refund.findFirst({
      where: {
        dedupeKey: `case-recommendation:${input.recommendationId}`,
        status: { in: ["PENDING", "SUCCEEDED"] },
      },
      select: { id: true },
    });
    const retried = await tx.supportCaseEvent.findFirst({
      where: {
        caseId,
        kind: "RECOMMENDATION_DECIDED",
        toValue: input.recommendationId,
        note: RETRIED,
        createdAt: { gte: graceStart },
      },
      select: { id: true },
    });
    if (sending || retried)
      throw new CaseActionError(
        "NOT_VOIDABLE",
        "A refund for this recommendation is pending, sent or being retried; it cannot be voided.",
      );
  }
  const recommendation = await tx.supportFinancialRecommendation.findFirst({
    where: { id: input.recommendationId, caseId },
  });
  if (!recommendation)
    throw new CaseActionError("NOT_FOUND", "Recommendation not found.", 404);
  if (!voided.count) {
    if (recommendation.voidedAt) return recommendation;
    throw new CaseActionError(
      "NOT_VOIDABLE",
      "Only an approved recommendation whose refund failed, or never started within 15 minutes, can be voided.",
    );
  }
  // The refund never went out, so the sessions it removed go back on the plan.
  if (recommendation.sessionsRemoved) {
    const change = await restorePlanSessions(
      tx,
      recommendation.paymentId,
      recommendation.sessionsRemoved,
    );
    if (!change.ok) throw planSessionsError(change);
  }
  await caseEvent(
    tx,
    caseId,
    actor.userId,
    "RECOMMENDATION_VOIDED",
    recommendation.id,
    input.reason,
  );
  return recommendation;
}

async function touchCase(tx: Tx, caseId: string, expectedUpdatedAt: string) {
  const touched = await tx.supportCase.updateMany({
    where: { id: caseId, updatedAt: new Date(expectedUpdatedAt) },
    data: { updatedAt: new Date() },
  });
  if (touched.count !== 1)
    throw new CaseActionError(
      "CONFLICT",
      "This case changed. Refresh before continuing.",
    );
}

async function applyHoldTx(
  tx: Tx,
  caseId: string,
  actor: CaseActor,
  input: ActionInput<"APPLY_HOLD">,
) {
  await linkedPayment(tx, caseId, input.paymentId);
  const [active] = activeHolds(
    await caseHoldEvents(tx, [caseId], [input.paymentId]),
  );
  if (active)
    return {
      holdId: active.id,
      paymentId: input.paymentId,
      replayed: true,
      expertEarningIds: [],
      orgEarningIds: [],
      cancelledPayoutIds: [],
    };
  await touchCase(tx, caseId, input.expectedUpdatedAt);
  const held = await holdPaymentForCase(tx, {
    caseId,
    paymentId: input.paymentId,
    note: input.reason,
  });
  const event = await tx.supportCaseEvent.create({
    data: {
      caseId,
      actorId: actor.userId,
      kind: "HOLD_APPLIED",
      toValue: input.paymentId,
      note: input.reason,
      createdAt: new Date(),
    },
  });
  return {
    holdId: event.id,
    paymentId: input.paymentId,
    replayed: false,
    ...held,
  };
}

async function releaseHoldTx(
  tx: Tx,
  caseId: string,
  actor: CaseActor,
  input: ActionInput<"RELEASE_HOLD">,
) {
  const applied = await tx.supportCaseEvent.findFirst({
    where: { id: input.holdId, caseId, kind: "HOLD_APPLIED" },
    select: { id: true, toValue: true },
  });
  if (!applied?.toValue)
    throw new CaseActionError("NOT_FOUND", "Hold not found.", 404);
  const paymentId = applied.toValue;
  const [active] = activeHolds(await caseHoldEvents(tx, [caseId], [paymentId]));
  if (active?.id !== applied.id)
    return {
      holdId: applied.id,
      paymentId,
      replayed: true,
      expertEarningIds: [],
      orgEarningIds: [],
    };
  await touchCase(tx, caseId, input.expectedUpdatedAt);
  const released = await releaseCaseHoldRows(tx, {
    caseId,
    paymentId,
    releasedById: actor.userId,
  });
  await tx.supportCaseEvent.create({
    data: {
      caseId,
      actorId: actor.userId,
      kind: "HOLD_RELEASED",
      fromValue: applied.id,
      toValue: paymentId,
      note: input.reason,
      createdAt: new Date(),
    },
  });
  return { holdId: applied.id, paymentId, replayed: false, ...released };
}

/** Lets the member off an extra charge they have not paid, within the staff limits that bound a refund. */
async function waiveChargeTx(
  tx: Tx,
  supportCase: SupportCase,
  actor: CaseActor,
  input: ActionInput<"WAIVE_CHARGE">,
) {
  const closed = new CaseActionError(
    "CHARGE_NOT_UNPAID",
    "Nothing is left to waive: the member paid this charge, or it was closed. Reload the case.",
  );
  const charge = await unpaidCaseCharge(tx, supportCase, input.overageEventId);
  if (!charge?.paymentId) throw closed;
  if (charge.marginalPaise !== input.expectedPaise)
    throw new CaseActionError(
      "PREVIEW_CHANGED",
      "This charge changed since you opened it. Reload the case.",
    );
  await assertBoundedRefund(tx, actor, [
    {
      paymentId: charge.paymentId,
      newPaise: charge.marginalPaise,
      priorPaise: 0,
    },
  ]);
  await touchCase(tx, supportCase.id, input.expectedUpdatedAt);
  if (!(await waiveMemberCharge(tx, charge))) throw closed;
  return { overageEventId: charge.id, movedPaise: charge.marginalPaise };
}

/** Loads the live case and refuses an operator who cannot act on it. */
async function actionableCase(tx: Tx, caseId: string, actor: CaseActor) {
  const supportCase = await tx.supportCase.findFirst({
    where: { id: caseId, deletedAt: null },
  });
  if (!supportCase || !(await canCorrespondOnCase(supportCase, actor, tx)))
    throw new CaseActionError("NOT_FOUND", "Support case not found.", 404);
  return supportCase;
}

/** Every action that is finished when its transaction commits; a refund review also sends after it. */
export type TxCaseAction = Exclude<CaseAction, { action: "REVIEW_REFUND" }>;

/** Runs one case action on the caller's transaction; the door or wrapper owns the role check. */
export async function performCaseActionTx(
  tx: Tx,
  caseId: string,
  actor: CaseActor,
  input: TxCaseAction,
) {
  const supportCase = await actionableCase(tx, caseId, actor);
  const replay = await replayCaseActionTx(tx, caseId, actor, input);
  if (replay) return replay;
  switch (input.action) {
    case "DECIDE":
      return recordCaseDecisionTx(tx, supportCase, actor, input);
    case "VOID_RECOMMENDATION":
      return voidRecommendationTx(tx, caseId, actor, input);
    case "APPLY_HOLD":
      return applyHoldTx(tx, caseId, actor, input);
    case "RELEASE_HOLD":
      return releaseHoldTx(tx, caseId, actor, input);
    case "REQUEST_EVIDENCE":
      await touchCase(tx, caseId, input.expectedUpdatedAt);
      return requestEvidenceTx(tx, supportCase, actor, input);
    case "RECOMMEND_REFUND":
      await touchCase(tx, caseId, input.expectedUpdatedAt);
      return recommendRefundTx(tx, caseId, actor, input);
    case "CANCEL_EVIDENCE":
      await touchCase(tx, caseId, input.expectedUpdatedAt);
      return cancelEvidenceTx(tx, caseId, actor, input);
    case "WAIVE_CHARGE":
      return waiveChargeTx(tx, supportCase, actor, input);
  }
}

/** The back-office surface each action needs; the doors enforce money limits on top. */
export function caseActionSurface(input: CaseAction): BackofficeSurface {
  switch (input.action) {
    case "REVIEW_REFUND":
    case "WAIVE_CHARGE":
      return "supportRefunds.executeBounded";
    case "VOID_RECOMMENDATION":
      return "refunds.manage";
    case "APPLY_HOLD":
    case "RELEASE_HOLD":
      return "supportHolds.manage";
    case "DECIDE":
      return input.outcome === "REFUND_APPROVED" ||
        input.outcome === "REFUND_DECLINED"
        ? "supportRefunds.executeBounded"
        : "tickets.manage";
    default:
      return "tickets.manage";
  }
}

/** Overturning a conduct removal drives its owed refund after commit, so it waits out DEGRADED, OFFLINE and an unreadable phase. */
async function assertRemovalRefundMayRun(caseId: string): Promise<void> {
  const supportCase = await prisma.supportCase.findUnique({
    where: { id: caseId },
    select: { id: true, category: true, appealOfDecisionId: true },
  });
  if (!supportCase || !(await reviewedRemovalCaseId(prisma, supportCase)))
    return;
  const refusal = await moneyEffectRefusal("support-removal-overturn");
  if (refusal)
    throw new CaseActionError(
      refusal.code,
      refusal.message,
      503,
      "phase" in refusal ? { phase: refusal.phase } : {},
    );
}

export async function performCaseAction(
  caseId: string,
  actor: CaseActor,
  input: CaseAction,
  /** Told what a claimed refund review sends, before it is sent. */
  onClaimed?: (accepted: AcceptedRefund) => Promise<void>,
) {
  if (!hasBackofficePermission(actor.role, caseActionSurface(input)))
    throw new CaseActionError(
      "FORBIDDEN",
      "This action is not available to your role.",
      403,
    );
  if (input.action === "REVIEW_REFUND")
    return reviewAndSendRefund(caseId, actor, input, onClaimed);
  if (input.action === "DECIDE" && input.outcome === "OVERTURNED")
    await assertRemovalRefundMayRun(caseId);
  const result = await withSerializableRetry(() =>
    prisma.$transaction((tx) => performCaseActionTx(tx, caseId, actor, input), {
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
    }),
  ).catch(async (error: unknown) => {
    if (!isUniqueViolation(error)) throw error;
    // A double submit lost the race on its own clientActionId: answer with the winner.
    const replay = await prisma.$transaction((tx) =>
      replayCaseActionTx(tx, caseId, actor, input),
    );
    if (replay) return replay;
    if (input.action === "RECOMMEND_REFUND") throw openRecommendationError();
    if (input.action === "DECIDE")
      throw new CaseActionError(
        "CASE_ALREADY_DECIDED",
        "Another decision was recorded on this case at the same time. Refresh to see it.",
      );
    throw error;
  });
  if (input.action === "DECIDE" && input.outcome === "OVERTURNED") {
    await settleDecidedRemoval(caseId);
    purgeReviewSurfaces(
      "restoredExpertProfileId" in result &&
        typeof result.restoredExpertProfileId === "string"
        ? result.restoredExpertProfileId
        : undefined,
    );
  }
  return result;
}

/** Claims the review, then sends exactly what the claim allowed once it has committed. */
async function reviewAndSendRefund(
  caseId: string,
  actor: CaseActor,
  input: ActionInput<"REVIEW_REFUND">,
  onClaimed?: (accepted: AcceptedRefund) => Promise<void>,
) {
  const { refundDispatch, accepted, ...reviewed } = await withSerializableRetry(
    () =>
      prisma.$transaction(
        async (tx) => {
          await actionableCase(tx, caseId, actor);
          return reviewRefundTx(tx, caseId, actor, input);
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
      ),
  );
  if (!input.approve) return reviewed;
  await onClaimed?.(accepted);
  return {
    ...reviewed,
    ...(await executeApprovedRefund(caseId, actor, input, {
      dispatch: refundDispatch,
      accepted,
    })),
  };
}

/**
 * Sends the approved remedy after the decision committed, keyed on the
 * recommendation so a retry resumes the same refund. `movedPaise` is the new
 * money or restored credit this call sent, which the staff rolling limit sums.
 * A `REPLAY` answers the stored refund or refuses, even when that refund failed since the claim.
 */
async function executeApprovedRefund(
  caseId: string,
  actor: CaseActor,
  input: ActionInput<"REVIEW_REFUND">,
  {
    dispatch,
    accepted,
  }: { dispatch: RefundDispatch; accepted: AcceptedRefund },
) {
  const replayOnly = dispatch === "REPLAY";
  const recommendation =
    // join-loading: allow write-path read (POST/PATCH/DELETE); joining it is a separate, named decision
    await prisma.supportFinancialRecommendation.findFirstOrThrow({
      where: { id: input.recommendationId, caseId, isApproved: true },
      include: {
        refund: { select: { status: true } },
        payment: {
          select: {
            id: true,
            amountPaise: true,
            organizationId: true,
            paymentIntent: true,
          },
        },
        case: { select: { referenceNumber: true } },
      },
    });
  const wasLive = isLiveRefund(recommendation.refund);
  // A live refund resumes under its key; a new one re-checks the order the approval saw.
  if (!wasLive)
    await assertRemovalOrder(prisma, caseId, recommendation.paymentId);
  const rail = fundingRailForIntent(recommendation.payment.paymentIntent);
  // Read before the restoration, which gives the consumed credit back.
  const movedPaise =
    replayOnly || wasLive
      ? 0
      : await remedyValuePaise(prisma, rail, recommendation);
  const dedupeKey = `case-recommendation:${recommendation.id}`;
  const amountPaise =
    rail === "CREDITS" ? undefined : Number(recommendation.amountPaise);
  const refund = await refundBookingPayment({
    paymentId: recommendation.paymentId,
    ...(amountPaise === undefined ? {} : { amountPaise }),
    reason: `Support remedy ${recommendation.case.referenceNumber}`,
    initiatedByUserId: actor.userId,
    dedupeKey,
    supportRecommendationId: recommendation.id,
    // Not taken away, the place stays while money is left; the credits rail always returns everything.
    keepSeatIfPartial: rail !== "CREDITS" && !recommendation.releasesSeat,
    settlesOwedByHand: true,
    purpose: recommendation.purpose ?? undefined,
    replayOnly,
    // A member who paid since the claim would get money back that nobody confirmed.
    ...(recommendation.payment.organizationId && {
      assertInTx: async (tx: Tx) => {
        const [, ...members] = await caseRefundCharges(
          tx,
          recommendation.payment,
          recommendation,
        );
        if (refundTotalPaise(members) !== accepted.memberPaise)
          throw previewChanged();
      },
    }),
  }).catch((error: unknown) => {
    // Refused before anything was sent, so the door releases its lock and reservation.
    if (error instanceof RefundReplayExpiredError)
      throw new CaseActionError(
        error.code,
        "The earlier refund failed before this request reached it, and nothing was sent. Reload the case and approve the refund again.",
      );
    return refundInFlightOr(error, dedupeKey, {
      paymentId: recommendation.paymentId,
      amountPaise,
    });
  });
  return { refund, movedPaise };
}
