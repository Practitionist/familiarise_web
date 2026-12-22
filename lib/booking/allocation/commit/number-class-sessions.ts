// Keeps a class's session numbers in date order after a save, while the class
// has never had a learner seat.

import { Prisma } from "@prisma/client";
import type { Tx } from "@/lib/prisma";
import type { AppointmentWithSlots } from "@/lib/booking/allocation/types";

interface NumberedSession {
  id: string;
  ordinal: number;
  startsAt: Date;
  completionStatus: string;
  deletedAt: Date | null;
}

/** A row of these statuses ties its number to a miss, a make-up or a release. */
const TIES_ITS_NUMBER = new Set(["CANCELLED", "VOIDED", "RESCHEDULED"]);

/**
 * The date-order numbers of the rows whose number changes. A started or delivered
 * session keeps its own; a cancelled, voided or released row freezes them all.
 */
export function classSessionNumbers(
  rows: readonly NumberedSession[],
  now: Date,
): Map<string, number> {
  const changes = new Map<string, number>();
  const held = rows.filter((row) => !row.deletedAt);
  if (held.some((row) => TIES_ITS_NUMBER.has(row.completionStatus))) {
    return changes;
  }
  const isFixed = (row: NumberedSession) =>
    row.completionStatus !== "SCHEDULED" ||
    row.startsAt.getTime() <= now.getTime();
  const taken = new Set(held.filter(isFixed).map((row) => row.ordinal));
  const upcoming = held
    .filter((row) => !isFixed(row))
    .sort(
      (a, b) =>
        a.startsAt.getTime() - b.startsAt.getTime() || a.id.localeCompare(b.id),
    );
  let next = 1;
  for (const row of upcoming) {
    while (taken.has(next)) next += 1;
    if (row.ordinal !== next) changes.set(row.id, next);
    next += 1;
  }
  return changes;
}

/**
 * Writes those numbers on the rows `booking` carries. Two statements: the rows
 * leave their numbers first, so the live-ordinal unique index sees no duplicate.
 */
export async function numberClassSessionsInTx(
  tx: Pick<
    Tx,
    "appointmentParticipant" | "appointmentOccurrence" | "$executeRaw"
  >,
  booking: AppointmentWithSlots,
  now: Date = new Date(),
): Promise<void> {
  const changes = classSessionNumbers(booking.occurrences, now);
  if (changes.size === 0) return;
  // A seat, even a released one, stores the session numbers it was sold.
  const everSeated = await tx.appointmentParticipant.count({
    where: { appointmentId: booking.id, role: "LEARNER" },
  });
  if (everSeated > 0) return;

  const ids = [...changes.keys()];
  const numbers = [...changes.values()];
  await tx.appointmentOccurrence.updateMany({
    where: { id: { in: ids } },
    data: { ordinal: { multiply: -1 } },
  });
  await tx.$executeRaw(Prisma.sql`
    UPDATE "AppointmentOccurrence" o
    SET "ordinal" = v.n
    FROM unnest(${ids}::uuid[], ${numbers}::int4[]) AS v(id, n)
    WHERE o.id = v.id
  `);
  for (const row of booking.occurrences) {
    row.ordinal = changes.get(row.id) ?? row.ordinal;
  }
}
