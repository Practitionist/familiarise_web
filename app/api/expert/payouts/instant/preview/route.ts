/**
 * GET /api/expert/payouts/instant/preview
 *
 * What "Get paid now" would send the signed-in expert: the READY total, what this payout takes under the cap
 * per payout and what waits for a later one, whether a person checks it first, the TDS estimate and the net,
 * and when the next instant payout opens. Refused exactly as the request is while payouts are stopped or paused.
 */

import { NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { getSession } from "@/lib/auth-server";
import { apiError } from "@/lib/errors/api-error";
import { ENABLE_LIVE_PAYOUTS } from "@/lib/feature-flags";
import {
  InstantPayoutError,
  previewInstantPayout,
} from "@/lib/payments/payouts/payout-service";
import { instantPayoutRefusal, NO_STORE } from "../refusal";
import { withAmountCurrency } from "@/lib/payments/settlement-currency";

export async function GET() {
  try {
    const session = await getSession();
    if (!session?.user?.id) {
      return NextResponse.json(
        { error: "Unauthorized" },
        { status: 401, headers: NO_STORE },
      );
    }
    const profile = await prisma.expertProfile.findUnique({
      where: { userId: session.user.id },
      select: { id: true },
    });
    if (!profile) {
      return NextResponse.json(
        { error: "Expert profile not found" },
        { status: 404, headers: NO_STORE },
      );
    }

    const preview = await previewInstantPayout(profile.id);
    return NextResponse.json(
      withAmountCurrency({ enabled: ENABLE_LIVE_PAYOUTS, ...preview }),
      { headers: NO_STORE },
    );
  } catch (error) {
    if (error instanceof InstantPayoutError) return instantPayoutRefusal(error);
    return apiError({
      tag: "[Expert.InstantPayout.Preview.GET]",
      error,
      fallbackMessage: "Could not load the instant payout preview",
    });
  }
}
