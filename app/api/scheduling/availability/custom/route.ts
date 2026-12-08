import { NextRequest, NextResponse } from "next/server";
import * as Sentry from "@sentry/nextjs";
import { coalesceAndResolveCustom } from "@/utils/scheduling-engine/mergeAdjacentWeeklyRows";
import prisma from "@/lib/prisma";
import { withSerializableRetry } from "@/lib/db/serializable-retry";
import { Prisma } from "@prisma/client";
import { getSession } from "@/lib/auth-server";
import {
  validateCustomWindow,
  AVAILABILITY_REFUSAL_STATUS,
} from "@/lib/scheduling/availability-contract";
import { settleAvailabilityWrite } from "@/lib/scheduling/uncovered-upcoming";
import { parseRequestListQueryOrRespond } from "@/lib/booking/request-route-guards";
import { readJsonBody } from "@/lib/api/parse";

export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);
    const consultantProfileId = searchParams.get("expertProfileId");
    const startDate = searchParams.get("startDate");
    const endDate = searchParams.get("endDate");
    // #1583 D-P1-06 — the same validated, clamped paging the request lists
    // got in #1704; a bad value is a 400, not NaN reaching Prisma.
    const listQuery = parseRequestListQueryOrRespond(searchParams);
    if (listQuery.response) return listQuery.response;
    const { page, limit } = listQuery.query;

    if (!consultantProfileId) {
      return NextResponse.json(
        { error: "consultantProfileId is required" },
        { status: 400 },
      );
    }

    const whereClause: Prisma.AvailabilityWindowCustomWhereInput = {
      expertProfileId: consultantProfileId,
    };

    if (startDate && endDate) {
      if (isNaN(Date.parse(startDate)) || isNaN(Date.parse(endDate))) {
        return NextResponse.json(
          { error: "Invalid date format" },
          { status: 400 },
        );
      }
      whereClause.startsAt = {
        gte: new Date(startDate),
      };
      whereClause.endsAt = {
        lte: new Date(endDate),
      };
    }

    const [customSlots, total] = await Promise.all([
      prisma.availabilityWindowCustom.findMany({
        where: whereClause,
        orderBy: {
          startsAt: "asc",
        },
        include: {
          expertProfile: {
            select: {
              id: true,
              user: {
                select: {
                  name: true,
                },
              },
            },
          },
        },
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.availabilityWindowCustom.count({ where: whereClause }),
    ]);

    return NextResponse.json(
      {
        data: customSlots,
        meta: {
          total,
          page,
          limit,
          totalPages: Math.ceil(total / limit),
        },
      },
      { status: 200 },
    );
  } catch (error) {
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "scheduling" } },
    );
    console.error("Error fetching custom slots:", error);
    return NextResponse.json(
      { error: "An error occurred while fetching custom availability slots" },
      { status: 500 },
    );
  }
}

export async function POST(req: NextRequest) {
  try {
    // Auth check
    const session = await getSession();
    if (!session?.user?.id) {
      return NextResponse.json(
        { error: "Authentication required" },
        { status: 401 },
      );
    }

    const read = await readJsonBody(req);
    if (read.error) return read.error;
    const body = read.body;
    const { expertProfileId: consultantProfileId, startsAt, endsAt } = body;

    if (!consultantProfileId || !startsAt || !endsAt) {
      return NextResponse.json(
        { error: "Missing required fields" },
        { status: 400 },
      );
    }

    // Ownership check
    const expertProfile = await prisma.expertProfile.findUnique({
      where: { id: consultantProfileId },
      select: { userId: true },
    });
    if (!expertProfile || expertProfile.userId !== session.user.id) {
      return NextResponse.json(
        { error: "Forbidden: you do not own this consultant profile" },
        { status: 403 },
      );
    }

    if (isNaN(Date.parse(startsAt)) || isNaN(Date.parse(endsAt))) {
      return NextResponse.json(
        { error: "Invalid date format" },
        { status: 400 },
      );
    }

    const startTime = new Date(startsAt);
    const endTime = new Date(endsAt);

    if (startTime >= endTime) {
      return NextResponse.json(
        { error: "Start time must be before end time" },
        { status: 400 },
      );
    }

    // Contract (lib/scheduling/availability-contract): duration bound and no
    // already-ended window, the rules the wizard enforces.
    const refusal = validateCustomWindow({
      startsAt: startTime,
      endsAt: endTime,
    });
    if (refusal) {
      return NextResponse.json(
        { error: refusal.message, code: refusal.code },
        { status: AVAILABILITY_REFUSAL_STATUS[refusal.code] },
      );
    }

    // Overlap check, write and coalescing share one Serializable transaction:
    // coalescing deletes the folded rows and extends the survivor, so on the
    // bare client a failure between those writes destroys availability (#1320).
    return await withSerializableRetry(() =>
      prisma.$transaction(
        async (tx) => {
          // Check for overlapping slots
          const overlappingSlot = await tx.availabilityWindowCustom.findFirst({
            where: {
              expertProfileId: consultantProfileId,
              OR: [
                {
                  startsAt: { lte: startTime },
                  endsAt: { gt: startTime },
                },
                {
                  startsAt: { lt: endTime },
                  endsAt: { gte: endTime },
                },
                {
                  startsAt: { gte: startTime },
                  endsAt: { lte: endTime },
                },
              ],
            },
          });

          if (overlappingSlot) {
            return NextResponse.json(
              { error: "This slot overlaps with an existing slot" },
              { status: 409 },
            );
          }

          // Not the response payload: the coalesce below can fold this row
          // away, so the covering row is what the client is answered with.
          await tx.availabilityWindowCustom.create({
            data: {
              expertProfileId: consultantProfileId,
              startsAt: startTime,
              endsAt: endTime,
            },
          });

          // #1320 — the overlap guard above still rejects an overlap but permits
          // exact adjacency, which is how the fragmented rows got there. Fold what
          // now touches and answer with the row that covers what was asked for.
          const covering = await coalesceAndResolveCustom(
            tx,
            consultantProfileId,
            { startsAt: startTime, endsAt: endTime },
          );
          const { uncoveredUpcoming } = await settleAvailabilityWrite(
            tx,
            consultantProfileId,
          );
          return NextResponse.json(
            { data: covering, uncoveredUpcoming },
            { status: 201 },
          );
        },
        {
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
          // The defaults are sized for one statement; this body is a read, a
          // write and a whole-set rewrite behind PG_POOL_MAX=1.
          maxWait: 10_000,
          timeout: 15_000,
        },
      ),
    );
  } catch (error) {
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "scheduling" } },
    );
    console.error("Error creating custom slot:", error);
    return NextResponse.json(
      {
        error: "An error occurred while creating the custom availability slot",
      },
      { status: 500 },
    );
  }
}
