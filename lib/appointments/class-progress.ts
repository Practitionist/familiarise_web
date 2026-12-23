// A class's sessions counted against its plan, for the host's list row, the
// details header and the scheduling grid.

import { isDeadOccurrence } from "./occurrences";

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
    : `${group.completed}/${group.total} sessions`;
}

/** The details header's count for a host's class. */
export function hostClassCountLine(
  group: GroupCount & { scheduled: number },
): string {
  const completed =
    group.completed > 0 ? ` · ${group.completed} completed` : "";
  return `${group.scheduled} of ${group.total} sessions scheduled${completed}`;
}
