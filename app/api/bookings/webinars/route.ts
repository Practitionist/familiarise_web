import * as Sentry from "@sentry/nextjs";
import prisma from "@/lib/prisma";

import { NextRequest, NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { withPlanCurrency } from "@/lib/payments/settlement-currency";
import { transformNestedPlanTopics } from "@/lib/topics";
import { requireApiAuth } from "@/lib/auth-helpers";
import { scopeToPlanHostWhere } from "@/lib/api/scope/parse";
import {
  HOST_WITH_CONTACT,
  learnerLiveSeat,
  occurrenceBetween,
  readEventListQuery,
} from "@/lib/api/bookings/event-list-query";
import { withListPaymentCurrency } from "@/lib/booking/list-selects";
import { consultantPublicScalars } from "@/lib/data/consultant-public";
import { liveOccurrenceWhere } from "@/lib/appointments/occurrences";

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
      noun: "webinars",
      refuseDatesOnUnscheduled: true,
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
    const webinarPlanOrgWhere: Prisma.WebinarPlanWhereInput | undefined =
      scopeToPlanHostWhere(scope);

    let webinars;

    const dateFilter =
      startDateStr && endDateStr
        ? { appointment: occurrenceBetween(startDateStr, endDateStr) }
        : {};

    if (learnerProfileId) {
      webinars = await prisma.webinar
        .findMany({
          relationLoadStrategy: "join",
          where: {
            ...(webinarPlanOrgWhere && { webinarPlan: webinarPlanOrgWhere }),
            OR: [
              // Get webinars where consultee is registered through appointments
              { appointment: learnerLiveSeat(learnerProfileId) },
            ],
            ...dateFilter,
          },
          include: {
            webinarPlan: {
              include: {
                expertProfile: HOST_WITH_CONTACT,
                topics: true,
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
        })
        .then((rows) => rows.map(withListPaymentCurrency));
    } else if (consultantProfileId) {
      const whereClause: Prisma.WebinarWhereInput = {
        webinarPlan: {
          expertProfileId: consultantProfileId,
          ...(webinarPlanOrgWhere ?? {}),
        },
        ...(unscheduled && {
          appointment: null,
          status: { notIn: ["CANCELLED" as const, "COMPLETED" as const] },
        }),
      };

      if (startDateStr && endDateStr) {
        whereClause.appointment = occurrenceBetween(startDateStr, endDateStr);
      }

      webinars = await prisma.webinar.findMany({
        relationLoadStrategy: "join",
        where: whereClause,
        include: {
          webinarPlan: {
            include: {
              expertProfile: { select: consultantPublicScalars },
              topics: true,
            },
          },
          appointment: {
            include: {
              // The planner card schedules a webinar at its first live session;
              // a replaced RESCHEDULED row must not own [0].
              occurrences: {
                where: liveOccurrenceWhere,
                orderBy: { startsAt: "asc" },
              },
            },
          },
        },
        ...(unscheduled && {
          orderBy: { createdAt: "desc" as const },
          take: UNSCHEDULED_TAKE,
        }),
      });
    } else {
      webinars = await prisma.webinar.findMany({
        relationLoadStrategy: "join",
        where: {
          ...(webinarPlanOrgWhere && { webinarPlan: webinarPlanOrgWhere }),
          ...dateFilter,
        },
        include: {
          webinarPlan: {
            include: {
              expertProfile: { select: consultantPublicScalars },
              topics: true,
            },
          },
          appointment: {
            include: {
              occurrences: { orderBy: { startsAt: "asc" } },
            },
          },
        },
      });
    }

    // Transform topics from objects to strings in nested webinarPlan
    const transformedWebinars = webinars.map((w) =>
      withPlanCurrency(transformNestedPlanTopics(w, "webinarPlan")),
    );

    return NextResponse.json({ data: transformedWebinars }, { status: 200 });
  } catch (error) {
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "bookings" } },
    );
    console.error("Error fetching webinars:", error);
    return NextResponse.json(
      { error: "An error occurred while fetching webinars" },
      { status: 500 },
    );
  }
}

export async function POST(request: Request) {
  // Anonymous callers get the same 401 as every other booking route.
  const authResult = await requireApiAuth();
  if (authResult.error) return authResult.error;
  // #1583 B-P0-05: the legacy create required scheduledAt/endAt, wrote neither,
  // and trusted body.status. Webinars are created through the offering editor.
  void request;
  return NextResponse.json(
    {
      error:
        "Creating a webinar here is not supported. Use the offering editor " +
        "(POST /api/bookings/webinars/crud-with-plan), which schedules and " +
        "validates the event in one step.",
      code: "LEGACY_CREATE_NOT_SUPPORTED",
    },
    { status: 405 },
  );
}
