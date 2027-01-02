/**
 * What a class sold, from the session numbers its live paid seats store. A sold class is measured by it, never by
 * its plan's current total, which a later edit may change. With no such seat the plan is the measure.
 */
import type { Prisma } from "@prisma/client";

import type { PrismaLike } from "@/lib/prisma";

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

/** {@link soldClassSize} read on its own, for a page that carries no other learner's seat. */
export async function readSoldClassSize(
  db: Pick<PrismaLike, "appointmentParticipant">,
  appointmentId: string,
  planSessions: number,
): Promise<number> {
  const { where, select } = soldSeatsRead();
  return soldClassSize(
    await db.appointmentParticipant.findMany({
      where: { appointmentId, ...where },
      select,
    }),
    planSessions,
  );
}

/**
 * How many sessions the class had when this seat was sold. A class is on sale only while every number has a row, so
 * the rows of that moment say it; the numbers sold by then stand in for a row deleted since.
 */
export async function classSizeWhenSold(
  db: Pick<PrismaLike, "appointmentParticipant" | "appointmentOccurrence">,
  seat: SoldSeat & {
    appointmentId: string;
    holdStartedAt: Date | null;
    createdAt: Date;
  },
): Promise<number> {
  const { appointmentId } = seat;
  const soldAt = seat.holdStartedAt ?? seat.createdAt;
  const rows = await db.appointmentOccurrence.aggregate({
    where: {
      appointmentId,
      createdAt: { lte: soldAt },
      OR: [{ deletedAt: null }, { deletedAt: { gt: soldAt } }],
    },
    _max: { ordinal: true },
  });
  const seats = await db.appointmentParticipant.findMany({
    where: {
      appointmentId,
      role: "LEARNER",
      OR: [
        { holdStartedAt: { lte: soldAt } },
        { holdStartedAt: null, createdAt: { lte: soldAt } },
      ],
    },
    select: { sessionsSold: true },
  });
  return Math.max(soldClassSize([seat, ...seats], 0), rows._max.ordinal ?? 0);
}
