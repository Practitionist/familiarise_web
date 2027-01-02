// A class's sessions counted against its plan, for the host's list row, the
// details header and the scheduling grid.

import { formatDayLabel } from "@/lib/time/display";
import { formatInViewerZone } from "@/lib/time/viewer-zone";
import { isDeadOccurrence, isOccurrenceOver } from "./occurrences";
import type { OccurrenceVM } from "./view-model";

type MaybeDate = Date | string | null;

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
    deletedAt?: MaybeDate;
  }[],
  planSessions: number,
): ClassProgress {
  const scheduled = occurrences.filter(
    (row) => !row.isTentative && !isDeadOccurrence(row),
  ).length;
  const total = Math.max(planSessions, scheduled);
  return { total, scheduled, toPlace: total - scheduled };
}

/** The session numbers the seats were sold that no session of the class holds, lowest first. */
export function undatedSoldNumbers(
  seats: readonly { sessionsSold: readonly number[] }[],
  held: readonly { ordinal: number }[],
): number[] {
  const taken = new Set(held.map((row) => row.ordinal));
  const sold = new Set(seats.flatMap((seat) => seat.sessionsSold));
  return [...sold].filter((n) => !taken.has(n)).sort((a, b) => a - b);
}

/**
 * The sessions a booking's live seats bought, and how many of them "Add dates" may still give a date. A held seat is
 * still at checkout. The button and the host's reminder both count by it.
 */
export function soldSessionCount(
  liveSeats: readonly {
    role: string;
    status: string;
    sessionsSold: readonly number[];
  }[],
  rows: readonly { ordinal: number; deletedAt?: Date | string | null }[],
): { sold: number; undated: number } {
  const seats = liveSeats.filter(
    (seat) => seat.role === "LEARNER" && seat.status !== "HELD",
  );
  const held = rows.filter((row) => !row.deletedAt);
  return {
    sold: undatedSoldNumbers(seats, []).length,
    undated: undatedSoldNumbers(seats, held).length,
  };
}

/** The days of a class's first and last session, each with its year when they differ; null while it has none. */
export function classRunDays(
  starts: readonly (Date | string | number)[],
  zone: string,
): { first: string; last: string } | null {
  if (starts.length === 0) return null;
  const times = starts.map((start) => new Date(start).getTime());
  const ends = [Math.min(...times), Math.max(...times)].map(
    (ms) => new Date(ms),
  );
  const years = ends.map((end) => formatInViewerZone(end, zone, "yyyy"));
  const [first, last] = ends.map((end, i) => {
    const day = formatDayLabel(end, { zone });
    return years[0] === years[1] ? day : `${day} ${years[i]}`;
  });
  return { first, last };
}

/** "First session Mon 4 Jan · last session Mon 29 Mar", said beside a class's plan. */
export function classRunLine(
  starts: readonly (Date | string | number)[],
  zone: string,
): string | null {
  const run = classRunDays(starts, zone);
  return run && `First session ${run.first} · last session ${run.last}`;
}

/**
 * Whether a class can still take sessions: live, unsold and inside its dates.
 * Only then is it counted against its plan; otherwise by the sessions it has.
 */
export function classTakesSessions(
  cls:
    | {
        status?: string | null;
        schedulingPeriodEndsAt?: MaybeDate;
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
 * A class counted by session number: the numbers the seat was sold, else every
 * live one. A voided session is never done, and its make-up shares its number.
 */
export function classSessionCount(
  sold: readonly number[] | null | undefined,
  rows: readonly { id: string; ordinal?: number }[],
  live: readonly OccurrenceVM[],
  now: Date,
): { total: number; completed: number } {
  const numberOf = new Map(rows.map((row) => [row.id, row.ordinal]));
  const keyOf = (s: OccurrenceVM) =>
    numberOf.get(s.occurrenceId) ?? s.occurrenceId;
  const mine = new Set<number | string>(
    sold?.length ? sold : live.map((s) => keyOf(s)),
  );
  const over = new Set(
    live
      .filter(
        (s) =>
          isOccurrenceOver(s, now) &&
          !s.parked &&
          s.completionStatus !== "VOIDED",
      )
      .map((s) => keyOf(s))
      .filter((n) => mine.has(n)),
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
