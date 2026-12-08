import prisma from "@/lib/prisma";
import { NextRequest, NextResponse } from "next/server";
import { CollaboratorStatus, Prisma } from "@prisma/client";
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
  getClassTrendingRank,
} from "../shared/plan-filters";
import { reportSentryError } from "@/lib/observability/report";

export async function GET(request: NextRequest) {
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
    const orderBy = buildPlanOrderBy(sort) as
      Prisma.ClassPlanOrderByWithRelationInput | undefined;

    const includeOptions = {
      consultantProfile: { select: planConsultantSelect },
      topics: true,
      classContents: true,
      collaborators: {
        // The owner's own list keeps the whole team; anyone else sees public profiles only.
        where: {
          status: CollaboratorStatus.ACCEPTED,
          ...(!ownerView && { consultantProfile: publicExpertProfileWhere }),
        },
        select: {
          ...planCollaboratorScalars,
          consultantProfile: { select: planCollaboratorConsultantSelect },
        },
      },
      ...(includeClasses && { classes: true }),
    };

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
            include: includeOptions,
          }),
        skip,
        limit,
        page,
        headers,
      );
    }

    const [classPlans, total] = await Promise.all([
      prisma.classPlan.findMany({
        relationLoadStrategy: "join",
        where,
        include: includeOptions,
        skip,
        take: limit,
        ...(orderBy && { orderBy }),
      }),
      prisma.classPlan.count({ where }),
    ]);

    return paginatedResponse(classPlans, total, page, limit, headers);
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
