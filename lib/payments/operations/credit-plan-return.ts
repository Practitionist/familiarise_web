/**
 * A mentorship or class seat paid wholly in referral credit that ended after
 * some sessions were delivered: the credits rail restores whole or not at all,
 * so ops answers its undelivered share by hand. Until they do, a plan's
 * tranches wait unheld and a seat's earnings wait under the item's hold.
 */
import { PaymentStatus } from "@prisma/client";

import type { Tx } from "@/lib/prisma";
import { stampTranchesOnCancel } from "@/lib/booking/mentorship-cycle";
import { recordSystemEvent } from "@/lib/enterprise/system-events";
import {
  fundingRailForIntent,
  isFreeCreditIntent,
} from "@/lib/payments/funding-rail";
import {
  lockPaymentsTx,
  releasePaymentHolds,
} from "@/lib/payments/payouts/payment-hold";
import { owedBalancePaise } from "@/lib/payments/refundable-balance";
import { RefundValidationError } from "./refund";
import {
  PARTIAL_CREDIT_CLOSED_PREFIX,
  PARTIAL_CREDIT_PREFIX,
} from "./refund-purpose";

/**
 * Referral credit the payment still holds consumed: zero when no credit backs
 * it (a 100% discount code) or all of it already came back.
 */
export async function creditStillUsedPaise(
  db: Pick<Tx, "referralCreditUsage">,
  paymentId: string,
): Promise<number> {
  const sum = await db.referralCreditUsage.aggregate({
    where: { paymentId },
    _sum: { amountPaise: true },
  });
  return Number(sum._sum.amountPaise ?? 0);
}

/** What a full refund of the payment returns: its balance or, on a payment made in referral credit, the credit it still holds. */
export function wholeReturnPaise(
  db: Pick<Tx, "referralCreditUsage">,
  payment: {
    id: string;
    amountPaise: number;
    paymentIntent: string;
  } & Parameters<typeof owedBalancePaise>[1],
): number | Promise<number> {
  return fundingRailForIntent(payment.paymentIntent) === "CREDITS"
    ? creditStillUsedPaise(db, payment.id)
    : owedBalancePaise(payment.amountPaise, payment);
}

const ENDED_PLAN_STATUSES = new Set<string>(["CANCELLED", "COMPLETED"]);

/**
 * An operator decides a queued partial credit return owes nothing: a plan's
 * unheld tranches start their hold, a seat's earnings leave the item's, and
 * the queue rows retire, in the caller's commit. A plan must have ended
 * (cancelled or run out).
 */
export async function closeCreditReturnWithoutCredit(
  tx: Tx,
  input: {
    paymentId: string;
    initiatedByUserId: string;
    reason: string;
    now?: Date;
  },
): Promise<{ stamped: number }> {
  const payment = await tx.payment.findUnique({
    where: { id: input.paymentId, deletedAt: null },
    select: {
      paymentIntent: true,
      paymentStatus: true,
      appointment: {
        select: {
          classId: true,
          webinarId: true,
          mentorship: { select: { id: true, status: true } },
        },
      },
    },
  });
  const booking = payment?.appointment;
  const plan = booking?.mentorship;
  if (!payment || !(plan || booking?.classId || booking?.webinarId)) {
    throw new RefundValidationError(
      "This payment is not for a mentorship or an event seat.",
      "NOT_SESSION_CREDIT",
      { paymentId: input.paymentId },
    );
  }
  if (!isFreeCreditIntent(payment.paymentIntent)) {
    throw new RefundValidationError(
      "This payment was not made with credits.",
      "NOT_CREDIT_FUNDED",
      { paymentId: input.paymentId },
    );
  }
  if (payment.paymentStatus !== PaymentStatus.SUCCEEDED) {
    throw new RefundValidationError(
      "This payment was never completed, so there is nothing to return.",
      "PAYMENT_NOT_SUCCEEDED",
      { paymentId: input.paymentId, paymentStatus: payment.paymentStatus },
    );
  }
  if (plan && !ENDED_PLAN_STATUSES.has(plan.status)) {
    throw new RefundValidationError(
      "This plan is still running; its earnings are released as its sessions are delivered.",
      "PLAN_STILL_LIVE",
    );
  }
  // An item being queued on the seat commits first, so this close answers it with the rest.
  if (!plan) await lockPaymentsTx(tx, [input.paymentId]);
  const stamped = plan
    ? await stampTranchesOnCancel(tx, {
        paymentId: input.paymentId,
        now: input.now ?? new Date(),
      })
    : 0;
  await recordSystemEvent({
    db: tx,
    strict: true,
    category: "BOOKING",
    severity: "INFO",
    message: `Credit payment ${input.paymentId}: no credit owed; earnings released`,
    context: {
      paymentId: input.paymentId,
      ...(plan ? { mentorshipId: plan.id } : {}),
      initiatedByUserId: input.initiatedByUserId,
      reason: input.reason,
      stamped,
    },
    correlationId: `${PARTIAL_CREDIT_CLOSED_PREFIX}${input.paymentId}`,
  });
  if (!plan) {
    await releasePaymentHolds(
      tx,
      [input.paymentId],
      [`${PARTIAL_CREDIT_PREFIX}${input.paymentId}`],
      input.initiatedByUserId,
    );
  }
  return { stamped };
}
