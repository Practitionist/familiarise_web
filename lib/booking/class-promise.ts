/** Writes the weekly times a class promises, in the transaction that sets its dates. */
import type { Prisma } from "@prisma/client";

import { liveOccurrenceWhere } from "@/lib/appointments/occurrences";
import type { PatternRow } from "@/lib/booking/class-pattern";
import {
  promiseOf,
  toPromisedTimes,
  weeklyTimeOf,
} from "@/lib/booking/class-rhythm";
import type { Tx } from "@/lib/prisma";

const PROMISE_SELECT = {
  schedulingTimezone: true,
  promisedTimes: true,
  classPlan: {
    select: { sessionsPerWeek: true, sessionDurationInHours: true },
  },
} satisfies Prisma.ClassSelect;

/**
 * `pattern` is the weekly pattern the host saved; a day of it that no session falls on is not a promise. Without
 * one the promise is read from the class's own sessions.
 */
export async function storeClassPromise(
  tx: Pick<Tx, "appointmentOccurrence" | "class">,
  classId: string,
  pattern?: readonly PatternRow[],
): Promise<void> {
  const cls = await tx.class.findUnique({
    where: { id: classId },
    select: PROMISE_SELECT,
  });
  if (!cls) return;
  const sessions = await tx.appointmentOccurrence.findMany({
    where: {
      ...liveOccurrenceWhere,
      appointment: { classId, deletedAt: null },
    },
    select: { startsAt: true },
  });
  const starts = sessions.map((session) => session.startsAt);
  const zone = cls.schedulingTimezone;
  const days = new Set(starts.map((at) => weeklyTimeOf(at, zone).weekday));
  const kept = (pattern ?? []).filter((row) => days.has(row.weekday));
  const promisedTimes =
    kept.length > 0
      ? toPromisedTimes(kept)
      : promiseOf({
          starts,
          zone,
          perWeek: cls.classPlan.sessionsPerWeek,
          sessionMinutes: cls.classPlan.sessionDurationInHours * 60,
          stored: cls.promisedTimes,
        });
  await tx.class.updateMany({
    where: { id: classId },
    data: { promisedTimes },
  });
}

/** After a whole-series move the new starts are the promise; starts with no weekly rhythm leave the old one. */
export async function promiseMovedSeries(
  tx: Pick<Tx, "class">,
  classId: string,
  starts: readonly Date[],
): Promise<void> {
  const cls = await tx.class.findUnique({
    where: { id: classId },
    select: PROMISE_SELECT,
  });
  if (!cls) return;
  const promisedTimes = promiseOf({
    starts,
    zone: cls.schedulingTimezone,
    perWeek: cls.classPlan.sessionsPerWeek,
    sessionMinutes: cls.classPlan.sessionDurationInHours * 60,
    stored: cls.promisedTimes,
  });
  if (promisedTimes.length === 0) return;
  await tx.class.updateMany({
    where: { id: classId },
    data: { promisedTimes },
  });
}
