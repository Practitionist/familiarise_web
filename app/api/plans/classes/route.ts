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
  getClassTrendingRank,
} from "../shared/plan-filters";
import { classPlanListInclude, readClassPlanPage } from "../shared/plan-lists";
import { reportSentryError } from "@/lib/observability/report";

export async function GET(request: NextRequest) {
  return withServerTiming(() => listClassPlans(request));
}

async function listClassPlans(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const includeClasses = searchParams.get("include")?.includes("classes");

    const filters = parsePlanFilters(searchParams);
    const { sort, page, limit, skip } = filters;
    const ownerView = await isOwnerListView(filters);
    const headers = planListCacheHeaders(filters);
    const where = buildPlanWhereClause(filters, {
      ownerView,
    }) as Prisma.ClassPlanWhereInput;

    const include = classPlanListInclude(ownerView, Boolean(includeClasses));

    // For trending sort, use a two-step Prisma approach:
    // 1. Ranked ids from the cached 60s scan
    // 2. Fetch full plan data only for the paginated slice
    if (sort === "trending") {
      const ranked = await getClassTrendingRank(JSON.stringify(where));

      // Awaited so a failed page fetch reaches this catch and its capture.
      return await rankAndPaginate(
        ranked,
        (ids) =>
          prisma.classPlan.findMany({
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
      await readClassPlanPage(filters, {
        ownerView,
        classes: Boolean(includeClasses),
      }),
      { headers },
    );
  } catch (error) {
    reportSentryError(error, {
      subsystem: "plans",
      op: "class-plans.list",
      expected: false,
    });
    return NextResponse.json(
      { error: "An error occurred while fetching class plans" },
      { status: 500 },
    );
  }
}
