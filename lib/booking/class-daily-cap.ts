/**
 * A class meets at most `MAX_CLASS_SESSIONS_PER_DAY` times on one day of its
 * scheduling zone. The series move and the make-up both refuse through this.
 */

import type { Tx } from "@/lib/prisma";
import { MAX_CLASS_SESSIONS_PER_DAY } from "@/utils/scheduling-engine/sessionCaps";
import { BookingRuleError } from "./booking-rule-error";
import { classSessionsPerDay, holdsItsDay } from "./class-day-counts";

/**
 * Refuses when the class's confirmed sessions, less the ones moving and plus
 * the new starts, would put more than the cap on one scheduling-zone day.
 * `advice` ends the sentence with what the host can do instead.
 */
export async function assertClassDailyCap(
  tx: Pick<Tx, "appointmentOccurrence">,
  appointmentId: string,
  change: { movingIds: readonly string[]; starts: readonly Date[] },
  zone: string,
  advice: string,
): Promise<void> {
  const moving = new Set(change.movingIds);
  const rows = await tx.appointmentOccurrence.findMany({
    where: { appointmentId, deletedAt: null, isTentative: false },
    select: { id: true, startsAt: true, completionStatus: true },
  });
  const staying = rows.filter((row) => !moving.has(row.id) && holdsItsDay(row));
  const perDay = classSessionsPerDay(
    [...staying.map((row) => row.startsAt), ...change.starts],
    zone,
  );
  if ([...perDay.values()].some((n) => n > MAX_CLASS_SESSIONS_PER_DAY)) {
    throw new BookingRuleError(
      "EVENT_TIME_INVALID",
      `A class can meet at most ${MAX_CLASS_SESSIONS_PER_DAY} times a day. ${advice}`,
      400,
    );
  }
}
