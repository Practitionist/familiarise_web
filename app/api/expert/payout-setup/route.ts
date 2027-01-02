/**
 * GET /api/expert/payout-setup — the Get-paid page's refetch.
 * Thin: the session, the profile, then the same lib/data read the RSC page seeds.
 */

import { NextResponse } from "next/server";
import { requireOwnExpertProfile } from "@/lib/api/expert-profile";
import { apiError } from "@/lib/errors/api-error";
import { readExpertPayoutSetup } from "@/lib/data/expert-payout-setup";
import { withSettlementCurrency } from "@/lib/payments/settlement-currency";

export async function GET() {
  try {
    const { profileId, error } = await requireOwnExpertProfile();
    if (error) return error;
    const setup = await readExpertPayoutSetup(profileId);
    // Money-setup truth is never cached (#1675).
    return NextResponse.json(withSettlementCurrency(setup), {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    return apiError({
      tag: "[Expert.PayoutSetup.GET]",
      error,
      fallbackMessage: "Failed to load payout setup",
    });
  }
}
