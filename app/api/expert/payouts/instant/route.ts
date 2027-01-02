/**
 * POST /api/expert/payouts/instant
 *
 * Pays the signed-in expert's READY earnings now, up to the cap per payout, free and at most once per
 * IST day. A payout no risk gate holds is sent at once; otherwise it waits for a person. The answer says
 * only where the payout is (`status`), never which gate or cap holds it.
 */

import { NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { requireApiAuth } from "@/lib/auth-helpers";
import { apiError } from "@/lib/errors/api-error";
import { applyRateLimit, moneyOpsLimiter } from "@/lib/rate-limit";
import { CronLockUnavailableError } from "@/lib/cron/with-cron-lock";
import {
  createInstantPayout,
  InstantPayoutError,
} from "@/lib/payments/payouts/payout-service";
import { requireFreshSession } from "@/lib/auth/step-up";
import { instantPayoutRefusal, NO_STORE } from "./refusal";
import { withAmountCurrency } from "@/lib/payments/settlement-currency";

export async function POST() {
  try {
    const auth = await requireApiAuth({ expectUser: true });
    if (auth.error) return auth.error;
    const { session } = auth;
    const stale = requireFreshSession(session);
    if (stale) return stale;
    const rateLimited = await applyRateLimit(moneyOpsLimiter, session.user.id);
    if (rateLimited) return rateLimited;
    // The profile is looked up by the session's own user, so it is always theirs.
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

    const outcome = await createInstantPayout(profile.id);
    return NextResponse.json(withAmountCurrency(outcome), {
      headers: NO_STORE,
    });
  } catch (error) {
    if (error instanceof InstantPayoutError) return instantPayoutRefusal(error);
    if (error instanceof CronLockUnavailableError) {
      return NextResponse.json(
        {
          error: "Payouts are briefly unavailable. Please try again shortly.",
          code: "PAYOUTS_UNAVAILABLE",
        },
        { status: 503, headers: NO_STORE },
      );
    }
    return apiError({
      tag: "[Expert.InstantPayout.POST]",
      error,
      fallbackMessage: "Could not start the instant payout",
    });
  }
}
