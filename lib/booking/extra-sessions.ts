/**
 * An extra session: a free session its host adds to a sold class or mentorship. It is a booking of its own with one
 * session, linked by `extraOf` to the sold one, whose hosts, seats and rules it follows. Nothing is owed on it.
 */
import type { SessionOutcomeVerdict } from "./session-outcome";

/** The booking whose hosts, seats and status govern this one: an extra's parent, any other booking itself. */
export function governingBooking<P extends object, T extends P>(
  appointment: T & { extraOf?: P | null },
): P {
  return appointment.extraOf ?? appointment;
}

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
