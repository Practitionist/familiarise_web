// A class's sessions counted against its plan, for the host's list row, the
// details header and the scheduling grid.

import { isDeadOccurrence, isOccurrenceOver } from "./occurrences";
import type { OccurrenceVM } from "./view-model";

export interface ClassProgress {
  /** The plan's total, or the scheduled count when sessions were added beyond it. */
  total: number;
  /** Live sessions that hold a confirmed time. */
  scheduled: number;
  /** Sessions the plan still has to place. */
  toPlace: number;
}

/** The count the allocator uses: a tentative, cancelled or tombstoned session is not scheduled. */
export function classProgress(
  occurrences: readonly {
    isTentative?: boolean | null;
    completionStatus?: string | null;
    deletedAt?: Date | string | null;
  }[],
  planSessions: number,
): ClassProgress {
  const scheduled = occurrences.filter(
    (row) => !row.isTentative && !isDeadOccurrence(row),
  ).length;
  const total = Math.max(planSessions, scheduled);
  return { total, scheduled, toPlace: total - scheduled };
}

/**
 * Whether a class can still take sessions: live, unsold and inside its dates.
 * Only then is it counted against its plan; otherwise by the sessions it has.
 */
export function classTakesSessions(
  cls:
    | {
        status?: string | null;
        schedulingPeriodEndsAt?: Date | string | null;
      }
    | null
    | undefined,
  liveSeats: number,
  now: Date,
): boolean {
  if (!cls || liveSeats > 0) return false;
  if (cls.status !== "DRAFT" && cls.status !== "SCHEDULED") return false;
  return (
    !cls.schedulingPeriodEndsAt ||
    new Date(cls.schedulingPeriodEndsAt).getTime() > now.getTime()
  );
}

/**
 * A learner's own class count: the session numbers their seat was sold, and
 * how many of those are over. Null for a seat that stores no numbers, which is
 * counted by the class's sessions.
 */
export function seatProgress(
  sold: readonly number[] | null | undefined,
  rows: readonly { id: string; ordinal?: number }[],
  live: readonly OccurrenceVM[],
  now: Date,
): { total: number; completed: number } | null {
  if (!sold?.length) return null;
  const numberOf = new Map(rows.map((row) => [row.id, row.ordinal]));
  const mine = new Set(sold);
  const over = new Set(
    live
      // A voided session was not given to them; its make-up carries its number.
      .filter(
        (s) =>
          isOccurrenceOver(s, now) &&
          !s.parked &&
          s.completionStatus !== "VOIDED",
      )
      .map((s) => numberOf.get(s.occurrenceId))
      .filter((n) => n !== undefined && mine.has(n)),
  );
  return { total: mine.size, completed: over.size };
}

interface GroupCount {
  total: number;
  completed: number;
  scheduled?: number;
}

/** "25 of 36 scheduled · 11 left": the row and the planning page say it alike. */
export function classScheduledLine(scheduled: number, total: number): string {
  return `${scheduled} of ${total} scheduled · ${total - scheduled} left`;
}

/** The list row's count: how much of the plan has a time while some is missing, else done over total. */
export function groupProgressLabel(group: GroupCount): string {
  return group.scheduled !== undefined && group.scheduled < group.total
    ? classScheduledLine(group.scheduled, group.total)
    : `${group.completed} of ${group.total} sessions done`;
}

/** The details header's count for a host's class. */
export function hostClassCountLine(
  group: GroupCount & { scheduled: number },
): string {
  const completed =
    group.completed > 0 ? ` · ${group.completed} completed` : "";
  return `${group.scheduled} of ${group.total} sessions scheduled${completed}`;
}
