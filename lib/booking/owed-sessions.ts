/**
 * Do the paid mentorship sessions still without a time fit the expert's open
 * hours? Plans share those hours, so each can look placeable alone while
 * together they are not.
 */

import type { Tx } from "@/lib/prisma";
import {
  holdsPlanWeek,
  planWeekNumber,
  planWeekStartsAt,
  soldSessionMinutes,
  soldTermsOf,
  mentorshipEntitlement,
  mentorshipPlanEnd,
} from "@/lib/booking/entitlement";
import {
  openPlanDays,
  subtractSpans,
  type TimeSpan,
} from "@/lib/booking/feasibility";
import { heldPlanWhere } from "@/lib/booking/plan-demand";
import { SCHEDULING_INTERVAL_MS } from "@/lib/appointments/occurrences";

/** Sessions one plan still owes in one of its weeks. */
export interface OwedWeek {
  /** The part of the plan week still ahead; a session starts and ends inside it. */
  fromMs: number;
  toMs: number;
  zone: string;
  sessionMinutes: number;
  count: number;
  /** Starts of the plan's sessions already placed: their days are taken. */
  placedStarts: readonly number[];
}

const ceilAtom = (ms: number) =>
  Math.ceil(ms / SCHEDULING_INTERVAL_MS) * SCHEDULING_INTERVAL_MS;

const floorAtom = (ms: number) =>
  Math.floor(ms / SCHEDULING_INTERVAL_MS) * SCHEDULING_INTERVAL_MS;

/** Back-to-back session starts in the open time. */
function startsIn(
  free: readonly TimeSpan[],
  fromMs: number,
  sessionMs: number,
): number[] {
  const starts: number[] = [];
  for (const span of free) {
    let at = ceilAtom(Math.max(span.startMs, fromMs));
    while (at + sessionMs <= span.endMs) {
      starts.push(at);
      at += sessionMs;
    }
  }
  return starts;
}

/** An owed week with the days it can still take a session on. */
type PlanWeekDays = OwedWeek & { days: readonly TimeSpan[] };

/** The starts a plan week could use on each of its days; a day with none is left out. */
function openDaysOf(
  week: PlanWeekDays,
  starts: readonly number[],
  sessionMs: number,
): number[][] {
  return week.days
    .map((day) =>
      starts.filter(
        (at) =>
          at >= day.startMs && at < day.endMs && at + sessionMs <= week.toMs,
      ),
    )
    .filter((day) => day.length > 0);
}

/** What one search for a place has already tried. */
interface Tried {
  starts: Set<number>;
  weeks: Set<number>;
}

/**
 * The most sessions of one length that fit together: a session already given a
 * start moves to another when that makes room for one more.
 */
function placeSessions(
  weeks: readonly { count: number; days: readonly number[][] }[],
): number[] {
  const takenBy = new Map<number, { week: number; day: number }>();
  const usedDays = weeks.map(() => new Set<number>());

  const seatOnDay = (week: number, day: number, tried: Tried): boolean => {
    for (const start of weeks[week].days[day]) {
      if (tried.starts.has(start)) continue;
      tried.starts.add(start);
      const holder = takenBy.get(start);
      if (holder && !moveAway(holder, tried)) continue;
      takenBy.set(start, { week, day });
      return true;
    }
    return false;
  };
  const seat = (week: number, tried: Tried): boolean => {
    if (tried.weeks.has(week)) return false;
    tried.weeks.add(week);
    return weeks[week].days.some((_, day) => {
      if (usedDays[week].has(day) || !seatOnDay(week, day, tried)) return false;
      usedDays[week].add(day);
      return true;
    });
  };
  const moveAway = (
    holder: { week: number; day: number },
    tried: Tried,
  ): boolean => {
    if (seatOnDay(holder.week, holder.day, tried)) return true;
    if (!seat(holder.week, tried)) return false;
    usedDays[holder.week].delete(holder.day);
    return true;
  };

  weeks.forEach(({ count }, week) => {
    for (let n = 0; n < count; n += 1) {
      if (!seat(week, { starts: new Set(), weeks: new Set() })) break;
    }
  });
  return [...takenBy.keys()];
}

/** The search: one length at a time, on back-to-back starts. */
function searchPlacement(
  free: readonly TimeSpan[],
  owed: readonly PlanWeekDays[],
): TimeSpan[] {
  let left = [...free];
  const taken: TimeSpan[] = [];
  const lengths = [...new Set(owed.map((week) => week.sessionMinutes))].sort(
    (a, b) => b - a,
  );
  for (const minutes of lengths) {
    const sessionMs = minutes * 60_000;
    const weeks = owed.filter((week) => week.sessionMinutes === minutes);
    const starts = startsIn(
      left,
      Math.min(...weeks.map((week) => week.fromMs)),
      sessionMs,
    );
    const placed = placeSessions(
      weeks.map((week) => ({
        count: week.count,
        days: openDaysOf(week, starts, sessionMs),
      })),
    );
    taken.push(
      ...placed.map((startMs) => ({ startMs, endMs: startMs + sessionMs })),
    );
    left = subtractSpans(free, taken);
  }
  return taken;
}

/** The earliest half-hour start on [fromMs, dayEndMs) that fits `sessionMs`. */
function earliestStart(
  spans: readonly TimeSpan[],
  fromMs: number,
  dayEndMs: number,
  sessionMs: number,
): number | null {
  for (const span of spans) {
    const start = ceilAtom(Math.max(span.startMs, fromMs));
    if (start >= dayEndMs) break;
    if (start + sessionMs <= span.endMs) return start;
  }
  return null;
}

/** Each plan in turn on the earliest time of each of its days; a start may follow a gap. */
function earliestPlacement(
  free: readonly TimeSpan[],
  owed: readonly PlanWeekDays[],
): TimeSpan[] {
  const taken: TimeSpan[] = [];
  for (const week of owed) {
    const sessionMs = week.sessionMinutes * 60_000;
    let due = week.count;
    for (const day of week.days) {
      if (due === 0) break;
      const startMs = earliestStart(
        subtractSpans(free, taken),
        day.startMs,
        day.endMs,
        sessionMs,
      );
      if (startMs === null || startMs + sessionMs > week.toMs) continue;
      taken.push({ startMs, endMs: startMs + sessionMs });
      due -= 1;
    }
  }
  return taken;
}

/** Orders owed weeks by their own facts, so the hours they take never depend on read order. */
function byOwnFacts(a: OwedWeek, b: OwedWeek): number {
  const rest = (week: OwedWeek) =>
    JSON.stringify([
      week.count,
      week.zone,
      week.placedStarts.toSorted((x, y) => x - y),
    ]);
  return (
    b.sessionMinutes - a.sessionMinutes ||
    a.fromMs - b.fromMs ||
    a.toMs - b.toMs ||
    rest(a).localeCompare(rest(b))
  );
}

/**
 * The time in `free` the owed sessions take together, one a day per plan and
 * longest first, because fewer openings hold a long one. Neither placement always
 * finds the most, so the better one counts.
 */
export function placeOwedSessions(
  free: readonly TimeSpan[],
  owed: readonly OwedWeek[],
): TimeSpan[] {
  return placeWeeks(free, withDays(owed));
}

const withDays = (owed: readonly OwedWeek[]): PlanWeekDays[] =>
  owed
    .toSorted(byOwnFacts)
    .map((week) => ({ ...week, days: openPlanDays(week) }));

function placeWeeks(
  free: readonly TimeSpan[],
  weeks: readonly PlanWeekDays[],
): TimeSpan[] {
  const searched = searchPlacement(free, weeks);
  const earliest = earliestPlacement(free, weeks);
  return earliest.length > searched.length ? earliest : searched;
}

/** The first and the last start of each open stretch of a day: a session there splits no open time. */
function edgeStarts(
  free: readonly TimeSpan[],
  day: TimeSpan,
  weekEndMs: number,
  sessionMs: number,
): number[] {
  return free.flatMap((span) => {
    const first = ceilAtom(Math.max(span.startMs, day.startMs));
    const last = floorAtom(
      Math.min(
        span.endMs - sessionMs,
        weekEndMs - sessionMs,
        day.endMs - SCHEDULING_INTERVAL_MS,
      ),
    );
    return last < first ? [] : [...new Set([first, last])];
  });
}

/** At least as many sessions of every length as `before` held. */
function holdsAsMany(
  after: readonly TimeSpan[],
  before: readonly TimeSpan[],
): boolean {
  const ofLength = (spans: readonly TimeSpan[], ms: number) =>
    spans.filter((span) => span.endMs - span.startMs === ms).length;
  return before.every(({ startMs, endMs }) => {
    const ms = endMs - startMs;
    return ofLength(after, ms) >= ofLength(before, ms);
  });
}

/**
 * Where one week's owed sessions can go so that a new plan gets time too: it keeps one
 * block a day for the new plan, as long as the sessions in `held` still fit around the
 * blocks kept, as many of each length. Null when it can keep none.
 */
export function placeOwedAround(
  free: readonly TimeSpan[],
  owed: readonly OwedWeek[],
  held: readonly TimeSpan[],
  buyer: {
    /** The new plan's open days of the week, and where that week ends. */
    days: readonly TimeSpan[];
    weekEndMs: number;
    sessionMs: number;
    sessions: number;
  },
): TimeSpan[] | null {
  const weeks = withDays(owed);
  const kept: TimeSpan[] = [];
  let placed: TimeSpan[] | null = null;
  for (const day of buyer.days) {
    if (kept.length >= buyer.sessions) break;
    const left = subtractSpans(free, kept);
    for (const startMs of edgeStarts(
      left,
      day,
      buyer.weekEndMs,
      buyer.sessionMs,
    )) {
      const block = { startMs, endMs: startMs + buyer.sessionMs };
      const around = placeWeeks(subtractSpans(left, [block]), weeks);
      if (!holdsAsMany(around, held)) continue;
      kept.push(block);
      placed = around;
      break;
    }
  }
  return placed;
}

/** How many owed sessions fit in `free` together. */
export function countOwedThatFit(
  free: readonly TimeSpan[],
  owed: readonly OwedWeek[],
): number {
  return placeOwedSessions(free, owed).length;
}

/** Every paid plan's owed weeks that start before `untilMs`. */
export async function readOwedWeeks(
  db: Pick<Tx, "mentorship">,
  params: {
    expertProfileId: string;
    notBeforeMs: number;
    untilMs: number;
    now: Date;
  },
): Promise<OwedWeek[]> {
  const { notBeforeMs, untilMs, now } = params;
  // join-loading: allow shared helper whose client can be a transaction
  const rows = await db.mentorship.findMany({
    where: {
      AND: [
        heldPlanWhere(params.expertProfileId, now),
        {
          appointment: {
            payments: { some: { paymentStatus: "SUCCEEDED", deletedAt: null } },
          },
        },
      ],
      schedulingPeriodStartsAt: { lt: new Date(untilMs) },
      OR: [{ planEndsAt: null }, { planEndsAt: { gt: now } }],
    },
    select: {
      schedulingPeriodStartsAt: true,
      schedulingTimezone: true,
      planEndsAt: true,
      sessionsTotal: true,
      sessionsPerWeek: true,
      sessionMinutes: true,
      sessionsRefunded: true,
      mentorshipPlan: {
        select: {
          totalSessions: true,
          sessionsPerWeek: true,
          durationInMonths: true,
          sessionDurationInHours: true,
        },
      },
      appointment: {
        select: {
          occurrences: {
            select: {
              startsAt: true,
              endsAt: true,
              completionStatus: true,
              isTentative: true,
              deletedAt: true,
            },
          },
        },
      },
    },
  });

  return rows.flatMap((row) => {
    const occurrences = row.appointment?.occurrences ?? [];
    const plan = {
      ...soldTermsOf(row),
      schedulingPeriodStartsAt: row.schedulingPeriodStartsAt,
      schedulingTimezone: row.schedulingTimezone,
    };
    const planEndMs = mentorshipPlanEnd(row).getTime();
    let remaining = mentorshipEntitlement({
      ...plan,
      occurrences,
      planEndsAt: row.planEndsAt,
      now,
    }).remaining;
    const heldStarts = occurrences
      .filter(holdsPlanWeek)
      .map((o) => o.startsAt.getTime());

    const weeks: OwedWeek[] = [];
    const stopMs = Math.min(planEndMs, untilMs);
    let k = planWeekNumber(plan, now) - 1;
    let weekStartMs = planWeekStartsAt(plan, k).getTime();
    while (remaining > 0 && weekStartMs < stopMs) {
      const weekEndMs = planWeekStartsAt(plan, k + 1).getTime();
      const placedStarts = heldStarts.filter(
        (at) => at >= weekStartMs && at < weekEndMs,
      );
      const fromMs = Math.max(
        weekStartMs,
        row.schedulingPeriodStartsAt.getTime(),
        notBeforeMs,
      );
      const usable = {
        fromMs,
        toMs: Math.min(weekEndMs, planEndMs),
        zone: row.schedulingTimezone,
        placedStarts,
      };
      // A plan takes one session a day, so more hours never help past its open days.
      const count = Math.min(
        Math.max(0, plan.sessionsPerWeek - placedStarts.length),
        remaining,
        openPlanDays(usable).length,
      );
      if (count > 0) {
        weeks.push({
          ...usable,
          sessionMinutes: soldSessionMinutes(row),
          count,
        });
        remaining -= count;
      }
      k += 1;
      weekStartMs = weekEndMs;
    }
    return weeks;
  });
}
