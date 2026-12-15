import * as Sentry from "@sentry/nextjs";
import { NextResponse } from "next/server";
import { getSession } from "@/lib/auth-server";
import { readEarningsSchedule } from "@/lib/data/consultant-earnings-schedule";
import type { EarningsScheduleRead } from "@/lib/dashboard/earnings-schedule";
import { ENABLE_LIVE_PAYOUTS } from "@/lib/feature-flags";

/** GET /api/consultant/earnings/schedule — the signed-in expert's "When you get paid" read. */
export async function GET() {
  try {
    const session = await getSession();
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    const expertProfileId = session.user.expertProfileId;
    if (!expertProfileId) {
      return NextResponse.json(
        { error: "Consultant profile not found" },
        { status: 404 },
      );
    }
    const body: EarningsScheduleRead = {
      rows: await readEarningsSchedule(expertProfileId, new Date()),
      livePayoutsEnabled: ENABLE_LIVE_PAYOUTS,
    };
    return NextResponse.json(body, {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "consultant" } },
    );
    return NextResponse.json(
      { error: "Failed to fetch the payout schedule" },
      { status: 500 },
    );
  }
}
