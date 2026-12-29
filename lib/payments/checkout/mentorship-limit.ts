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
  sale: { programAssignmentId: string; planId: string },
): Promise<RefusalShape | null> {
  const assignment = await db.programAssignment.findUniqueOrThrow({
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
  const fit = sessionsWithinLimit(overageContextOf(assignment, 0), {
    sessionPricePaise: unitPaise,
    sessions: totalPlanSessions,
  });
  return fit === 0 ? NO_SESSION_FITS : null;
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
