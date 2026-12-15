import type { Prisma } from "@prisma/client";
import prisma, { type PrismaLike } from "@/lib/prisma";
import { BOOKING_FROZEN_DISPUTE_WHERE } from "./dispute-status";

/** What a learner reads when their seat's refund is held behind their own payment dispute. */
export const REFUND_WAITS_FOR_DISPUTE_TEXT =
  "Your payment for this event is under a bank dispute, so your refund waits for the bank's decision.";

export const DISPUTE_FREEZE_REFUSAL =
  "This booking has an open payment dispute, so no session can be placed on it until the bank decides.";

/**
 * Whether a dispute that keeps its booking frozen (live, or decided against
 * the platform with no figure yet) sits on one of the payments `payment`
 * names: no door places a session on that booking. Takes the caller's
 * transaction, so the answer is read with the write it guards.
 */
export async function bookingIsFrozen(
  db: Pick<PrismaLike, "dispute">,
  payment: Prisma.PaymentWhereInput,
): Promise<boolean> {
  const dispute = await db.dispute.findFirst({
    where: { payment, ...BOOKING_FROZEN_DISPUTE_WHERE },
    select: { id: true },
  });
  return dispute !== null;
}

/**
 * #1008 — true when a non-terminal (live) dispute exists on any payment for the
 * BOOKING this appointment is. Callers block state mutations (cancel /
 * reschedule) while a dispute is contested: the appointment is evidence, and a
 * cancel-driven refund would double-pay against a gateway chargeback that may
 * still land.
 *
 * #1554 — a booking is ONE Appointment, so the payment relation IS the booking
 * scope; there is no placeholder row for a subscription's money to hide on.
 * Defence in depth either way — `refundPayment` re-checks for a live dispute
 * inside its own Serializable reservation — but the guard is what produces the
 * readable 409 instead of a swallowed refund failure.
 *
 * The freeze covers a 1:1 booking only (consultation, plan). A class or a
 * webinar is one appointment carrying every seat's payment, so its cancel and
 * re-time never ask this: the disputed seat's own owed refund waits for the
 * dispute in the refund door and the retry sweep.
 *
 * Served by Dispute(paymentId,status) + Payment(appointmentId) indexes. No
 * admin bypass in v1 — TODO(#1319): allow an explicit privileged override.
 */
export async function hasActiveDisputeForAppointment(
  appointmentId: string,
): Promise<boolean> {
  return bookingIsFrozen(prisma, { appointmentId });
}
