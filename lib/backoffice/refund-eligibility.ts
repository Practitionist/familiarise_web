/**
 * Whether the operator refund door may take a payment: the Ops panel offers
 * "Issue refund" on this answer and the issue door refuses on it, so the two
 * never disagree. The refund writer re-checks every rule in its own transaction.
 */

import { askedRefundPaise } from "@/lib/payments/billing/member-paid-record";
import { asPersonRefunds } from "@/lib/payments/billing/paid-by-member";
import type { PaymentStatus } from "@prisma/client";

import prisma from "@/lib/prisma";
import { refundPurposeProblem } from "@/lib/booking/refund-purpose-choice";
import { DISPUTE_INACTIVE_FOR_GATING } from "@/lib/payments/dispute-status";
import {
  fundingRailForIntent,
  isPriceFreePayment,
} from "@/lib/payments/funding-rail";
import { assertRefundReplayMatches } from "@/lib/payments/operations/refund";
import { topUpDoorKey } from "@/lib/payments/operations/top-up-record";
import {
  REFUNDABLE_BALANCE_SELECT,
  refundableBalancePaise,
  RETURNED_REFUND_STATUSES,
} from "@/lib/payments/refundable-balance";
import type { RefundPurposeChoice } from "@/schemas/refund-purpose";
import { OpsRefusal } from "./ops-refusal-error";

/** The payment fields the answer reads; the Ops panel's payment read selects them too. */
export const REFUND_DOOR_SELECT = {
  id: true,
  paymentStatus: true,
  paymentIntent: true,
  amountPaise: true,
  originalAmountPaise: true,
  ...REFUNDABLE_BALANCE_SELECT,
  creditUsages: { select: { amountPaise: true } },
  appointment: { select: { mentorshipId: true } },
} as const;

type AmountWithStatus = { amountPaise: number; status: string };

export interface RefundDoorPayment {
  paymentStatus: PaymentStatus;
  paymentIntent: string;
  amountPaise: number | bigint;
  originalAmountPaise: number | bigint;
  refunds: AmountWithStatus[];
  disputes: AmountWithStatus[];
  creditUsages: { amountPaise: number | bigint }[];
  /** The member who pays for all of the booking has not paid yet (`asPersonRefunds`). */
  awaitsMember?: true;
}

export type RefundDoorRefusal = {
  code:
    | "PAYMENT_NOT_SUCCEEDED"
    | "PRICE_FREE_PAYMENT"
    | "ALREADY_FULLY_REFUNDED"
    | "MEMBER_NOT_PAID"
    | "REFUND_BLOCKED_BY_DISPUTE";
  message: string;
};

const INACTIVE_DISPUTES: ReadonlySet<string> = new Set(
  DISPUTE_INACTIVE_FOR_GATING,
);

/** A `free_` booking with a list price and no credit spent: a 100% discount code paid for it. */
export function isDiscountFreeBooking(
  p: Pick<
    RefundDoorPayment,
    "paymentIntent" | "amountPaise" | "originalAmountPaise" | "creditUsages"
  >,
): boolean {
  return (
    fundingRailForIntent(p.paymentIntent) === "CREDITS" &&
    Number(p.amountPaise) === 0 &&
    Number(p.originalAmountPaise) > 0 &&
    p.creditUsages.length === 0
  );
}

/** Null when the door may refund the payment; otherwise why it may not. */
export function refundDoorRefusal(
  p: RefundDoorPayment,
): RefundDoorRefusal | null {
  if (p.paymentStatus !== "SUCCEEDED") {
    return {
      code: "PAYMENT_NOT_SUCCEEDED",
      message: "Only a completed payment can be refunded.",
    };
  }
  if (p.awaitsMember) {
    return {
      code: "MEMBER_NOT_PAID",
      message:
        "The learner has not paid for this booking yet, so there is nothing to refund. Cancelling the booking cancels what they owe, and a support case can waive it.",
    };
  }
  const rail = fundingRailForIntent(p.paymentIntent);
  if (rail === "CREDITS") {
    // A price-free seat paid nothing and spent no credit, so a refund here would only revoke it.
    if (
      isPriceFreePayment({
        paymentIntent: p.paymentIntent,
        amountPaise: Number(p.amountPaise),
        listPricePaise: Number(p.originalAmountPaise),
      })
    ) {
      return {
        code: "PRICE_FREE_PAYMENT",
        message:
          "This seat was free, so nothing was paid and there is nothing to refund.",
      };
    }
    // The credits rail ends a booking once: any returned refund row is that ending.
    const ended = p.refunds.some((r) => RETURNED_REFUND_STATUSES.has(r.status));
    if (isDiscountFreeBooking(p)) {
      // A 100% discount spent no credit; its ₹0 refund still reverses the journal and earnings.
      return ended
        ? {
            code: "ALREADY_FULLY_REFUNDED",
            message:
              "This booking was already ended, so nothing is left to refund.",
          }
        : null;
    }
    const stillUsed = p.creditUsages.reduce(
      (s, u) => s + Number(u.amountPaise),
      0,
    );
    return ended || stillUsed <= 0
      ? {
          code: "ALREADY_FULLY_REFUNDED",
          message: "The credits behind this booking were already returned.",
        }
      : null;
  }
  if (refundableBalancePaise(Number(p.amountPaise), p) <= 0) {
    return {
      code: "ALREADY_FULLY_REFUNDED",
      message: "Nothing is left to refund on this payment.",
    };
  }
  if (
    rail === "GATEWAY" &&
    p.disputes.some((d) => !INACTIVE_DISPUTES.has(d.status))
  ) {
    return {
      code: "REFUND_BLOCKED_BY_DISPUTE",
      message:
        "This payment has an open dispute. Wait for its outcome before refunding.",
    };
  }
  return null;
}

/** A refund as a door was asked for it. */
export type RefundDoorRequest = {
  amountPaise?: number;
  /** An amount or a percentage that pays no named session and no recorded top-up. */
  moneyOnly?: boolean;
  purpose?: RefundPurposeChoice;
};

/**
 * Refuses a refund the door may not take, or one of an amount on a plan that does not say what it is for. A key whose refund already went
 * through answers with that refund, so the writer replays a retried click; a
 * key spent on another payment or amount throws IDEMPOTENCY_KEY_REUSED.
 */
export async function assertRefundDoorOpen(
  paymentId: string,
  dedupeKey: string,
  { amountPaise, moneyOnly = false, purpose }: RefundDoorRequest = {},
): Promise<{ amountPaise: number } | null> {
  const spent = await prisma.refund.findUnique({
    where: { dedupeKey },
    select: {
      paymentId: true,
      amountPaise: true,
      status: true,
      purpose: true,
      metadata: true,
    },
  });
  if (spent && RETURNED_REFUND_STATUSES.has(spent.status)) {
    assertRefundReplayMatches(spent, { paymentId, amountPaise, purpose });
    return { amountPaise: askedRefundPaise(spent) };
  }
  const payment = await prisma.payment.findUnique({
    where: { id: paymentId, deletedAt: null },
    select: REFUND_DOOR_SELECT,
  });
  if (!payment) {
    throw new OpsRefusal("PAYMENT_NOT_FOUND", "Payment not found.", 404);
  }
  const refusal = refundDoorRefusal(await asPersonRefunds(prisma, payment));
  if (refusal) throw new OpsRefusal(refusal.code, refusal.message);
  const problem = refundPurposeProblem({
    isPlan: !!payment.appointment?.mentorshipId,
    moneyOnly,
    purpose,
  });
  if (problem) throw new OpsRefusal(problem.code, problem.message, 400);
  return null;
}

/** Refuses a held top-up named on another payment's refund, which the writer records only on its own payment, or beside a session: one refund pays one of them. */
export function assertTopUpOfPayment(body: {
  paymentId: string;
  occurrenceId?: string;
  paysTopUp?: string;
}): void {
  if (body.paysTopUp && body.occurrenceId) {
    throw new OpsRefusal(
      "INVALID_BODY",
      "One refund pays a session or a held top-up, not both. Open the refund again from one of them.",
      400,
    );
  }
  if (body.paysTopUp && topUpDoorKey(body.paysTopUp, body.paymentId) === null) {
    throw new OpsRefusal(
      "INVALID_BODY",
      "That held top-up belongs to another payment. Open the refund again from its row.",
      400,
    );
  }
}
