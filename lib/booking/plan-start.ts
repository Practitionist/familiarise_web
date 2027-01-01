/**
 * Where a mentorship being sold starts, and how many of its first weeks' sessions fit from there.
 * The allocator opens week 2 only once week 1 is full or over, so a plan whose first week has no free
 * time could place nothing in its first 48 hours: it starts in the first later week that has some.
 */

import {
  assessFeasibility,
  planRoom,
  purchaseFeasibilityWeeks,
  readFeasibilitySpans,
  zoneDayBoundaries,
} from "@/lib/booking/feasibility";
import {
  purchaseTermsOf,
  type PurchasePlanShape,
} from "@/lib/booking/entitlement";
import { leadMsFor, PLAN_START_HORIZON_DAYS } from "@/lib/booking/lead-time";
import { readHeldPlans, unplacedPlanSessions } from "@/lib/booking/plan-demand";
import type { Tx } from "@/lib/prisma";
import type { NoFreeTime, PlanRoom } from "@/schemas/plan-feasibility";
import { MAX_MENTORSHIP_SESSIONS_PER_DAY } from "@/utils/scheduling-engine/sessionCaps";

const DAY_MS = 86_400_000;

export interface PlanSale {
  expertProfileId: string;
  /** The expert's scheduling zone: plan weeks are its days. */
  zone: string;
  plan: PurchasePlanShape;
  /** The start asked for. */
  startMs: number;
  /** The buyer's own plans this sale replaces or renews; their sessions take none of the hours. */
  excludeMentorshipIds: readonly string[];
  /** It starts when the plan it renews ends, which may be past the 90 days, so its own first week decides. */
  isRenewal: boolean;
}

export interface PlanStart {
  /** The start the plan gets instead, when the week asked for has no free time; null when it keeps its own. */
  movedToMs: number | null;
  /** Set when no start in reach has free time, so the plan is not sold: on none at all, or only from the one asked for. */
  noFreeTime: NoFreeTime | null;
  /** The sessions of the first weeks that can really get a time, from the start the plan gets. */
  room: PlanRoom;
}

/** The feasibility read and every checkout ask this, so the page and the sale name one start and one count. */
export async function judgePlanStart(
  db: Pick<Tx, "expertProfile" | "appointmentOccurrence" | "mentorship">,
  sale: PlanSale,
  now: Date = new Date(),
): Promise<PlanStart> {
  const { expertProfileId, zone, plan } = sale;
  const planWeeks = purchaseFeasibilityWeeks(plan);
  const nowMs = now.getTime();
  const earliestMs = nowMs + leadMsFor("allocate", { settled: true });
  // The end of the last day a plan may start on, on the expert's calendar: free time after it sells nothing.
  const sellableUntilMs = zoneDayBoundaries(
    nowMs,
    zone,
    PLAN_START_HORIZON_DAYS + 1,
  )[PLAN_START_HORIZON_DAYS + 1];

  /** Reads the hours of every start in the range once, and answers each from them. */
  const readStarts = async (firstStartMs: number, lastStartMs: number) => {
    const range = {
      fromMs: firstStartMs - DAY_MS,
      toMs: lastStartMs + (planWeeks * 7 + 1) * DAY_MS,
    };
    const spans = await readFeasibilitySpans(db, expertProfileId, range, now);
    const held = await readHeldPlans(db, {
      expertProfileId,
      ...range,
      excludeMentorshipIds: sale.excludeMentorshipIds,
      now,
    });
    return (startMs: number, weeks: number, untilMs = Infinity) => {
      const terms = purchaseTermsOf(plan, new Date(startMs), zone);
      return assessFeasibility({
        ...spans,
        zone,
        sessionMinutes: terms.sessionMinutes,
        sessionsPerWeek: terms.sessionsPerWeek,
        perDayCap: MAX_MENTORSHIP_SESSIONS_PER_DAY,
        notBeforeMs: Math.max(startMs, earliestMs),
        weeksFromMs: startMs,
        planEndsMs: Math.min(terms.planEndsAt.getTime(), untilMs),
        weeks,
        reservedSessions: unplacedPlanSessions(
          held,
          zoneDayBoundaries(startMs, zone, weeks * 7).filter(
            (_, day) => day % 7 === 0,
          ),
          now,
        ),
      });
    };
  };

  const assessAsked = await readStarts(sale.startMs, sale.startMs);
  const asked = assessAsked(sale.startMs, planWeeks);
  const room = planRoom(asked, plan.sessionsPerWeek);
  const firstWeek = sale.isRenewal
    ? asked
    : assessAsked(sale.startMs, 1, sellableUntilMs);
  if (firstWeek.weeks[0].placeable > 0) {
    return { movedToMs: null, noFreeTime: null, room };
  }

  const latestMs = nowMs + PLAN_START_HORIZON_DAYS * DAY_MS;
  const assess = await readStarts(Math.min(nowMs, sale.startMs), latestMs);
  const hasTime = (at: number) =>
    assess(at, 1, sellableUntilMs).weeks[0].placeable > 0;
  /** The plan weeks a plan may start on, from `fromMs`'s own. */
  const startsFrom = (fromMs: number) =>
    zoneDayBoundaries(
      fromMs,
      zone,
      Math.max(0, Math.ceil((latestMs - fromMs) / (7 * DAY_MS))) * 7,
    ).filter((at, day) => day % 7 === 0 && at <= latestMs);

  const movedToMs = startsFrom(sale.startMs)
    .filter((at) => at > sale.startMs)
    .find(hasTime);
  if (movedToMs !== undefined) {
    const report = assess(movedToMs, planWeeks);
    return {
      movedToMs,
      noFreeTime: null,
      room: planRoom(report, plan.sessionsPerWeek),
    };
  }
  // Nothing could be placed before the 48-hour refund, whatever the later weeks hold.
  return {
    movedToMs: null,
    noFreeTime: startsFrom(nowMs).some(hasTime) ? "FROM_START" : "AT_ALL",
    room: { ...room, fits: 0 },
  };
}
