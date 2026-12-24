/**
 * An extra session: a free session its host adds to a sold class or mentorship. It is a booking of its own with one
 * session, linked by `extraOf` to the sold one, whose hosts, seats and rules it follows. Nothing is owed on it.
 */
import type { AppointmentsType, Prisma } from "@prisma/client";

import type { SessionOutcomeVerdict } from "./session-outcome";

/** Every kind of booking that is sold or tried, so a new kind has to be placed here before it compiles. */
const SOLD_KINDS = Object.keys({
  CONSULTATION: true,
  MENTORSHIP: true,
  WEBINAR: true,
  CLASS: true,
  TRIAL: true,
} satisfies Record<
  Exclude<AppointmentsType, "EXTRA_SESSION">,
  true
>) as AppointmentsType[];

/**
 * A session held as sold: the public "sessions held" numbers leave the free extras out. Named by the kinds it counts,
 * because public pages are built before the database has a new kind or column.
 */
export const SOLD_SESSIONS_HELD_WHERE = {
  completionStatus: "COMPLETED",
  deletedAt: null,
  appointment: { appointmentType: { in: SOLD_KINDS } },
} satisfies Prisma.AppointmentOccurrenceWhereInput;

/** The booking whose hosts, seats and status govern this one: an extra's parent, any other booking itself. */
export function governingBooking<P extends object, T extends P>(
  appointment: T & { extraOf?: P | null },
): P {
  return appointment.extraOf ?? appointment;
}

/**
 * The appointment with its parent's class or mentorship in the place of its own, so a reader that looks for the plan
 * finds the parent's. Its id stays its own; seats and disputes are read on {@link governingBooking}.
 */
export function withParentPlan<
  C,
  M,
  T extends {
    class?: C;
    mentorship?: M;
    extraOf?: { class?: C; mentorship?: M } | null;
  },
>(appointment: T): T {
  const { extraOf } = appointment;
  return extraOf
    ? { ...appointment, class: extraOf.class, mentorship: extraOf.mentorship }
    : appointment;
}

/**
 * The bookings that match, each with its extra sessions. Every job that takes a person out of a booking's rooms, or
 * puts them back, finds the rooms through this, so an extra's room follows the seat or the team place on its parent.
 */
export const withExtraSessions = (booking: Prisma.AppointmentWhereInput) =>
  ({
    OR: [booking, { extraOf: { is: booking } }],
  }) satisfies Prisma.AppointmentWhereInput;

/**
 * How an extra closes once it is over: always completed, with whether anybody came for display. It is never void,
 * no-show or parked, so no refund, strike, make-up or review can start from it.
 */
export function extraSessionVerdict(
  presences: readonly { userId: string }[],
  unreadable: boolean,
): SessionOutcomeVerdict {
  const ran = presences.length > 0 ? "HELD" : "NOBODY_JOINED";
  return {
    outcome: unreadable ? "INCONCLUSIVE" : ran,
    completionStatus: "COMPLETED",
    deliveredMinutes: null,
    lostMinutes: null,
    hostAttributed: false,
  };
}
