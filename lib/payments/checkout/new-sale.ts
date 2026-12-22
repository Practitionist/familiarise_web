// The refusals a new sale can already meet, judged while the buyer's open orders still stand.

import prisma from "@/lib/prisma";
import type { CheckoutInput } from "@/schemas/checkout";
import { assertWelcomeDiscountFree } from "@/lib/referrals/attribution";
import { assertSessionsShownOnSale } from "@/lib/payments/checkout/handlers/class";
import { assertWebinarOnSale } from "@/lib/payments/checkout/handlers/webinar";
import {
  ownOpenOrderSubscriptionIds,
  type OpenOrderTarget,
} from "@/lib/payments/checkout/order-reuse";
import type { calculateAmountAndValidate } from "@/lib/payments/checkout/pricing";
import {
  assertPlanNotHeldWithSessionsLeft,
  assertSubscriptionDemandRoom,
  resolveSubscriptionPurchase,
} from "@/lib/payments/checkout/subscription-demand";

/**
 * Runs before `releaseSupersededHolds`, so a refused checkout leaves the order it would have
 * replaced payable, and before any gateway order. The commit checks each of these again under
 * the same locks. No transaction is open here.
 */
export async function assertNewSaleStands(sale: {
  data: CheckoutInput;
  userId: string;
  priced: Awaited<ReturnType<typeof calculateAmountAndValidate>>;
  target: OpenOrderTarget | null;
  /** The buyer's own orders this sale would release. */
  replacedPaymentIds: readonly string[];
}): Promise<void> {
  const { data, userId, priced, target, replacedPaymentIds } = sale;
  const replaces = replacedPaymentIds.length > 0;
  if (data.appointmentType === "CLASS") {
    assertSessionsShownOnSale(
      data.classSessionsShown,
      priced.classSessionsOnSale ?? [],
    );
  }
  if (data.appointmentType === "MENTORSHIP") {
    const purchase = await resolveSubscriptionPurchase(
      prisma,
      data,
      priced.learnerProfileId,
      priced.subscriptionSchedulingPeriod,
      replaces && target
        ? await ownOpenOrderSubscriptionIds(prisma, target)
        : [],
    );
    await assertPlanNotHeldWithSessionsLeft(
      prisma,
      purchase,
      priced.learnerProfileId,
    );
    await assertSubscriptionDemandRoom(
      prisma,
      purchase,
      priced.learnerProfileId,
    );
  }
  // With nothing to release, the commit's own refusal of these two costs the buyer nothing.
  if (replaces && data.appointmentType === "WEBINAR" && data.eventId) {
    await assertWebinarOnSale(prisma, data.eventId);
  }
  if (replaces && priced.welcomeDiscountPaise > 0) {
    await assertWelcomeDiscountFree(prisma, userId, replacedPaymentIds);
  }
}
