/**
 * What an expert's sold 1:1 plans already ask of their week, and how many
 * people hold one. Checkout reads both under the expert's `request-cap:` key,
 * so two buyers never pass on the same room.
 *
 * A plan counts while it holds its buyer: a live status, and not a checkout
 * hold whose payment lapsed (`buildDeadHoldFilter`, the occupancy twin), so an
 * abandoned checkout stops counting the moment its hold expires.
 */

import type { Prisma } from "@prisma/client";
import type { Tx } from "@/lib/prisma";
import { BookingRuleError } from "@/lib/booking/booking-rule-error";
import { openPlanDays } from "@/lib/booking/feasibility";
import type { OwedWeek } from "@/lib/booking/owed-sessions";
import { PLAN_CLIENTS_FULL_MESSAGE } from "@/schemas/plan-clients";
import {
  soldSessionMinutes,
  soldTermsOf,
  mentorshipEntitlement,
  mentorshipPlanEnd,
} from "@/lib/booking/entitlement";
import { LIVE_MENTORSHIP_STATUSES } from "@/lib/booking/transitions";
import { buildDeadHoldFilter } from "@/utils/scheduling-engine/occupancyPolicy";

/** The expert's plans that hold a buyer at `now`: paid, or a checkout hold still open. */
export function heldPlanWhere(
  expertProfileId: string,
  now: Date,
): Prisma.MentorshipWhereInput {
  return {
    deletedAt: null,
    status: { in: LIVE_MENTORSHIP_STATUSES },
    mentorshipPlan: { expertProfileId },
    NOT: { appointment: buildDeadHoldFilter(now) },
  };
}

type HeldPlan = Awaited<ReturnType<typeof readHeldPlans>>[number];

/** The expert's held plans that run at any time in the range, with the sessions each already holds. */
export function readHeldPlans(
  db: Pick<Tx, "mentorship">,
  params: {
    expertProfileId: string;
    fromMs: number;
    toMs: number;
    excludeMentorshipIds: readonly string[];
    now: Date;
  },
) {
  // join-loading: allow shared helper whose client can be a transaction
  return db.mentorship.findMany({
    where: {
      ...heldPlanWhere(params.expertProfileId, params.now),
      id: { notIn: [...params.excludeMentorshipIds] },
      schedulingPeriodStartsAt: { lt: new Date(params.toMs) },
      OR: [
        { planEndsAt: null },
        { planEndsAt: { gt: new Date(params.fromMs) } },
      ],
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
              hostCancelledAt: true,
            },
          },
        },
      },
    },
  });
}

/**
 * Sold sessions not yet placed, per held plan and assessed week: its frozen
 * weekly cadence less the sessions it already holds there, never more than its
 * unplaced entitlement or the days it can still use there. Placed sessions are busy time already, so not counted here.
 */
export function unplacedPlanSessions(
  rows: readonly HeldPlan[],
  /** Week boundaries, `weeks + 1` instants. */
  weekStarts: readonly number[],
  now: Date,
): OwedWeek[] {
  const weeks = weekStarts.length - 1;
  const reserved: OwedWeek[] = [];
  for (const row of rows) {
    const occurrences = row.appointment?.occurrences ?? [];
    const terms = soldTermsOf(row);
    const planStartMs = row.schedulingPeriodStartsAt.getTime();
    const planEndMs = mentorshipPlanEnd(row).getTime();
    let unplaced = mentorshipEntitlement({
      ...terms,
      occurrences,
      schedulingPeriodStartsAt: row.schedulingPeriodStartsAt,
      schedulingTimezone: row.schedulingTimezone,
      planEndsAt: row.planEndsAt,
      now,
    }).remaining;
    const sessionMinutes = soldSessionMinutes(row);
    // The same rows readFeasibilitySpans counts as busy (OCCUPYING_OCCURRENCE_WHERE).
    const placedStarts = occurrences
      .filter(
        (o) =>
          !o.deletedAt &&
          !o.hostCancelledAt &&
          o.completionStatus !== "CANCELLED",
      )
      .map((o) => o.startsAt.getTime());
    for (let week = 0; week < weeks && unplaced > 0; week += 1) {
      const from = weekStarts[week];
      const to = weekStarts[week + 1];
      if (planStartMs >= to || planEndMs <= from) continue;
      const placed = placedStarts.filter((at) => at >= from && at < to).length;
      const usable = {
        fromMs: Math.max(from, planStartMs),
        toMs: Math.min(to, planEndMs),
        zone: row.schedulingTimezone,
        placedStarts,
      };
      const count = Math.min(
        Math.max(0, terms.sessionsPerWeek - placed),
        unplaced,
        openPlanDays(usable).length,
      );
      if (count > 0) reserved.push({ ...usable, sessionMinutes, count });
      unplaced -= count;
    }
  }
  return reserved;
}

/** Distinct buyers holding one of this expert's plans at `now`. */
export async function activePlanClientIds(
  db: Pick<Tx, "mentorship">,
  expertProfileId: string,
  now: Date = new Date(),
  excludeMentorshipIds: readonly string[] = [],
): Promise<string[]> {
  const rows = await db.mentorship.findMany({
    where: {
      ...heldPlanWhere(expertProfileId, now),
      id: { notIn: [...excludeMentorshipIds] },
    },
    distinct: ["requestedById"],
    select: { requestedById: true },
  });
  return rows.map((row) => row.requestedById);
}

/** The storefront's "Fully booked" flag; the limit itself never leaves the server. */
export async function planClientsFull(
  db: Pick<Tx, "expertProfile" | "mentorship">,
  expertProfileId: string,
  now: Date = new Date(),
): Promise<boolean> {
  const profile = await db.expertProfile.findUnique({
    where: { id: expertProfileId },
    select: { maxActivePlanClients: true },
  });
  const limit = profile?.maxActivePlanClients ?? null;
  if (limit === null) return false;
  const clients = await activePlanClientIds(db, expertProfileId, now);
  return clients.length >= limit;
}

/** Whether this user already holds one of the expert's plans, so the limit never refuses them. */
export async function holdsPlanWith(
  db: Pick<Tx, "mentorship">,
  expertProfileId: string,
  userId: string,
  now: Date = new Date(),
): Promise<boolean> {
  const held = await db.mentorship.count({
    where: {
      ...heldPlanWhere(expertProfileId, now),
      requestedBy: { userId },
    },
  });
  return held > 0;
}

/** Whether the limit turns this viewer away: reached, and they hold none of the expert's plans. */
export async function planBuyBlockedFor(
  db: Pick<Tx, "expertProfile" | "mentorship">,
  expertProfileId: string,
  viewerUserId: string | null,
  now: Date = new Date(),
): Promise<boolean> {
  if (!(await planClientsFull(db, expertProfileId, now))) return false;
  return !(
    viewerUserId !== null &&
    (await holdsPlanWith(db, expertProfileId, viewerUserId, now))
  );
}

/**
 * Refuses a new plan client once the expert's limit is reached. A buyer who
 * already holds a plan with this expert (a renewal, a second plan) is not a
 * new client, and lowering the limit never touches plans already sold.
 */
export async function assertPlanClientRoom(
  tx: Pick<Tx, "expertProfile" | "mentorship">,
  params: {
    expertProfileId: string;
    learnerProfileId: string;
    now?: Date;
    /** Plans a checkout is about to release; they hold no place. */
    excludeMentorshipIds?: readonly string[];
  },
): Promise<void> {
  const profile = await tx.expertProfile.findUnique({
    where: { id: params.expertProfileId },
    select: { maxActivePlanClients: true },
  });
  const limit = profile?.maxActivePlanClients ?? null;
  if (limit === null) return;
  const clients = await activePlanClientIds(
    tx,
    params.expertProfileId,
    params.now,
    params.excludeMentorshipIds,
  );
  if (clients.includes(params.learnerProfileId)) return;
  if (clients.length >= limit) {
    throw new BookingRuleError("PLAN_CLIENTS_FULL", PLAN_CLIENTS_FULL_MESSAGE);
  }
}
