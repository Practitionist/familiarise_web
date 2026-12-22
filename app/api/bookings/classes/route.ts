import * as Sentry from "@sentry/nextjs";
import prisma from "@/lib/prisma";

import { NextRequest, NextResponse } from "next/server";
import type { Prisma } from "@prisma/client";
import { withPlanCurrency } from "@/lib/payments/settlement-currency";
import { transformNestedPlanTopics } from "@/lib/topics";
import { requireApiAuth } from "@/lib/auth-helpers";
import { scopeToPlanHostWhere } from "@/lib/api/scope/parse";
import {
  HOST_WITH_CONTACT,
  learnerLiveSeat,
  readEventListQuery,
} from "@/lib/api/bookings/event-list-query";
import { withListPaymentCurrency } from "@/lib/booking/list-selects";
import { consultantPublicScalars } from "@/lib/data/consultant-public";

/** The unscheduled side list is a to-do list, not a history. */
const UNSCHEDULED_TAKE = 100;

export async function GET(request: NextRequest) {
  // Require authentication (middleware already enforces cookie presence for /api/bookings/)
  const authResult = await requireApiAuth();
  if (authResult.error) return authResult.error;
  const { session } = authResult;

  try {
    const { searchParams } = new URL(request.url);
    const query = await readEventListQuery({
      searchParams,
      user: session.user,
      noun: "classes",
      refuseDatesOnUnscheduled: false,
    });
    if (!query.ok) return query.response;
    const {
      learnerProfileId,
      expertProfileId: consultantProfileId,
      startDateStr,
      endDateStr,
      unscheduled,
      scope,
    } = query;

    // Rows carry no organizationId of their own: the org is the plan's, so the scope filters through the plan relation.
    const classPlanOrgWhere: Prisma.ClassPlanWhereInput | undefined =
      scopeToPlanHostWhere(scope);

    let classes;

    const dateFilter =
      startDateStr && endDateStr
        ? {
            // Filter classes where the class's own start date falls within the range
            schedulingPeriodStartsAt: {
              gte: new Date(startDateStr),
              lte: new Date(endDateStr),
            },
          }
        : {};

    if (learnerProfileId) {
      classes = await prisma.class
        .findMany({
          relationLoadStrategy: "join",
          where: {
            ...(classPlanOrgWhere && { classPlan: classPlanOrgWhere }),
            OR: [
              // Get classes where consultee is registered through appointments
              { appointment: learnerLiveSeat(learnerProfileId) },
            ],
            ...dateFilter,
          },
          include: {
            classPlan: {
              include: {
                expertProfile: HOST_WITH_CONTACT,
                classContents: {
                  orderBy: {
                    order: "asc",
                  },
                },
              },
            },
            appointment: {
              include: {
                occurrences: { orderBy: { startsAt: "asc" } },
                // A group appointment carries every attendee's Payment; return only this consultee's.
                payments: {
                  where: {
                    user: { learnerProfile: { id: learnerProfileId } },
                  },
                },
              },
            },
          },
          orderBy: [
            {
              schedulingPeriodStartsAt: "desc",
            },
            {
              status: "asc",
            },
          ],
        })
        .then((rows) => rows.map(withListPaymentCurrency));
    } else if (consultantProfileId) {
      classes = await prisma.class.findMany({
        relationLoadStrategy: "join",
        where: {
          classPlan: {
            expertProfileId: consultantProfileId,
            ...(classPlanOrgWhere ?? {}),
          },
          ...dateFilter,
          ...(unscheduled && {
            appointment: null,
            status: { notIn: ["CANCELLED" as const, "COMPLETED" as const] },
          }),
        },
        include: {
          classPlan: {
            include: {
              expertProfile: { select: consultantPublicScalars },
              topics: true,
              classContents: {
                orderBy: {
                  order: "asc",
                },
              },
            },
          },
          // #1346 — the planner card shows a class's first session, so the
          // allocated slots have to travel with the run; `appointment: true`
          // alone left the card falling back to the authoring window.
          appointment: {
            include: {
              occurrences: { orderBy: { startsAt: "asc" } },
            },
          },
        },
        ...(unscheduled && {
          orderBy: { createdAt: "desc" as const },
          take: UNSCHEDULED_TAKE,
        }),
      });
    } else {
      classes = await prisma.class.findMany({
        relationLoadStrategy: "join",
        where: {
          ...(classPlanOrgWhere && { classPlan: classPlanOrgWhere }),
          ...dateFilter,
        },
        include: {
          classPlan: {
            include: {
              topics: true,
            },
          },
          appointment: true,
        },
      });
    }

    // Transform topics from objects to strings in nested classPlan
    const transformedClasses = classes.map((c) =>
      withPlanCurrency(transformNestedPlanTopics(c, "classPlan")),
    );

    return NextResponse.json({ data: transformedClasses }, { status: 200 });
  } catch (error) {
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "bookings" } },
    );
    console.error("Error fetching classes:", error);
    return NextResponse.json(
      { error: "An error occurred while fetching classes" },
      { status: 500 },
    );
  }
}
