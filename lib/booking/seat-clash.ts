/**
 * A learner's own class or webinar seat at the time of a new 1:1. It stops
 * the booking only until they confirm it; every other booking of theirs stops
 * it outright.
 */
import type { ParticipantStatus, Prisma } from "@prisma/client";

import { BookingRuleError } from "@/lib/booking/booking-rule-error";

export const SEAT_CLASH_UNCONFIRMED_MESSAGE =
  "You have a seat in a class or webinar at this time. Confirm that you want to book this session as well.";

export function seatClashUnconfirmedError(): BookingRuleError {
  return new BookingRuleError(
    "SEAT_CLASH_UNCONFIRMED",
    SEAT_CLASH_UNCONFIRMED_MESSAGE,
  );
}

/** The booking's opening history row carries this when the learner confirmed; payment capture reads it back. */
export const SEAT_CLASH_CONFIRMED_REASON =
  "Booked after confirming an overlap with another booking";

/** A seat still waiting for its payment is not one yet: its own capture would refuse the overlap. */
const TAKEN_SEAT_STATUSES: ParticipantStatus[] = ["CONFIRMED", "ATTENDED"];

/** Events this user only attends: hosting and co-hosting are never a seat. */
export function ownSeatWhere(userId: string): Prisma.AppointmentWhereInput {
  return {
    OR: [{ webinarId: { not: null } }, { classId: { not: null } }],
    participants: {
      some: { userId, role: "LEARNER", status: { in: TAKEN_SEAT_STATUSES } },
    },
  };
}

/** The same rule over a row already read with this user's participant rows. */
export function isOwnSeat(
  appointment: {
    webinarId: string | null;
    classId: string | null;
    participants: readonly { userId: string; role: string; status: string }[];
  },
  userId: string,
): boolean {
  return (
    (appointment.webinarId !== null || appointment.classId !== null) &&
    appointment.participants.some(
      (row) =>
        row.userId === userId &&
        row.role === "LEARNER" &&
        TAKEN_SEAT_STATUSES.some((status) => status === row.status),
    )
  );
}
