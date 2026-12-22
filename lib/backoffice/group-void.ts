import type { OccurrenceOutcome } from "@prisma/client";

import prisma from "@/lib/prisma";
import { assertTypedConfirm } from "@/lib/backoffice/typed-confirm-door";
import { voidWord } from "@/lib/backoffice/void-word";
import {
  missedSessionClaim,
  PAID_SEAT_PAYMENT_WHERE,
  seatsOfPayments,
} from "@/lib/booking/seat-session";
import { occurrenceRefundKey } from "@/lib/booking/class-sessions";
import {
  paymentReturnsSession,
  SESSION_RETURNS_SELECT,
} from "@/lib/booking/session-number-refunds";
import type { VoidImpact } from "@/schemas/backoffice/door-impact";

/** What a void of this session leaves the settle job to do, by the job's own seat match and claim. */
export async function readVoidImpact(
  occurrenceId: string,
): Promise<VoidImpact | null> {
  const session = await prisma.appointmentOccurrence.findUnique({
    where: { id: occurrenceId },
    select: {
      appointmentId: true,
      startsAt: true,
      ordinal: true,
      appointment: { select: { classId: true } },
    },
  });
  if (!session) return null;
  const { appointmentId } = session;
  const payments = await prisma.payment.findMany({
    where: { ...PAID_SEAT_PAYMENT_WHERE, appointmentId },
    select: {
      id: true,
      userId: true,
      createdAt: true,
      paymentIntent: true,
      ...SESSION_RETURNS_SELECT,
    },
  });
  const seats = await seatsOfPayments(prisma, appointmentId, payments);
  const isClass = !!session.appointment.classId;
  // A class seat's sold session is refunded once, whichever occurrence of its number the refund named.
  const carriers = await prisma.appointmentOccurrence.findMany({
    where: { appointmentId, ordinal: session.ordinal },
    select: { id: true },
  });
  const carried = new Set(carriers.map((o) => o.id));
  const impact: VoidImpact = { refundedSeats: 0, reviewSeats: 0 };
  for (const payment of payments) {
    const seat = seats.get(payment.id);
    const claim = seat
      ? missedSessionClaim({ ...session, isClass }, seat, payment)
      : "none";
    if (claim === "none") continue;
    if (claim !== "refund") impact.reviewSeats += 1;
    else if (
      !isClass ||
      !paymentReturnsSession(
        payment,
        carried,
        occurrenceRefundKey(occurrenceId, payment.id),
      )
    )
      impact.refundedSeats += 1;
  }
  return impact;
}

/**
 * Refuses the outcome that voids a class or webinar session, set or confirmed, without the typed REFUND.
 * What the booking is never changes, so the check holds for the write after it.
 */
export async function assertGroupVoidConfirmed(input: {
  occurrenceId: string;
  outcome: OccurrenceOutcome;
  confirm?: string;
}): Promise<void> {
  if (!voidWord(true, input.outcome)) return;
  const session = await prisma.appointmentOccurrence.findUnique({
    where: { id: input.occurrenceId },
    select: { appointment: { select: { classId: true, webinarId: true } } },
  });
  // A session that does not exist is the door's own refusal.
  const { classId, webinarId } = session?.appointment ?? {};
  const word = voidWord(Boolean(classId ?? webinarId), input.outcome);
  if (word) assertTypedConfirm(input.confirm, word, true);
}
