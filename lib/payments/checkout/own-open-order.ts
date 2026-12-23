// What the buyer's own open order for the item a checkout page shows still
// holds, so the page offers the credit and code that checkout pricing counts.

import prisma, { type Tx } from "@/lib/prisma";
import { BookingRuleError } from "@/lib/booking/booking-rule-error";
import type { CheckoutInput } from "@/schemas/checkout";
import { resolveSchedulingTimezone } from "@/lib/scheduling/schedulingTimezone";
import {
  openOrderTargetOf,
  ownOpenOrderHolds,
  type OpenOrderTarget,
} from "@/lib/payments/checkout/order-reuse";
import { resolveSubscriptionCheckoutPeriod } from "@/lib/payments/checkout/renewal";

const NOTHING_HELD = {
  paymentId: null,
  creditsPaise: 0,
  discountCodeIds: [] as string[],
};

/**
 * The reuse target of the item a checkout page shows, its plan period resolved
 * as checkout resolves it; null when no item resolves.
 */
async function ownOpenOrderTarget(
  tx: Tx,
  userId: string,
  input: CheckoutInput,
): Promise<OpenOrderTarget | null> {
  let period: { startsAt: Date; endsAt: Date } | null = null;
  if (input.appointmentType === "MENTORSHIP") {
    const plan = await tx.mentorshipPlan.findUnique({
      where: { id: input.planId },
      select: {
        id: true,
        sessionsPerWeek: true,
        durationInMonths: true,
        expertProfile: {
          select: { user: { select: { timezone: true } } },
        },
      },
    });
    const consultee = await tx.learnerProfile.findUnique({
      where: { userId },
      select: { id: true },
    });
    if (!plan || !consultee) return null;
    try {
      period = await resolveSubscriptionCheckoutPeriod(tx, {
        schedulingPeriodStartsAt: input.schedulingPeriodStartsAt,
        renewsSubscriptionId: input.renewsSubscriptionId,
        learnerProfileId: consultee.id,
        plan,
        schedulingTimezone: resolveSchedulingTimezone(
          plan.expertProfile?.user?.timezone,
        ),
      });
    } catch (error) {
      // A start checkout would refuse holds nothing; any other failure reaches the route.
      if (error instanceof BookingRuleError) return null;
      throw error;
    }
  }
  return openOrderTargetOf(input, userId, input.organizationId ?? null, period);
}

/**
 * The holds of the buyer's own open order for this checkout's item, matched
 * exactly as checkout pricing matches it; nothing when no item resolves.
 */
export async function ownOpenOrderHoldsForCheckout(
  userId: string,
  input: CheckoutInput,
): Promise<Awaited<ReturnType<typeof ownOpenOrderHolds>>> {
  return prisma.$transaction(async (tx) => {
    const target = await ownOpenOrderTarget(tx, userId, input);
    return target ? ownOpenOrderHolds(tx, target) : NOTHING_HELD;
  });
}
