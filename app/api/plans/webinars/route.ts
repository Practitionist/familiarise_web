import * as Sentry from "@sentry/nextjs";
import prisma from "@/lib/prisma";
import { withServerTiming } from "@/lib/observability/server-timing";
import { NextRequest, NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import {
  parsePlanFilters,
  buildPlanWhereClause,
  isOwnerListView,
  planListCacheHeaders,
  rankAndPaginate,
  getWebinarTrendingRank,
} from "../shared/plan-filters";
import {
  readWebinarPlanPage,
  webinarPlanListInclude,
} from "../shared/plan-lists";

export async function GET(request: NextRequest) {
  return withServerTiming(() => listWebinarPlans(request));
}

async function listWebinarPlans(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);

    const filters = parsePlanFilters(searchParams);
    const { sort, page, limit, skip } = filters;
    const ownerView = await isOwnerListView(filters);
    const headers = planListCacheHeaders(filters);
    const where = buildPlanWhereClause(filters, {
      ownerView,
    }) as Prisma.WebinarPlanWhereInput;

    const include = webinarPlanListInclude(ownerView);

    // For trending sort, use a two-step Prisma approach:
    // 1. Ranked ids from the cached 60s scan (IDs + nested slot IDs only)
    // 2. Fetch full plan data only for the paginated slice
    if (sort === "trending") {
      const ranked = await getWebinarTrendingRank(JSON.stringify(where));

      // Awaited so a failed page fetch reaches this catch and its capture.
      return await rankAndPaginate(
        ranked,
        (ids) =>
          prisma.webinarPlan.findMany({
            relationLoadStrategy: "join",
            where: { ...where, id: { in: ids } },
            include,
            omit: { certificateProvided: true },
          }),
        skip,
        limit,
        page,
        headers,
      );
    }

    return NextResponse.json(
      await readWebinarPlanPage(filters, { ownerView }),
      { headers },
    );
  } catch (error) {
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "bookings" } },
    );
    console.error("Error fetching webinar plans:", error);
    return NextResponse.json(
      { error: "An error occurred while fetching webinar plans" },
      { status: 500 },
    );
  }
}
