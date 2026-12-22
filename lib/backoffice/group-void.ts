import type { OccurrenceOutcome } from "@prisma/client";

import prisma from "@/lib/prisma";
import { assertTypedConfirm } from "@/lib/backoffice/typed-confirm-door";
import { voidWord } from "@/lib/backoffice/void-word";
import {
  PAID_SEAT_PAYMENT_WHERE,
  SEAT_HELD_SESSION_SELECT,
  seatHeldSession,
} from "@/lib/booking/seat-session";
import type { VoidImpact } from "@/schemas/backoffice/door-impact";

const SEAT_STATUSES = ["HELD", "CONFIRMED", "ATTENDED"] as const;

/** The seats a void of this session can refund: paid, by the learner or an organisation, and holding the session. */
export async function readVoidImpact(
  occurrenceId: string,
): Promise<VoidImpact | null> {
  const session = await prisma.appointmentOccurrence.findUnique({
    relationLoadStrategy: "join",
    where: { id: occurrenceId },
    select: {
      startsAt: true,
      ordinal: true,
      appointment: {
        select: {
          classId: true,
          participants: {
            where: {
              role: "LEARNER",
              status: { in: [...SEAT_STATUSES] },
              payment: { is: PAID_SEAT_PAYMENT_WHERE },
            },
            select: SEAT_HELD_SESSION_SELECT,
          },
        },
      },
    },
  });
  if (!session) return null;
  const { classId, participants } = session.appointment;
  const paidSeats = participants.filter((seat) =>
    seatHeldSession(seat, {
      startsAt: session.startsAt,
      ordinal: session.ordinal,
      isClass: !!classId,
    }),
  ).length;
  return { paidSeats };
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
