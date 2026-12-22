// A subscription purchase's resolved terms and the bounds on it (the buyer's
// own live plan, the expert's demand), shared by the pre-release check and the
// authoritative check in the commit.

import type { Tx } from "@/lib/prisma";
import type { CheckoutInput } from "@/schemas/checkout";
import { NOT_PLACEABLE_MESSAGE } from "@/schemas/plan-feasibility";
import {
  firstCycleWindow,
  purchaseTermsOf,
  soldTermsOf,
  subscriptionEntitlement,
  subscriptionPlanEnd,
} from "@/lib/booking/entitlement";
import { LIVE_SUBSCRIPTION_STATUSES } from "@/lib/booking/transitions";
import { resolveSchedulingTimezone } from "@/lib/scheduling/schedulingTimezone";
import {
  assessExpertFeasibility,
  firstWeekPlaceable,
} from "@/lib/booking/feasibility";
import { leadMsFor } from "@/lib/booking/lead-time";
import { assertPlanClientRoom } from "@/lib/booking/plan-demand";
import { MAX_SUBSCRIPTION_SESSIONS_PER_DAY } from "@/utils/scheduling-engine/sessionCaps";
import {
  resolvePlanStart,
  resolvePriorSubscriptionForRenewal,
} from "@/lib/payments/checkout/renewal";

export type SubscriptionPurchase = Awaited<
  ReturnType<typeof resolveSubscriptionPurchase>
>;

/** The plan, the renewal source, the first-cycle window and the terms a purchase freezes. */
export async function resolveSubscriptionPurchase(
  db: Tx,
  data: CheckoutInput,
  learnerProfileId: string,
  precomputedSchedulingPeriod?: { startsAt: Date; endsAt: Date } | null,
  /** The buyer's own open plans this checkout is about to release; none once they are released. */
  replacedSubscriptionIds: readonly string[] = [],
) {
  const plan = await db.mentorshipPlan.findUnique({
    where: { id: data.planId },
    include: {
      expertProfile: {
        include: { user: true },
      },
    },
  });

  if (!plan) {
    throw new Error("Subscription plan not found");
  }

  const priorSubscription = await resolvePriorSubscriptionForRenewal(
    db,
    data.renewsSubscriptionId,
    learnerProfileId,
    plan.id,
    replacedSubscriptionIds,
  );

  // The persisted window is the first cycle; a client end is ignored. A
  // renewal starts no earlier than the prior plan's end, and the plan end is
  // fixed here once, from the start.
  const schedulingTimezone = resolveSchedulingTimezone(
    plan.expertProfile?.user?.timezone,
  );
  const priorPlanEnd = priorSubscription
    ? subscriptionPlanEnd(priorSubscription)
    : null;
  const { start: startDate, end: endDate } =
    precomputedSchedulingPeriod &&
    (!priorPlanEnd || precomputedSchedulingPeriod.startsAt >= priorPlanEnd)
      ? {
          start: precomputedSchedulingPeriod.startsAt,
          end: precomputedSchedulingPeriod.endsAt,
        }
      : firstCycleWindow(
          plan,
          resolvePlanStart(
            data.schedulingPeriodStartsAt,
            priorPlanEnd,
            new Date(),
          ),
          schedulingTimezone,
        );
  // The plan's terms are frozen here once; plan edits apply to new buyers only.
  const terms = purchaseTermsOf(plan, startDate, schedulingTimezone);
  return {
    plan,
    priorSubscription,
    replacedSubscriptionIds,
    schedulingTimezone,
    startDate,
    endDate,
    terms,
  };
}

/**
 * Refuses a buyer whose live subscription to this plan still has sessions to
 * schedule (409 `SUBSCRIPTION_ALREADY_ACTIVE`); a spent one, or the one being
 * renewed or replaced, lets the plan be bought again.
 */
export async function assertPlanNotHeldWithSessionsLeft(
  db: Tx,
  purchase: SubscriptionPurchase,
  learnerProfileId: string,
): Promise<void> {
  const { plan, priorSubscription, replacedSubscriptionIds } = purchase;
  const liveRows = await db.mentorship.findMany({
    where: {
      mentorshipPlanId: plan.id,
      requestedById: learnerProfileId,
      deletedAt: null,
      status: { in: LIVE_SUBSCRIPTION_STATUSES },
      id: {
        notIn: [
          ...replacedSubscriptionIds,
          ...(priorSubscription ? [priorSubscription.id] : []),
        ],
      },
    },
    relationLoadStrategy: "join",
    select: {
      sessionsTotal: true,
      sessionsPerWeek: true,
      sessionsRefunded: true,
      schedulingPeriodStartsAt: true,
      schedulingTimezone: true,
      planEndsAt: true,
      mentorshipPlan: {
        select: {
          totalSessions: true,
          sessionsPerWeek: true,
          durationInMonths: true,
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
  const sessionsLeft = liveRows.reduce(
    (max, row) =>
      Math.max(
        max,
        subscriptionEntitlement({
          ...soldTermsOf(row),
          occurrences: row.appointment?.occurrences ?? [],
          schedulingPeriodStartsAt: row.schedulingPeriodStartsAt,
          schedulingTimezone: row.schedulingTimezone,
          planEndsAt: row.planEndsAt,
        }).remaining,
      ),
    0,
  );
  if (sessionsLeft > 0) {
    throw Object.assign(
      new Error(
        `You already have this plan with ${sessionsLeft} session${sessionsLeft === 1 ? "" : "s"} left to schedule. Your expert schedules them, and you can buy it again once they are all scheduled.`,
      ),
      { httpStatus: 409, code: "SUBSCRIPTION_ALREADY_ACTIVE" },
    );
  }
}

/**
 * Refuses a purchase the expert cannot take: a new client past their limit
 * (409 `PLAN_CLIENTS_FULL`), or a first week that their hours, less other sold
 * plans' unplaced sessions, cannot hold at all (409 `NOT_PLACEABLE`). Callers
 * hold the expert's request-cap key, so concurrent buyers serialise.
 */
export async function assertSubscriptionDemandRoom(
  db: Tx,
  purchase: SubscriptionPurchase,
  learnerProfileId: string,
): Promise<void> {
  const { plan, priorSubscription, replacedSubscriptionIds, terms } = purchase;
  await assertPlanClientRoom(db, {
    expertProfileId: plan.expertProfileId,
    learnerProfileId,
    excludeSubscriptionIds: replacedSubscriptionIds,
  });

  // A thin first week still sells: the buyer was shown the room-for-N notice.
  const firstWeek = await assessExpertFeasibility(db, {
    expertProfileId: plan.expertProfileId,
    zone: purchase.schedulingTimezone,
    sessionMinutes: terms.sessionMinutes,
    sessionsPerWeek: terms.sessionsPerWeek,
    perDayCap: MAX_SUBSCRIPTION_SESSIONS_PER_DAY,
    notBeforeMs: Math.max(
      purchase.startDate.getTime(),
      Date.now() + leadMsFor("allocate", { settled: true }),
    ),
    weeks: 1,
    countBookings: true,
    planDemand: {
      excludeSubscriptionIds: [
        ...replacedSubscriptionIds,
        ...(priorSubscription ? [priorSubscription.id] : []),
      ],
    },
  });
  if (firstWeekPlaceable(firstWeek) === 0) {
    throw Object.assign(new Error(NOT_PLACEABLE_MESSAGE), {
      httpStatus: 409,
      code: "NOT_PLACEABLE",
      reasons: firstWeek.reasons,
    });
  }
}
