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

/** Back-to-back session starts on [fromMs, toMs) that also end by `endMs`. */
function startsOn(
  free: readonly TimeSpan[],
  day: { fromMs: number; toMs: number },
  endMs: number,
  sessionMs: number,
): number[] {
  const starts: number[] = [];
  for (const span of free) {
    const lastEnd = Math.min(span.endMs, endMs);
    let at = ceilAtom(Math.max(span.startMs, day.fromMs));
    while (at < day.toMs && at + sessionMs <= lastEnd) {
      starts.push(at);
      at += sessionMs;
    }
  }
  return starts;
}

/**
 * How many owed sessions fit in `free` together, one a day per plan. The week
 * that ends first is placed first, on its days with the most room left, so a
 * day with a single opening is kept for a plan that needs it.
 */
export function countOwedThatFit(
  free: readonly TimeSpan[],
  owed: readonly OwedWeek[],
): number {
  let left = [...free];
  let fits = 0;
  const order = [...owed].sort((a, b) => a.toMs - b.toMs || b.count - a.count);
  for (const week of order) {
    const sessionMs = week.sessionMinutes * 60_000;
    const days = zoneDayBoundaries(week.fromMs, week.zone, 7);
    const openings = days
      .slice(0, -1)
      .map((fromMs, i) => ({ fromMs, toMs: days[i + 1] }))
      .filter(
        (day) =>
          !week.placedStarts.some((at) => at >= day.fromMs && at < day.toMs),
      )
      .map((day) =>
        startsOn(
          left,
          {
            fromMs: Math.max(day.fromMs, week.fromMs),
            toMs: Math.min(day.toMs, week.toMs),
          },
          week.toMs,
          sessionMs,
        ),
      )
      .filter((starts) => starts.length > 0)
      .sort((a, b) => b.length - a.length)
      .slice(0, week.count);
    fits += openings.length;
    left = subtractSpans(
      left,
      openings.map(([startMs]) => ({ startMs, endMs: startMs + sessionMs })),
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
