/**
 * GET /api/expert/offering-stats — per-offering Bookings and Earnings for
 * the owner's Offerings cards and the Earnings "By offering" table.
 * Session-derived: an expert only ever reads their own plans.
 */

import { NextResponse } from "next/server";
import { requireOwnExpertProfile } from "@/lib/api/expert-profile";
import { apiError } from "@/lib/errors/api-error";
import { readOfferingStats } from "@/lib/data/offering-stats";
import { withAmountCurrency } from "@/lib/payments/settlement-currency";

export async function GET() {
  try {
    const { profileId, error } = await requireOwnExpertProfile();
    if (error) return error;
    const data = await readOfferingStats(profileId);
    // Money figures for one person: never shared, never stored.
    return NextResponse.json(withAmountCurrency({ data }), {
      headers: { "Cache-Control": "private, no-store" },
    });
  } catch (error) {
    return apiError({
      tag: "[Expert.OfferingStats.GET]",
      error,
      fallbackMessage: "Failed to load offering stats",
    });
  }
}
