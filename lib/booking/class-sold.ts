/**
 * What a class sold, from the session numbers its live paid seats store. A sold class is measured by it, never by
 * its plan's current total, which a later edit may change. With no such seat the plan is the measure.
 */
import type { Prisma } from "@prisma/client";

import { paidParticipant } from "./participants";

interface SoldSeat {
  sessionsSold: readonly number[];
}

/**
 * The seats that count: the learners class end pays, a free seat included. One still at checkout, given back or
 * being refunded bought nothing the class still owes.
 */
export const soldSeatsRead = () =>
  ({
    where: { role: "LEARNER", ...paidParticipant() },
    select: { sessionsSold: true },
  }) satisfies Prisma.Appointment$participantsArgs;

/** The distinct session numbers the seats bought. */
export const soldSessionNumbers = (
  seats: readonly SoldSeat[],
): ReadonlySet<number> => new Set(seats.flatMap((seat) => seat.sessionsSold));

/** How many sessions the class runs: a late joiner's seat also holds its last number, so that is the count. */
export const soldClassSize = (
  seats: readonly SoldSeat[],
  planSessions: number,
): number => Math.max(0, ...soldSessionNumbers(seats)) || planSessions;

/** {@link soldClassSize} from a booking page's own live seats. */
export const soldClassSizeOf = (
  liveSeats: readonly (SoldSeat & { role: string; status: string })[],
  planSessions: number,
): number =>
  soldClassSize(
    liveSeats.filter(
      (seat) => seat.role === "LEARNER" && seat.status !== "HELD",
    ),
    planSessions,
  );
