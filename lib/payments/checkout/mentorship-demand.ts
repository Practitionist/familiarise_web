// A mentorship purchase's resolved terms and the bounds on it (the buyer's
// own live plan, the expert's demand), shared by the pre-release check and the
// authoritative check in the commit.

import type { Prisma } from "@prisma/client";

import type { Tx } from "@/lib/prisma";
import type { CheckoutInput } from "@/schemas/checkout";
import {
  notPlaceableMessage,
  TOO_LITTLE_ROOM_MESSAGE,
} from "@/schemas/plan-feasibility";
import {
  firstCycleWindow,
  purchaseTermsOf,
  soldTermsOf,
  mentorshipEntitlement,
  mentorshipPlanEnd,
} from "@/lib/booking/entitlement";
import { LIVE_MENTORSHIP_STATUSES } from "@/lib/booking/transitions";
import { resolveSchedulingTimezone } from "@/lib/scheduling/schedulingTimezone";
import {
  assessExpertFeasibility,
  firstWeekPlaceable,
  mostSessionsDontFit,
  purchaseFeasibilityWeeks,
} from "@/lib/booking/feasibility";
import { leadMsFor } from "@/lib/booking/lead-time";
import { assertPlanClientRoom } from "@/lib/booking/plan-demand";
import { MAX_MENTORSHIP_SESSIONS_PER_DAY } from "@/utils/scheduling-engine/sessionCaps";
import {
  resolvePlanStart,
  resolvePriorMentorshipForRenewal,
} from "@/lib/payments/checkout/renewal";

export type MentorshipPurchase = Awaited<
  ReturnType<typeof resolveMentorshipPurchase>
>;

/** The plan, the renewal source, the first-cycle window and the terms a purchase freezes. */
export async function resolveMentorshipPurchase(
  db: Tx,
  data: CheckoutInput,
  learnerProfileId: string,
  precomputedSchedulingPeriod?: { startsAt: Date; endsAt: Date } | null,
  /** The buyer's own open plans this checkout is about to release; none once they are released. */
  replacedMentorshipIds: readonly string[] = [],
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
    throw new Error("Mentorship plan not found");
  }

  const priorMentorship = await resolvePriorMentorshipForRenewal(
    db,
    data.renewsMentorshipId,
    learnerProfileId,
    plan.id,
    replacedMentorshipIds,
  );

  // The persisted window is the first cycle; a client end is ignored. A
  // renewal starts no earlier than the prior plan's end, and the plan end is
  // fixed here once, from the start.
  const schedulingTimezone = resolveSchedulingTimezone(
    plan.expertProfile?.user?.timezone,
  );
  const priorPlanEnd = priorMentorship
    ? mentorshipPlanEnd(priorMentorship)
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
    priorMentorship,
    replacedMentorshipIds,
    schedulingTimezone,
    startDate,
    endDate,
    terms,
  };
}

/** The buyer's live plans of one offering, paid or on an open checkout hold, with the sessions each still has to schedule. */
async function readLivePlansOf(
  db: Pick<Tx, "mentorship">,
  where: Prisma.MentorshipWhereInput & { mentorshipPlanId: string },
): Promise<{ id: string; paid: boolean; sessionsLeft: number }[]> {
  const rows = await db.mentorship.findMany({
    where: {
      ...where,
      deletedAt: null,
      status: { in: LIVE_MENTORSHIP_STATUSES },
    },
    relationLoadStrategy: "join",
    select: {
      id: true,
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
          payments: {
            where: { paymentStatus: "SUCCEEDED" },
            select: { id: true },
          },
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
  return rows.map((row) => ({
    id: row.id,
    paid: (row.appointment?.payments ?? []).length > 0,
    sessionsLeft: mentorshipEntitlement({
      ...soldTermsOf(row),
      occurrences: row.appointment?.occurrences ?? [],
      schedulingPeriodStartsAt: row.schedulingPeriodStartsAt,
      schedulingTimezone: row.schedulingTimezone,
      planEndsAt: row.planEndsAt,
    }).remaining,
  }));
}

/** The sentence that refuses a second purchase while a held plan has sessions left; null when none has. */
function planHeldMessage(
  held: readonly { sessionsLeft: number }[],
): string | null {
  const left = Math.max(0, ...held.map((plan) => plan.sessionsLeft));
  if (left === 0) return null;
  return `You already have this plan with ${left} session${left === 1 ? "" : "s"} left to schedule. Your expert schedules them, and you can buy it again once they are all scheduled.`;
}

/**
 * Refuses a buyer whose live mentorship to this plan still has sessions to
 * schedule (409 `MENTORSHIP_ALREADY_ACTIVE`); a spent one, or the one being
 * renewed or replaced, lets the plan be bought again.
 */
export async function assertPlanNotHeldWithSessionsLeft(
  db: Tx,
  purchase: MentorshipPurchase,
  learnerProfileId: string,
): Promise<void> {
  const { plan, priorMentorship, replacedMentorshipIds } = purchase;
  const message = planHeldMessage(
    await readLivePlansOf(db, {
      mentorshipPlanId: plan.id,
      requestedById: learnerProfileId,
      id: {
        notIn: [
          ...replacedMentorshipIds,
          ...(priorMentorship ? [priorMentorship.id] : []),
        ],
      },
    }),
  );
  if (message) {
    throw Object.assign(new Error(message), {
      httpStatus: 409,
      code: "MENTORSHIP_ALREADY_ACTIVE",
    });
  }
}

/**
 * Checkout settles a viewer's own live plans of this offering before it counts demand, so none counts
 * against them. `alreadyHeld` is its refusal for a paid one; an unpaid hold stays payable.
 */
export async function ownPlansAtCheckout(
  db: Pick<Tx, "mentorship">,
  viewer: { userId: string; planId: string; renewsMentorshipId?: string },
): Promise<{ mentorshipIds: string[]; alreadyHeld: string | null }> {
  const own = await readLivePlansOf(db, {
    mentorshipPlanId: viewer.planId,
    requestedBy: { userId: viewer.userId },
  });
  return {
    mentorshipIds: own.map((plan) => plan.id),
    alreadyHeld: planHeldMessage(
      own.filter((plan) => plan.paid && plan.id !== viewer.renewsMentorshipId),
    ),
  };
}

/**
 * Refuses a purchase the expert cannot take: a new client past their limit
 * (409 `PLAN_CLIENTS_FULL`), or a plan that their hours, less other sold plans'
 * unplaced sessions, cannot hold: nothing fits its first week, or fewer than
 * half of its sessions fit its first weeks (409 `NOT_PLACEABLE`). Callers
 * hold the expert's request-cap key, so concurrent buyers serialise.
 */
export async function assertMentorshipDemandRoom(
  db: Tx,
  purchase: MentorshipPurchase,
  learnerProfileId: string,
): Promise<void> {
  const { plan, priorMentorship, replacedMentorshipIds, terms } = purchase;
  await assertPlanClientRoom(db, {
    expertProfileId: plan.expertProfileId,
    learnerProfileId,
    excludeMentorshipIds: replacedMentorshipIds,
  });

  // A plan that mostly fits still sells: the buyer was shown how many sessions do.
  const room = await assessExpertFeasibility(db, {
    expertProfileId: plan.expertProfileId,
    zone: purchase.schedulingTimezone,
    sessionMinutes: terms.sessionMinutes,
    sessionsPerWeek: terms.sessionsPerWeek,
    perDayCap: MAX_MENTORSHIP_SESSIONS_PER_DAY,
    notBeforeMs: Math.max(
      purchase.startDate.getTime(),
      Date.now() + leadMsFor("allocate", { settled: true }),
    ),
    weeks: purchaseFeasibilityWeeks(plan),
    countBookings: true,
    planDemand: {
      excludeMentorshipIds: [
        ...replacedMentorshipIds,
        ...(priorMentorship ? [priorMentorship.id] : []),
      ],
    },
  });
  const firstWeekEmpty = firstWeekPlaceable(room) === 0;
  if (firstWeekEmpty || mostSessionsDontFit(room, terms.sessionsPerWeek)) {
    throw Object.assign(
      new Error(
        firstWeekEmpty
          ? notPlaceableMessage(terms.sessionMinutes)
          : TOO_LITTLE_ROOM_MESSAGE,
      ),
      {
        httpStatus: 409,
        code: "NOT_PLACEABLE",
        reasons: room.reasons,
      },
    );
  }
}
