// Whether a mentorship an organisation pays for fits the member's programme limit now. The payer picker shows
// this answer and checkout enforces it, before the lock and again under it.

import type { Tx } from "@/lib/prisma";
import { mentorshipSessionPrice } from "@/lib/booking/allocation/commit/mentorship-cap";
import type { RefusalShape } from "@/lib/errors/refusal";
import { sessionsWithinLimit } from "@/lib/payments/billing/overage";
import {
  overageContextOf,
  programmeUseSelect,
} from "@/lib/payments/billing/overage-preview";

const NO_SESSION_FITS: RefusalShape = {
  code: "PROGRAM_SESSION_CAP_REACHED",
  message:
    "None of this mentorship's sessions fits your organisation's limit now. Ask your organisation admin to raise the limit, or pay with your own card.",
};

/**
 * The refusal when a programme that blocks has no room for even one session of the plan now; null otherwise.
 * No session is reserved: each is metered as the expert places it.
 */
export async function mentorshipLimitRefusal(
  db: Pick<Tx, "programAssignment" | "mentorshipPlan">,
  asked: { programAssignmentId: string; planId: string },
): Promise<(RefusalShape & { limitUsedUp: boolean }) | null> {
  const assignment = await db.programAssignment.findUniqueOrThrow({
    relationLoadStrategy: "join",
    where: { id: asked.programAssignmentId },
    select: programmeUseSelect,
  });
  const plan = await db.mentorshipPlan.findUnique({
    where: { id: asked.planId },
    select: { pricePaise: true, totalSessions: true },
  });
  // A plan that is gone is refused by checkout's own plan read.
  if (!plan) return null;
  const { unitPaise, totalPlanSessions } = mentorshipSessionPrice(
    { sessionsTotal: plan.totalSessions, mentorshipPlan: plan },
    { amountPaise: plan.pricePaise, originalAmountPaise: plan.pricePaise },
  );
  const limit = overageContextOf(assignment, 0);
  const sale = { sessionPricePaise: unitPaise, sessions: totalPlanSessions };
  if (sessionsWithinLimit(limit, sale) !== 0) return null;
  // A session dearer than the price cap is refused with the limit untouched.
  const uncapped = { ...limit, priceCapPerEngagementPaise: null };
  return {
    ...NO_SESSION_FITS,
    limitUsedUp: sessionsWithinLimit(uncapped, sale) === 0,
  };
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
    limitUsedUp: refusal.limitUsedUp,
  });
}
