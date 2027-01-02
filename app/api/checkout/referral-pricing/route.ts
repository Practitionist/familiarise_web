import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import prisma from "@/lib/prisma";
import { getSession } from "@/lib/auth-server";
import { reportSentryError } from "@/lib/observability/report";
import { applyRateLimit, checkoutContextLimiter } from "@/lib/rate-limit";
import { resolveCheckoutAttribution } from "@/lib/referrals/attribution";
import {
  EXPERT_VIA_COOKIE,
  parseViaToken,
} from "@/lib/referrals/attribution-token-shape";
import type { ReferralPricing } from "@/lib/referrals/promo-math";
import { idSchema } from "@/schemas/common/id";
import { withAmountCurrency } from "@/lib/payments/settlement-currency";

const querySchema = z.object({
  expertProfileId: idSchema,
});

/**
 * The referral terms checkout will apply for this buyer and expert, so the price preview
 * matches the charge: the welcome discount (personal funding) and the credit cap.
 */
export async function GET(req: NextRequest) {
  const session = await getSession();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const rl = await applyRateLimit(checkoutContextLimiter, session.user.id);
  if (rl) return rl;
  const query = querySchema.safeParse({
    expertProfileId: req.nextUrl.searchParams.get("expertProfileId"),
  });
  if (!query.success) {
    return NextResponse.json(
      { error: "expertProfileId is required" },
      { status: 400 },
    );
  }
  try {
    const expert = await prisma.expertProfile.findUnique({
      where: { id: query.data.expertProfileId },
      select: { id: true, userId: true },
    });
    const attribution = await resolveCheckoutAttribution(prisma, {
      buyerUserId: session.user.id,
      expertProfileId: expert?.id ?? null,
      expertUserId: expert?.userId ?? null,
      viaToken: parseViaToken(req.cookies.get(EXPERT_VIA_COOKIE)?.value),
      orgFunded: false,
      hasDiscountCode: false,
    });
    const body: ReferralPricing = {
      welcomeDiscount: attribution.welcomeDiscount,
      creditCapBps: attribution.creditCapBps,
      promoFeeBps: attribution.promoFeeBps,
    };
    return NextResponse.json(withAmountCurrency(body));
  } catch (error) {
    reportSentryError(error, { subsystem: "checkout", op: "referral-pricing" });
    return NextResponse.json(
      { error: "Failed to resolve referral pricing" },
      { status: 500 },
    );
  }
}
