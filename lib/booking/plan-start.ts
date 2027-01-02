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

type PlanStartDb = Pick<
  Tx,
  "expertProfile" | "appointmentOccurrence" | "mentorship"
>;

/** Reads the expert's hours and sold sessions in the range once, and answers for each start from them. */
async function readPlanHours(
  db: PlanStartDb,
  sale: Pick<PlanSale, "expertProfileId" | "zone" | "excludeMentorshipIds">,
  range: { fromMs: number; toMs: number },
  now: Date,
) {
  const { expertProfileId, zone, excludeMentorshipIds } = sale;
  const spans = await readFeasibilitySpans(db, expertProfileId, range, now);
  const held = await readHeldPlans(db, {
    expertProfileId,
    ...range,
    excludeMentorshipIds,
    now,
  });
  const earliestMs = now.getTime() + leadMsFor("allocate", { settled: true });
  return (start: {
    startMs: number;
    weeks: number;
    sessionMinutes: number;
    sessionsPerWeek: number;
    /** No session runs past this. */
    endMs: number;
  }) =>
    assessFeasibility({
      ...spans,
      zone,
      sessionMinutes: start.sessionMinutes,
      sessionsPerWeek: start.sessionsPerWeek,
      perDayCap: MAX_MENTORSHIP_SESSIONS_PER_DAY,
      notBeforeMs: Math.max(start.startMs, earliestMs),
      weeksFromMs: start.startMs,
      planEndsMs: start.endMs,
      weeks: start.weeks,
      reservedSessions: unplacedPlanSessions(
        held,
        zoneDayBoundaries(start.startMs, zone, start.weeks * 7).filter(
          (_, day) => day % 7 === 0,
        ),
        now,
      ),
    });
}

/**
 * How many of a sold plan's first sessions can get a time now, from its own start and frozen terms.
 * Null for a plan sold before its terms were frozen.
 */
export async function readSoldPlanRoom(
  db: PlanStartDb,
  mentorshipId: string,
  now: Date = new Date(),
): Promise<PlanRoom | null> {
  const sold = await db.mentorship.findUnique({
    where: { id: mentorshipId },
    select: {
      sessionsPerWeek: true,
      sessionMinutes: true,
      planEndsAt: true,
      schedulingPeriodStartsAt: true,
      schedulingTimezone: true,
      renewedFromMentorshipId: true,
      mentorshipPlan: { select: { expertProfileId: true } },
    },
  });
  if (!sold?.sessionsPerWeek || !sold.sessionMinutes || !sold.planEndsAt) {
    return null;
  }
  const startMs = sold.schedulingPeriodStartsAt.getTime();
  const endMs = sold.planEndsAt.getTime();
  const weeks = purchaseFeasibilityWeeks({
    durationInWeeks: Math.max(1, Math.round((endMs - startMs) / (7 * DAY_MS))),
  });
  const assess = await readPlanHours(
    db,
    {
      expertProfileId: sold.mentorshipPlan.expertProfileId,
      zone: sold.schedulingTimezone,
      // Its own sessions, and those of the plan it renews, take none of its hours.
      excludeMentorshipIds: [
        mentorshipId,
        ...(sold.renewedFromMentorshipId ? [sold.renewedFromMentorshipId] : []),
      ],
    },
    { fromMs: startMs - DAY_MS, toMs: startMs + (weeks * 7 + 1) * DAY_MS },
    now,
  );
  const report = assess({
    startMs,
    weeks,
    sessionMinutes: sold.sessionMinutes,
    sessionsPerWeek: sold.sessionsPerWeek,
    endMs,
  });
  return planRoom(report, sold.sessionsPerWeek);
}

/** The feasibility read and every checkout ask this, so the page and the sale name one start and one count. */
export async function judgePlanStart(
  db: PlanStartDb,
  sale: PlanSale,
  now: Date = new Date(),
): Promise<PlanStart> {
  const { zone, plan } = sale;
  const planWeeks = purchaseFeasibilityWeeks(plan);
  const nowMs = now.getTime();
  // The end of the last day a plan may start on, on the expert's calendar: free time after it sells nothing.
  const sellableUntilMs = zoneDayBoundaries(
    nowMs,
    zone,
    PLAN_START_HORIZON_DAYS + 1,
  )[PLAN_START_HORIZON_DAYS + 1];

  const readStarts = async (firstStartMs: number, lastStartMs: number) => {
    const assess = await readPlanHours(
      db,
      sale,
      {
        fromMs: firstStartMs - DAY_MS,
        toMs: lastStartMs + (planWeeks * 7 + 1) * DAY_MS,
      },
      now,
    );
    return (startMs: number, weeks: number, untilMs = Infinity) => {
      const terms = purchaseTermsOf(plan, new Date(startMs), zone);
      return assess({
        ...terms,
        startMs,
        weeks,
        endMs: Math.min(terms.planEndsAt.getTime(), untilMs),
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
