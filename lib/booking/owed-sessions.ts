/**
 * Do the paid mentorship sessions still without a time fit the expert's open
 * hours? Plans share those hours, so each can look placeable alone while
 * together they are not.
 */

import type { Tx } from "@/lib/prisma";
import {
  planWeekNumber,
  planWeekStartsAt,
  soldSessionMinutes,
  soldTermsOf,
  subscriptionEntitlement,
  subscriptionPlanEnd,
} from "@/lib/booking/entitlement";
import {
  subtractSpans,
  zoneDayBoundaries,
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
  /** Starts of the plan's sessions already placed this week: those days are taken. */
  placedStarts: readonly number[];
}

const ceilAtom = (ms: number) =>
  Math.ceil(ms / SCHEDULING_INTERVAL_MS) * SCHEDULING_INTERVAL_MS;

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

/** The days a plan week can still take a session on, each with the starts it could use. */
function openDaysOf(
  week: OwedWeek,
  starts: readonly number[],
  sessionMs: number,
): number[][] {
  const days = zoneDayBoundaries(week.fromMs, week.zone, 7);
  return days
    .slice(0, -1)
    .map((dayMs, i) => ({ dayMs, nextMs: days[i + 1] }))
    .filter(
      ({ dayMs, nextMs }) =>
        !week.placedStarts.some((at) => at >= dayMs && at < nextMs),
    )
    .map(({ dayMs, nextMs }) =>
      starts.filter(
        (at) =>
          at >= Math.max(dayMs, week.fromMs) &&
          at < nextMs &&
          at + sessionMs <= week.toMs,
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

/**
 * How many owed sessions fit in `free` together, one a day per plan. Longer
 * sessions are placed first, because fewer openings can hold them.
 */
export function countOwedThatFit(
  free: readonly TimeSpan[],
  owed: readonly OwedWeek[],
): number {
  let left = [...free];
  let fits = 0;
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
    fits += placed.length;
    left = subtractSpans(
      left,
      placed
        .sort((a, b) => a - b)
        .map((startMs) => ({ startMs, endMs: startMs + sessionMs })),
    );
  }
  return fits;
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
    const planEndMs = subscriptionPlanEnd(row).getTime();
    let remaining = subscriptionEntitlement({
      ...plan,
      occurrences,
      planEndsAt: row.planEndsAt,
      now,
    }).remaining;
    const heldStarts = occurrences
      .filter(
        (o) =>
          !o.deletedAt &&
          !o.isTentative &&
          o.completionStatus !== "CANCELLED" &&
          o.completionStatus !== "RESCHEDULED",
      )
      .map((o) => o.startsAt.getTime());

    const weeks: OwedWeek[] = [];
    for (let k = planWeekNumber(plan, now) - 1; remaining > 0; k += 1) {
      const weekStartMs = planWeekStartsAt(plan, k).getTime();
      if (!(weekStartMs < Math.min(planEndMs, untilMs))) break;
      const weekEndMs = planWeekStartsAt(plan, k + 1).getTime();
      const placedStarts = heldStarts.filter(
        (at) => at >= weekStartMs && at < weekEndMs,
      );
      const count = Math.min(
        Math.max(0, plan.sessionsPerWeek - placedStarts.length),
        remaining,
      );
      const fromMs = Math.max(
        weekStartMs,
        row.schedulingPeriodStartsAt.getTime(),
        notBeforeMs,
      );
      const toMs = Math.min(weekEndMs, planEndMs);
      if (count > 0 && fromMs < toMs) {
        weeks.push({
          fromMs,
          toMs,
          zone: row.schedulingTimezone,
          sessionMinutes: soldSessionMinutes(row),
          count,
          placedStarts,
        });
        remaining -= count;
      }
    }
    return weeks;
  });
}
