import * as Sentry from "@sentry/nextjs";
import prisma from "@/lib/prisma";
import { withServerTiming } from "@/lib/observability/server-timing";
import { NextRequest, NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import {
  planCollaboratorConsultantSelect,
  planCollaboratorScalars,
  planConsultantSelect,
} from "@/lib/api/plans/consultant-projection";
import { publicExpertProfileWhere } from "@/lib/profiles/public-profile";
import {
  parsePlanFilters,
  buildPlanWhereClause,
  isOwnerListView,
  planListCacheHeaders,
  buildPlanOrderBy,
  paginatedResponse,
  rankAndPaginate,
  getWebinarTrendingRank,
} from "../shared/plan-filters";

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
    const orderBy = buildPlanOrderBy(sort) as
      Prisma.WebinarPlanOrderByWithRelationInput | undefined;

    // The list never carries who holds a seat: that is the viewer's own business.
    const include: Record<string, unknown> = {
      expertProfile: { select: planConsultantSelect },
      topics: true,
      collaborators: {
        // The owner's own list keeps the whole team; anyone else sees public profiles only.
        where: {
          status: "ACCEPTED",
          ...(!ownerView && { expertProfile: publicExpertProfileWhere }),
        },
        select: {
          ...planCollaboratorScalars,
          expertProfile: { select: planCollaboratorConsultantSelect },
        },
      },
    };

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

    const [webinarPlans, total] = await Promise.all([
      prisma.webinarPlan.findMany({
        relationLoadStrategy: "join",
        where,
        include,
        omit: { certificateProvided: true },
        skip,
        take: limit,
        ...(orderBy && { orderBy }),
      }),
      prisma.webinarPlan.count({ where }),
    ]);

    return paginatedResponse(webinarPlans, total, page, limit, headers);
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
