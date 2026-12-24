// Which sessions of a webinar or class a seat's buyer must be free for.

import { isDeadOccurrence } from "@/lib/appointments/occurrences";
import {
  classSessionsSold,
  type EnrolmentSession,
} from "@/lib/booking/class-enrolment";

/** The sessions checkout checks against the buyer's calendar: those the seat is sold at `now`, as the capture reads them. */
export function seatSessionsToClear<
  T extends EnrolmentSession & { endsAt: Date },
>(sessions: readonly T[], now: Date): T[] {
  const sold = new Set(classSessionsSold(sessions, now).sold);
  const numbers = new Set([...sold].map((session) => session.ordinal));
  return sessions.filter(
    (session) =>
      session.endsAt > now &&
      // A cancelled session holds no time; its make-up is a row of its own.
      session.completionStatus !== "CANCELLED" &&
      // The capture reads every live row of a sold number, a voided session's first time included.
      (sold.has(session) ||
        (!isDeadOccurrence(session) && numbers.has(session.ordinal))),
  );
}
