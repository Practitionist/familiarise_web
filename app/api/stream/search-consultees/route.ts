import * as Sentry from "@sentry/nextjs";
import { NextRequest, NextResponse } from "next/server";
import prisma from "lib/prisma";
import {
  liveParticipant,
  NOT_COLLABORATOR_ROW,
} from "@/lib/booking/participants";

import { getSession } from "@/lib/auth-server";
import {
  dmEligibleStatusFilter,
  excludeNonDmDirectBooking,
} from "@/lib/stream/dm-eligibility-statuses";
import { buildBookingOrgScopeWhere } from "@/lib/stream/event-channel-service";
// See schemas/stream-search.ts for why the shape does not live here.
import {
  ConsulteeSearchResultSchema,
  type ConsulteeSearchResult,
} from "@/schemas/stream-search";

/**
 * Search consultees of the current consultant
 * Returns only users who have an active relationship with the consultant
 */
export async function GET(req: NextRequest) {
  try {
    const session = await getSession();

    if (!session?.user?.id) {
      return NextResponse.json(
        { error: "Authentication required" },
        { status: 401 },
      );
    }

    // Capability, not PlatformRole (#org-appts): gate on owning a consultantProfile.
    // An org EXPERT (whose top-level role may be LEARNER) legitimately searches
    // the consultees they're delivering to; the old `role !== "CONSULTANT"` half
    // wrongly blocked them. The query is already scoped to their own profile id.
    // consultantProfileId is already on the session (customSession) — no re-query.
    if (!session.user.expertProfileId) {
      return NextResponse.json(
        { error: "Only consultants can search consultees" },
        { status: 403 },
      );
    }

    const consultantProfileId = session.user.expertProfileId;
    const searchParams =
      req.nextUrl?.searchParams ?? new URL(req.url).searchParams;
    const searchTerm = searchParams.get("term")?.trim().toLowerCase() || "";
    const excludeIds = searchParams.get("exclude")?.split(",") || [];
    const consultationScopeWhere = buildBookingOrgScopeWhere(
      searchParams,
      "consultationPlan",
    );
    const subscriptionScopeWhere = buildBookingOrgScopeWhere(
      searchParams,
      "mentorshipPlan",
    );
    const webinarScopeWhere = buildBookingOrgScopeWhere(
      searchParams,
      "webinarPlan",
    );
    const classScopeWhere = buildBookingOrgScopeWhere(
      searchParams,
      "classPlan",
    );

    // Get all consultees from different relationship types
    const results: ConsulteeSearchResult[] = [];
    // Seeded with the caller as well as the caller-supplied exclusions. A user
    // holding BOTH profiles — a consultant who also books sessions — appears in
    // their own relationship queries the moment they are `requestedBy` on one of
    // their own plans or share a slot on their own event, and the only previous
    // filter was `excludeIds` from the query string plus the dialog's existing
    // members. So they could add themselves to a channel and end up as their own
    // counterparty. Self-exclusion belongs here, not in the caller.
    const seenUserIds = new Set<string>([...excludeIds, session.user.id]);
    const userSearchWhere =
      searchTerm !== ""
        ? {
            OR: [
              { name: { contains: searchTerm, mode: "insensitive" as const } },
              { email: { contains: searchTerm, mode: "insensitive" as const } },
            ],
          }
        : undefined;
    const deterministicOrderBy = [
      { createdAt: "desc" as const },
      { id: "asc" as const },
    ];

    // 1. Get consultees from active consultations
    const consultations = await prisma.consultation.findMany({
      where: {
        consultationPlan: {
          expertProfileId: consultantProfileId,
        },
        status: {
          ...dmEligibleStatusFilter(),
        },
        ...excludeNonDmDirectBooking(),
        ...(userSearchWhere ? { requestedBy: { user: userSearchWhere } } : {}),
        ...(consultationScopeWhere ? { AND: [consultationScopeWhere] } : {}),
      },
      orderBy: deterministicOrderBy,
      take: 100,
      include: {
        requestedBy: {
          include: {
            user: {
              select: {
                id: true,
                name: true,
                email: true,
                image: true,
              },
            },
          },
        },
      },
    });

    for (const consultation of consultations) {
      const consulteeUser = consultation.requestedBy?.user;
      if (
        consulteeUser &&
        !seenUserIds.has(consulteeUser.id) &&
        (searchTerm === "" ||
          consulteeUser.name?.toLowerCase().includes(searchTerm) ||
          consulteeUser.email?.toLowerCase().includes(searchTerm))
      ) {
        seenUserIds.add(consulteeUser.id);
        results.push({
          id: consulteeUser.id,
          name: consulteeUser.name,
          email: consulteeUser.email,
          image: consulteeUser.image,
          relationshipType: "consultation",
        });
      }
    }

    // 2. Get consultees from active subscriptions
    const subscriptions = await prisma.mentorship.findMany({
      where: {
        mentorshipPlan: {
          expertProfileId: consultantProfileId,
        },
        status: {
          ...dmEligibleStatusFilter(),
        },
        ...excludeNonDmDirectBooking(),
        ...(userSearchWhere ? { requestedBy: { user: userSearchWhere } } : {}),
        ...(subscriptionScopeWhere ? { AND: [subscriptionScopeWhere] } : {}),
      },
      orderBy: deterministicOrderBy,
      take: 100,
      include: {
        requestedBy: {
          include: {
            user: {
              select: {
                id: true,
                name: true,
                email: true,
                image: true,
              },
            },
          },
        },
      },
    });

    for (const subscription of subscriptions) {
      const consulteeUser = subscription.requestedBy?.user;
      if (
        consulteeUser &&
        !seenUserIds.has(consulteeUser.id) &&
        (searchTerm === "" ||
          consulteeUser.name?.toLowerCase().includes(searchTerm) ||
          consulteeUser.email?.toLowerCase().includes(searchTerm))
      ) {
        seenUserIds.add(consulteeUser.id);
        results.push({
          id: consulteeUser.id,
          name: consulteeUser.name,
          email: consulteeUser.email,
          image: consulteeUser.image,
          relationshipType: "subscription",
        });
      }
    }

    const liveSeat = { ...liveParticipant(), ...NOT_COLLABORATOR_ROW };
    const participantFilter = userSearchWhere
      ? { ...liveSeat, user: userSearchWhere }
      : liveSeat;

    const eventInclude = {
      appointment: {
        select: {
          participants: {
            where: participantFilter,
            take: 100,
            select: {
              user: {
                select: { id: true, name: true, email: true, image: true },
              },
            },
          },
        },
      },
    };

    const appendEventAttendees = (
      events: {
        appointment?: {
          participants: {
            user: {
              id: string;
              name: string | null;
              email: string | null;
              image: string | null;
            } | null;
          }[];
        } | null;
      }[],
      relationshipType: "webinar" | "class",
    ) => {
      for (const item of events) {
        for (const seat of item.appointment?.participants ?? []) {
          const attendeeUser = seat.user;
          if (
            attendeeUser &&
            !seenUserIds.has(attendeeUser.id) &&
            (searchTerm === "" ||
              attendeeUser.name?.toLowerCase().includes(searchTerm) ||
              attendeeUser.email?.toLowerCase().includes(searchTerm))
          ) {
            seenUserIds.add(attendeeUser.id);
            results.push({
              id: attendeeUser.id,
              name: attendeeUser.name,
              email: attendeeUser.email,
              image: attendeeUser.image,
              relationshipType,
            });
          }
        }
      }
    };

    // 3. Get attendees from webinars — everyone connected to a session slot.
    const webinars = await prisma.webinar.findMany({
      where: {
        webinarPlan: { expertProfileId: consultantProfileId },
        status: { in: ["SCHEDULED", "COMPLETED"] },
        ...(userSearchWhere
          ? { appointment: { participants: { some: participantFilter } } }
          : {}),
        ...(webinarScopeWhere ? { AND: [webinarScopeWhere] } : {}),
      },
      orderBy: deterministicOrderBy,
      take: 100,
      include: eventInclude,
    });
    appendEventAttendees(webinars, "webinar");

    // 4. Get attendees from classes — everyone connected to a session slot.
    const classes = await prisma.class.findMany({
      where: {
        classPlan: { expertProfileId: consultantProfileId },
        status: { in: ["SCHEDULED", "COMPLETED"] },
        ...(userSearchWhere
          ? { appointment: { participants: { some: participantFilter } } }
          : {}),
        ...(classScopeWhere ? { AND: [classScopeWhere] } : {}),
      },
      orderBy: deterministicOrderBy,
      take: 100,
      include: eventInclude,
    });
    appendEventAttendees(classes, "class");

    // Sort by name
    results.sort((a, b) => (a.name || "").localeCompare(b.name || ""));

    // Validated against the same schema the dialog derives its type from, so
    // a drift in this handler fails here rather than showing up as a blank row.
    return NextResponse.json({
      success: true,
      consultees: ConsulteeSearchResultSchema.array().parse(
        results.slice(0, 50),
      ),
      total: results.length,
    });
  } catch (error) {
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "stream" } },
    );
    console.error("Error searching consultees:", error);
    return NextResponse.json(
      { error: "Failed to search consultees" },
      { status: 500 },
    );
  }
}
