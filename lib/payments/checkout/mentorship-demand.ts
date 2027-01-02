// A mentorship purchase's resolved terms and the bounds on it (the buyer's
// own live plan, the expert's demand), shared by the pre-release check and the
// authoritative check in the commit.

import type { Prisma } from "@prisma/client";

import type { Tx } from "@/lib/prisma";
import type { CheckoutInput } from "@/schemas/checkout";
import {
  noFreeTimeNotice,
  planRoomWarning,
  planStartNotice,
  unplacedSessions,
  type PlanRoom,
} from "@/schemas/plan-feasibility";
import {
  BookingRuleError,
  NoFreeTimeError,
  PlanStartMovedError,
  RoomUnconfirmedError,
} from "@/lib/booking/booking-rule-error";
import {
  firstCycleWindow,
  heldOnCurrentTerms,
  sameTerms,
  purchaseTermsOf,
  soldTermsOf,
  mentorshipEntitlement,
  mentorshipPlanEnd,
} from "@/lib/booking/entitlement";
import { LIVE_MENTORSHIP_STATUSES } from "@/lib/booking/transitions";
import { resolveSchedulingTimezone } from "@/lib/scheduling/schedulingTimezone";
import { judgePlanStart } from "@/lib/booking/plan-start";
import { assertPlanClientRoom } from "@/lib/booking/plan-demand";
import {
  resolvePlanStart,
  resolvePriorMentorshipForRenewal,
} from "@/lib/payments/checkout/renewal";

const planTermsChangedError = () =>
  new BookingRuleError(
    "PLAN_TERMS_CHANGED",
    "The expert changed this plan. Refresh the page to see what it includes now. You have not been charged.",
  );

/** The buyer saw an earlier start than the plan gets: the plan it renews ends later now. */
function renewalStartMovedError(startsAt: Date, zone: string) {
  const nextStartsAt = startsAt.toISOString();
  return new PlanStartMovedError(
    nextStartsAt,
    zone,
    `${planStartNotice(nextStartsAt, zone, true)} Refresh the page to start then. You have not been charged.`,
    true,
  );
}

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
  // A named start is one the buyer was shown; a request that names none starts when the plan it renews ends.
  if (
    priorPlanEnd &&
    data.schedulingPeriodStartsAt &&
    new Date(data.schedulingPeriodStartsAt) < priorPlanEnd
  ) {
    throw renewalStartMovedError(priorPlanEnd, schedulingTimezone);
  }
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
  // The buyer gets what their page showed, or is asked to look again.
  if (data.planTermsShown) {
    const shown = purchaseTermsOf(
      data.planTermsShown,
      startDate,
      schedulingTimezone,
    );
    if (!sameTerms(shown, terms)) throw planTermsChangedError();
  }
  return {
    plan,
    priorMentorship,
    replacedMentorshipIds,
    schedulingTimezone,
    startDate,
    endDate,
    terms,
    acceptedUnplacedSessions: data.acceptedUnplacedSessions ?? 0,
  };
}

/** The buyer's live plans of one offering, paid or on a checkout hold, with the sessions each still has to schedule. */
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
 * against them. `alreadyHeld` is its refusal for a paid one; an unpaid hold stays payable, and one
 * that renews the same plan never stops this renewal.
 */
export async function ownPlansAtCheckout(
  db: Pick<Tx, "mentorship">,
  viewer: { userId: string; planId: string; renewsMentorshipId?: string },
): Promise<{
  mentorshipIds: string[];
  unpaidIds: string[];
  alreadyHeld: string | null;
}> {
  const own = await readLivePlansOf(db, {
    mentorshipPlanId: viewer.planId,
    requestedBy: { userId: viewer.userId },
  });
  return {
    mentorshipIds: own.map((plan) => plan.id),
    unpaidIds: own.flatMap((plan) => (plan.paid ? [] : [plan.id])),
    alreadyHeld: planHeldMessage(
      own.filter((plan) => plan.paid && plan.id !== viewer.renewsMentorshipId),
    ),
  };
}

/**
 * Refuses a new client past the expert's limit (409 `PLAN_CLIENTS_FULL`), then
 * judges the plan's start and room. Callers hold the expert's request-cap key,
 * so concurrent buyers serialise.
 */
export async function assertMentorshipDemandRoom(
  db: Tx,
  purchase: MentorshipPurchase,
  learnerProfileId: string,
): Promise<PlanRoom> {
  await assertPlanClientRoom(db, {
    expertProfileId: purchase.plan.expertProfileId,
    learnerProfileId,
    excludeMentorshipIds: purchase.replacedMentorshipIds,
  });
  return assertPlanStartAndRoom(db, purchase);
}

/**
 * Refuses a start whose first week has no free time (409 `PLAN_START_MOVED`,
 * with the start the plan gets; 409 `EXPERT_NO_FREE_TIME` when no start in reach
 * has any). Too few open hours after that never refuse a sale: they ask the buyer to accept how many of the first weeks' sessions have
 * no time (409 `ROOM_UNCONFIRMED`), and one more than they accepted asks again.
 */
async function assertPlanStartAndRoom(
  db: Tx,
  purchase: MentorshipPurchase,
): Promise<PlanRoom> {
  const { plan, priorMentorship, replacedMentorshipIds, terms } = purchase;
  const zone = purchase.schedulingTimezone;
  const startMs = purchase.startDate.getTime();
  const { movedToMs, noFreeTime, room } = await judgePlanStart(db, {
    expertProfileId: plan.expertProfileId,
    zone,
    plan,
    startMs,
    isRenewal: priorMentorship !== null,
    excludeMentorshipIds: [
      ...replacedMentorshipIds,
      ...(priorMentorship ? [priorMentorship.id] : []),
    ],
  });
  if (noFreeTime) {
    const notice = noFreeTimeNotice(noFreeTime, {
      startMs,
      zone,
      isRenewal: priorMentorship !== null,
    });
    throw new NoFreeTimeError(
      plan.id,
      noFreeTime,
      `${notice} You have not been charged.`,
    );
  }
  if (movedToMs !== null) {
    const nextStartsAt = new Date(movedToMs).toISOString();
    throw new PlanStartMovedError(
      nextStartsAt,
      zone,
      `${planStartNotice(nextStartsAt, zone)} Refresh the page to start then. You have not been charged.`,
    );
  }
  if (unplacedSessions(room) > purchase.acceptedUnplacedSessions) {
    const warning = planRoomWarning(room, {
      totalSessions: terms.sessionsTotal,
      sessionMinutes: terms.sessionMinutes,
      // The page that asks knows who pays; this sentence is for one that doesn't.
      buyerPays: false,
    });
    throw new RoomUnconfirmedError(
      room,
      `${warning} Refresh the page and confirm this before you pay. You have not been charged.`,
    );
  }
  return room;
}

/**
 * An open order is handed back only on terms, a start and a count that still
 * stand: its frozen terms must be the offering's own of now (409
 * `PLAN_TERMS_CHANGED`), the other two are judged again from its own start, and
 * a count the buyer accepts now is added to the booking's history once.
 */
export async function acceptRoomOnResume(
  db: Tx,
  resumed: {
    data: CheckoutInput;
    userId: string;
    /** The plan the order holds. */
    mentorshipId: string;
  },
): Promise<void> {
  const { data, userId, mentorshipId } = resumed;
  const held = await db.mentorship.findUniqueOrThrow({
    where: { id: mentorshipId },
    select: {
      status: true,
      requestedById: true,
      sessionsPerWeek: true,
      sessionMinutes: true,
      sessionsTotal: true,
      planEndsAt: true,
      schedulingPeriodStartsAt: true,
      schedulingPeriodEndsAt: true,
      schedulingTimezone: true,
      appointment: { select: { id: true, organizationId: true } },
    },
  });
  const purchase = await resolveMentorshipPurchase(
    db,
    data,
    held.requestedById,
    {
      startsAt: held.schedulingPeriodStartsAt,
      endsAt: held.schedulingPeriodEndsAt,
    },
    [mentorshipId],
  );
  if (
    purchase.startDate.getTime() !== held.schedulingPeriodStartsAt.getTime()
  ) {
    throw renewalStartMovedError(
      purchase.startDate,
      purchase.schedulingTimezone,
    );
  }
  if (!heldOnCurrentTerms(held, purchase.plan)) throw planTermsChangedError();
  const room = await assertPlanStartAndRoom(db, purchase);
  const reason = acceptedRoomReason(room, purchase.acceptedUnplacedSessions);
  if (!reason) return;
  const kept = await db.bookingStatusHistory.findFirst({
    where: { entity: "MENTORSHIP", entityId: mentorshipId, reason },
    select: { id: true },
  });
  if (kept) return;
  await db.bookingStatusHistory.create({
    data: {
      entity: "MENTORSHIP",
      entityId: mentorshipId,
      appointmentId: held.appointment?.id ?? null,
      organizationId: held.appointment?.organizationId ?? null,
      fromStatus: held.status,
      toStatus: held.status,
      actorUserId: userId,
      reason,
    },
  });
}

/** What the booking's history keeps of the count the buyer accepted; null when every session had a time. */
export function acceptedRoomReason(
  room: PlanRoom,
  accepted: number,
): string | null {
  return unplacedSessions(room) === 0
    ? null
    : `Bought after accepting up to ${accepted} with no time yet: ${room.fits} of the first ${room.needed} had one`;
}
