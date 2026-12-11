import * as Sentry from "@sentry/nextjs";
import { PlatformRole } from "@prisma/client";
import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";

import { requireBackofficeSurface } from "@/lib/auth-helpers";
import { hasBackofficePermission } from "@/lib/auth/backoffice-permissions";
import { readSupportMetrics } from "@/lib/backoffice/support-metrics";
import {
  DEFAULT_METRICS_PERIOD_DAYS,
  metricsPeriodDaysSchema,
} from "@/lib/backoffice/support-metrics-schema";

const QuerySchema = z.object({
  days: metricsPeriodDaysSchema.default(DEFAULT_METRICS_PERIOD_DAYS),
});

/**
 * GET: Metrics for the last 7, 30 or 90 India days (`analytics.read`). The self-serve figures
 * and the per-person rows go only to a viewer who holds `systemJobs.manage`.
 */
export async function GET(req: NextRequest) {
  try {
    const auth = await requireBackofficeSurface("analytics.read");
    if (auth.error) return auth.error;

    const query = QuerySchema.safeParse({
      days: req.nextUrl.searchParams.get("days") ?? undefined,
    });
    if (!query.success) {
      return NextResponse.json(
        { error: "The period must be 7, 30 or 90 days." },
        { status: 400 },
      );
    }

    const role = z.nativeEnum(PlatformRole).safeParse(auth.session.user.role);
    const seesTeamDetail =
      role.success && hasBackofficePermission(role.data, "systemJobs.manage");
    const metrics = await readSupportMetrics(query.data.days, {
      selfServe: seesTeamDetail,
      byPerson: seesTeamDetail,
    });
    return NextResponse.json(metrics, {
      headers: { "Cache-Control": "private, no-store" },
    });
  } catch (error) {
    console.error("Metrics error:", error);
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "staff" } },
    );
    return NextResponse.json(
      { error: "Failed to load metrics" },
      { status: 500 },
    );
  }
}
