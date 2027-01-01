/**
 * One class session's share back to one seat that stays: the seat's own order,
 * and the keyed refund a skipped make-up and a given-up moved session share.
 */
import { oneAtSessionPrice } from "@/lib/payments/billing/paid-by-member";
import type { Prisma } from "@prisma/client";

import { fundingRailForIntent } from "@/lib/payments/funding-rail";
import { refundBookingPayment } from "@/lib/payments/operations/booking-refund";
import {
  findDedupedRefund,
  RefundKeyReusedError,
  RefundValidationError,
} from "@/lib/payments/operations/refund";
import type { PrismaLike } from "@/lib/prisma";
import { BookingRuleError, type BookingRuleCode } from "./booking-rule-error";

/** The dedupe key of one seat's refund for one class session. */
export const occurrenceRefundKey = (occurrenceId: string, paymentId: string) =>
  `occ:${occurrenceId}:pay:${paymentId}`;

/** A learner's confirmed seat, the only kind one session is refunded on. */
export const SEATED: Prisma.AppointmentParticipantWhereInput = {
  role: "LEARNER",
  status: { in: ["CONFIRMED", "ATTENDED"] },
};

/** A learner's live seat and its own paid order: an earlier purchase may be a left-and-refunded seat. */
export async function readSeatOrder(
  db: Pick<
    PrismaLike,
    "appointmentParticipant" | "payment" | "overageEvent" | "refund"
  >,
  appointmentId: string,
  userId: string,
) {
  const seat = await db.appointmentParticipant.findFirst({
    where: {
      appointmentId,
      userId,
      ...SEATED,
    },
    select: {
      id: true,
      userId: true,
      createdAt: true,
      holdStartedAt: true,
      paymentId: true,
      sessionsSold: true,
    },
  });
  const payment = seat
    ? await db.payment.findFirst({
        where: {
          ...(seat.paymentId
            ? { id: seat.paymentId }
            : { appointmentId, userId }),
          paymentStatus: "SUCCEEDED",
          deletedAt: null,
        },
        orderBy: { createdAt: "desc" },
        select: {
          id: true,
          amountPaise: true,
          originalAmountPaise: true,
          createdAt: true,
          paymentIntent: true,
        },
      })
    : null;
  return { seat, payment: await oneAtSessionPrice(db, payment) };
}

/** Refunds one session under its key and keeps the seat; the same key again answers the first refund. */
export async function refundSeatSession(args: {
  payment: { id: string; paymentIntent: string };
  dedupeKey: string;
  amountPaise: number;
  reason: string;
  initiatedByUserId: string;
  /** The code of the door's "can no longer be refunded". */
  refusal: BookingRuleCode;
}) {
  const { payment, dedupeKey, amountPaise } = args;
  try {
    const refunded = await refundBookingPayment({
      paymentId: payment.id,
      amountPaise,
      reason: args.reason,
      initiatedByUserId: args.initiatedByUserId,
      dedupeKey,
      keepSeat: true,
    });
    return { ...refunded, status: refunded.status ?? ("SUCCEEDED" as const) };
  } catch (err) {
    const spent = () =>
      new BookingRuleError(
        args.refusal,
        "This session can no longer be refunded.",
      );
    // The key holds another amount (an operator's session refund): that refund is not this one.
    if (err instanceof RefundKeyReusedError) throw spent();
    // A throw after the keyed row was written leaves the money in flight for the
    // reconcile job, so the first call answers that row as a retry would.
    const inFlight = await findDedupedRefund(dedupeKey, {
      paymentId: payment.id,
      amountPaise,
    }).catch(() => null);
    if (inFlight) {
      return {
        refundId: inFlight.refundId,
        amountRefundedPaise: inFlight.amountRefundedPaise,
        rail: inFlight.rail ?? fundingRailForIntent(payment.paymentIntent),
        status: inFlight.status,
      };
    }
    if (err instanceof RefundValidationError) throw spent();
    throw err;
  }
}
