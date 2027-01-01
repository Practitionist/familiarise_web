import * as Sentry from "@sentry/nextjs";
import { NextResponse } from "next/server";

import { requireBackofficeSurface } from "@/lib/auth-helpers";
import { readTodayMoney } from "@/lib/backoffice/today-money";
import { withAmountCurrency } from "@/lib/payments/settlement-currency";

/** GET — Home's "Today" line: captured, refunded, disputes opened and payouts sent since the IST day began. */
export async function GET() {
  try {
    const auth = await requireBackofficeSurface("analytics.read");
    if (auth.error) return auth.error;

    return NextResponse.json(withAmountCurrency(await readTodayMoney()), {
      headers: { "Cache-Control": "private, no-store" },
    });
  } catch (error) {
    console.error("Admin stats error:", error);
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "admin" } },
    );
    return NextResponse.json(
      { error: "Failed to fetch admin stats" },
      { status: 500 },
    );
  }
}
