/**
 * How many of a class's sessions fall on each day of its scheduling zone. Pure
 * and free of server imports: the make-up picker and the in-transaction cap
 * (`assertClassDailyCap`) count with it, so they agree on which day is full.
 */

import { isDeadOccurrence } from "@/lib/appointments/occurrences";
import { MAX_CLASS_SESSIONS_PER_DAY } from "@/utils/scheduling-engine/sessionCaps";
import { ScheduleCalculationService } from "@/utils/scheduling-engine/ScheduleCalculationService";

export interface CountedClassSession {
  id: string;
  startsAt: Date | string;
  completionStatus?: string | null;
  deletedAt?: Date | string | null;
  isTentative?: boolean | null;
}

/** A confirmed session that still holds its time counts toward its day. */
export const holdsItsDay = (session: CountedClassSession): boolean =>
  !session.isTentative && !isDeadOccurrence(session);

/** Each scheduling-zone day (`yyyy-MM-dd`) of `starts`, with how many fall on it. */
export function classSessionsPerDay(
  starts: readonly (Date | string)[],
  zone: string,
): Map<string, number> {
  const perDay = new Map<string, number>();
  for (const startsAt of starts) {
    const day = ScheduleCalculationService.dayKey(new Date(startsAt), zone);
    perDay.set(day, (perDay.get(day) ?? 0) + 1);
  }
  return perDay;
}

/** The scheduling-zone days on which the class takes no further session. */
export function fullClassDays(
  sessions: readonly CountedClassSession[],
  zone: string,
): Set<string> {
  const perDay = classSessionsPerDay(
    sessions.filter(holdsItsDay).map((session) => session.startsAt),
    zone,
  );
  return new Set(
    [...perDay]
      .filter(([, count]) => count >= MAX_CLASS_SESSIONS_PER_DAY)
      .map(([day]) => day),
  );
}
