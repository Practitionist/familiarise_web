// Whether a mentorship an organisation pays for fits the member's programme limit in the period it starts or
// renews in. The payer picker shows this answer and checkout enforces it, before the lock and again under it.

import type { Tx } from "@/lib/prisma";
import { mentorshipSessionPrice } from "@/lib/booking/allocation/commit/mentorship-cap";
import type { RefusalShape } from "@/lib/errors/refusal";
import { limitPeriodWords } from "@/lib/payments/billing/limit-words";
import { sessionsWithinLimit } from "@/lib/payments/billing/overage";
import { overageContextOf } from "@/lib/payments/billing/overage-preview";
import {
  programmeUseFrom,
  programmeUseSelect,
} from "@/lib/payments/billing/programme-period";
import {
  resolvePlanStart,
  resolvePriorPlanEnd,
} from "@/lib/payments/checkout/renewal";
import type { CheckoutInput } from "@/schemas/checkout";

const noSessionFits = (from: Date | null): RefusalShape => ({
  code: "PROGRAM_SESSION_CAP_REACHED",
  message: `None of this mentorship's sessions fits your organisation's limit ${limitPeriodWords(from?.toISOString() ?? null)}. Ask your organisation admin to raise the limit, or pay with your own card.`,
});

/**
 * The start checkout stores for this order, by its own rules (`resolvePlanStart`, which refuses a start out of
 * range); null when the order names neither a start nor a plan it renews.
 */
export async function mentorshipStart(
  db: Pick<Tx, "learnerProfile" | "mentorship">,
  userId: string,
  order: Pick<
    CheckoutInput,
    "planId" | "schedulingPeriodStartsAt" | "renewsMentorshipId"
  >,
): Promise<Date | null> {
  const { planId, schedulingPeriodStartsAt, renewsMentorshipId } = order;
  if (!schedulingPeriodStartsAt && !renewsMentorshipId) return null;
  const learner = renewsMentorshipId
    ? await db.learnerProfile.findUnique({
        where: { userId },
        select: { id: true },
      })
    : null;
  const priorPlanEnd = learner
    ? await resolvePriorPlanEnd(db, renewsMentorshipId, learner.id, planId)
    : null;
  return resolvePlanStart(schedulingPeriodStartsAt, priorPlanEnd, new Date());
}

/**
 * The refusal when a programme that blocks has no room for even one session of the plan in the period it starts
 * in; null otherwise. No session is reserved: each is metered as the expert places it.
 */
export async function mentorshipLimitRefusal(
  db: Pick<Tx, "programAssignment" | "mentorshipPlan">,
  sale: { programAssignmentId: string; planId: string; startsAt: Date | null },
): Promise<RefusalShape | null> {
  const seat = await db.programAssignment.findUniqueOrThrow({
    relationLoadStrategy: "join",
    where: { id: sale.programAssignmentId },
    select: programmeUseSelect,
  });
  const plan = await db.mentorshipPlan.findUnique({
    where: { id: sale.planId },
    select: { pricePaise: true, totalSessions: true },
  });
  // A plan that is gone is refused by checkout's own plan read.
  if (!plan) return null;
  const { unitPaise, totalPlanSessions } = mentorshipSessionPrice(
    { sessionsTotal: plan.totalSessions, mentorshipPlan: plan },
    { amountPaise: plan.pricePaise, originalAmountPaise: plan.pricePaise },
  );
  const { use, from } = await programmeUseFrom(db, seat, sale.startsAt);
  const fit = sessionsWithinLimit(overageContextOf(use, 0), {
    sessionPricePaise: unitPaise,
    sessions: totalPlanSessions,
  });
  return fit === 0 ? noSessionFits(from) : null;
}

/** Checkout's gate: throws the refusal before any order, hold or wallet debit exists. */
export async function assertMentorshipFitsLimit(
  ...args: Parameters<typeof mentorshipLimitRefusal>
): Promise<void> {
  const refusal = await mentorshipLimitRefusal(...args);
  if (!refusal) return;
  throw Object.assign(new Error(refusal.message), {
    httpStatus: 402,
    code: refusal.code,
  });
}
