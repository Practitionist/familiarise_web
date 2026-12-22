// Which sessions of a webinar or class a seat's buyer must be free for.

import { isDeadOccurrence } from "@/lib/appointments/occurrences";
import {
  classSessionsSold,
  type EnrolmentSession,
} from "@/lib/booking/class-enrolment";

/** The sessions checkout checks against the buyer's calendar: those the seat is sold at `now`, and those the capture reads. */
export function seatSessionsToClear<
  T extends EnrolmentSession & { endsAt: Date },
>(sessions: readonly T[], now: Date): T[] {
  const sold = new Set(classSessionsSold(sessions, now).sold);
  return sessions.filter(
    (session) =>
      session.endsAt > now &&
      // A cancelled session holds no time; its make-up is a row of its own.
      session.completionStatus !== "CANCELLED" &&
      // A session under way is not sold, but the capture would refuse and refund a buyer busy during it.
      (sold.has(session) || !isDeadOccurrence(session)),
  );
}
