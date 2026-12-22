import { withPlanCurrency } from "@/lib/payments/settlement-currency";
import { PROFILE_OWNER_SELECT } from "@/lib/booking/list-selects";
import * as Sentry from "@sentry/nextjs";
import { NextResponse } from "next/server";
import { managedAsNamedExpertWhere } from "@/lib/enterprise/membership-guards";
import prisma from "@/lib/prisma";
import {
  liveParticipant,
  NOT_COLLABORATOR_ROW,
} from "@/lib/booking/participants";
import { Prisma } from "@prisma/client";
import { transformNestedPlanTopics } from "@/lib/topics";
import {
  requireApiAuth,
  isPrivileged,
  forbiddenResponse,
} from "@/lib/auth-helpers";
import { resolveOrgScope, scopeToPlanHostWhere } from "@/lib/api/scope/parse";
import { OPEN_INTEREST } from "@/lib/booking/interest/lifecycle";

// =============================================================================
// Prisma Query Types - Derived from actual query shape for type safety
// =============================================================================

const webinarInclude = {
  webinarPlan: {
    include: {
      expertProfile: PROFILE_OWNER_SELECT,
      topics: true,
    },
  },
  appointment: {
    include: {
      // Read for the seat count only: the ids are dropped before the answer.
      participants: {
        where: { ...liveParticipant(), ...NOT_COLLABORATOR_ROW },
        select: { userId: true },
      },
      occurrences: {
        where: { deletedAt: null },
        orderBy: { startsAt: "asc" as const },
        include: {
          // #1061 — without this the planner cannot tell that the host has
          // already ended the call, so its Join gate could only ever expire on
          // the clock. Two columns per row.
          meeting: {
            select: { id: true, endedAt: true, endedReason: true },
          },
        },
      },
    },
  },
} satisfies Prisma.WebinarInclude;

/**
 * How far either side of now a class slot row has to be to matter to the
 * planner. The only reader of these rows is the Join affordance, and a run
 * that is joinable now cannot have started, or end, outside a day of now — so
 * the bound drops rows the join path could never pick while keeping every run
 * it can pick whole. Truncating a run mid-way would re-split the room #1061
 * just closed, which is why the window is a day and not the join window.
 *
 * The card's displayed date does not read these rows any more: it reads
 * `firstSessionAt`, a separate unwindowed lookup, because a class whose
 * sessions all fall outside this window arrives here with zero slots (#1346).
 */
const PLANNER_CLASS_SLOT_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Bounded by `now`, so this is a factory rather than the module-level constant
 * the webinar side can be.
 */
const classInclude = (now: Date) =>
  ({
    classPlan: {
      include: {
        expertProfile: PROFILE_OWNER_SELECT,
        topics: true,
        classContents: {
          orderBy: {
            order: "asc" as const,
          },
        },
      },
    },
    appointment: {
      include: {
        // #1080 — the planner derives a class's joinable session from these
        // rows, and `appointments: true` returned none of them, so every class
        // reported "No joinable session found" at every hour of every day.
        // Only the fields the join path reads: this route trims deliberately,
        // and the attendee `user` rows the webinar side carries are not read
        // here (the class participant count has its own batched query).
        // `meeting` is not optional — without it `getSessionJoinState`
        // can only expire on the clock and never sees a host-ended call, the
        // same reason `webinarInclude` selects it.
        occurrences: {
          where: {
            deletedAt: null,
            startsAt: {
              gte: new Date(now.getTime() - PLANNER_CLASS_SLOT_WINDOW_MS),
              lte: new Date(now.getTime() + PLANNER_CLASS_SLOT_WINDOW_MS),
            },
          },
          orderBy: { startsAt: "asc" as const },
          select: {
            id: true,
            startsAt: true,
            endsAt: true,
            isTentative: true,
            completionStatus: true,
            meeting: {
              select: { id: true, endedAt: true, endedReason: true },
            },
          },
        },
      },
    },
  }) satisfies Prisma.ClassInclude;

// Derive types from the include objects via the extended client — raw
// GetPayload would re-introduce bigint money fields (#780).
type PlannerWebinar = Prisma.Result<
  typeof prisma.webinar,
  { include: typeof webinarInclude },
  "findFirstOrThrow"
>;
type PlannerClass = Prisma.Result<
  typeof prisma.class,
  { include: ReturnType<typeof classInclude> },
  "findFirstOrThrow"
>;

// Response types with discriminators and role annotations
type WebinarEvent = PlannerWebinar & {
  type: "webinar";
  collaboratorRole: string;
  isCollaborated: boolean;
  /** Open appointment-waitlist rows on this event; a count, never names. */
  waitingCount: number;
};
type ClassEvent = PlannerClass & {
  type: "class";
  collaboratorRole: string;
  isCollaborated: boolean;
  // #1346 — classInclude's slots are windowed to ±24h of now for the Join
  // affordance, so a class whose sessions fall outside that day arrives with
  // zero slots here; the card's date comes from this field instead.
  firstSessionAt: string | null;
  /** Open appointment-waitlist rows on this batch; a count, never names. */
  waitingCount: number;
};

interface PlannerData {
  webinars: WebinarEvent[];
  classes: ClassEvent[];
  participantCounts: Record<string, number>;
}

// =============================================================================
// Helper Functions
// =============================================================================

/**
 * Webinar participant counts computed from the ALREADY-FETCHED webinar rows
 * (webinarInclude carries appointment.participants) — the old
 * helper re-queried the same rows from Postgres a second time per request.
 * FIX #556 semantics preserved: live seats only, deduplicated per webinar,
 * consultant host excluded.
 */
function countWebinarParticipants(
  webinars: Array<{
    id: string;
    appointment: { participants: Array<{ userId: string }> } | null;
  }>,
  excludeConsultantUserId?: string,
): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const webinar of webinars) {
    const uniqueUserIds = new Set<string>();
    for (const seat of webinar.appointment?.participants || []) {
      if (seat.userId !== excludeConsultantUserId) {
        uniqueUserIds.add(seat.userId);
      }
    }
    counts[webinar.id] = uniqueUserIds.size;
  }
  return counts;
}

/** Open appointment-waitlist rows per appointment, in one grouped read. */
async function getWaitingCounts(
  appointmentIds: string[],
): Promise<Map<string, number>> {
  if (appointmentIds.length === 0) return new Map();
  const rows = await prisma.appointmentWaitlist.groupBy({
    by: ["appointmentId"],
    where: {
      appointmentId: { in: appointmentIds },
      status: { in: OPEN_INTEREST },
    },
    _count: { _all: true },
  });
  return new Map(rows.map((r) => [r.appointmentId, r._count._all]));
}

/**
 * Class participant counts still need their one batched query — classInclude
 * now carries slot rows (#1080) but not the attendees on them, and it is
 * bounded to a day either side of now, so the user ids are not in memory and
 * counting from them would under-report. FIX #142: batched, never N+1.
 */
async function getClassParticipantCounts(
  classIds: string[],
  excludeConsultantUserId?: string,
): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};

  if (classIds.length > 0) {
    const classCounts = await prisma.class.findMany({
      where: { id: { in: classIds } },
      select: {
        id: true,
        appointment: {
          select: {
            participants: {
              where: { ...liveParticipant(), ...NOT_COLLABORATOR_ROW },
              select: { userId: true },
            },
          },
        },
      },
    });

    for (const classEvent of classCounts) {
      // Unique users on the class's one wrapper (#1554).
      // FIX #556: Exclude the consultant host from participant count
      const uniqueUserIds = new Set<string>();

      for (const seat of classEvent.appointment?.participants ?? []) {
        if (seat.userId !== excludeConsultantUserId) {
          uniqueUserIds.add(seat.userId);
        }
      }

      counts[classEvent.id] = uniqueUserIds.size;
    }
  }

  return counts;
}

// =============================================================================
// Route Handler
// =============================================================================

export async function GET(
  request: Request,
  { params }: { params: Promise<{ consultantId: string }> },
) {
  const authResult = await requireApiAuth();
  if (authResult.error) return authResult.error;
  const { session } = authResult;

  try {
    const { consultantId } = await params;

    if (
      !isPrivileged(session.user.role) &&
      session.user.expertProfileId !== consultantId
    ) {
      return forbiddenResponse("You can only access your own planner");
    }

    if (!consultantId) {
      return NextResponse.json(
        { error: "Consultant ID is required" },
        { status: 400 },
      );
    }

    // B1-personal-retrofit: parse + authorize ?orgScope=. Filter applies
    // to the appointment.organizationId attached to each Webinar/Class.
    // Plans without bookings yet are NOT filtered (the planner shows
    // owned + collaborated plans regardless of whether anyone has
    // booked them).
    const url = new URL(request.url);
    const consultantUser = await prisma.expertProfile.findUnique({
      where: { id: consultantId },
      select: { userId: true },
    });
    const callerMemberships = consultantUser
      ? await prisma.orgMembership.findMany({
          where: { userId: consultantUser.userId, status: "ACTIVE" },
          select: {
            organizationId: true,
            status: true,
            role: true,
            organization: { select: { status: true } },
          },
        })
      : [];
    const scopeResolution = resolveOrgScope({
      raw: url.searchParams.get("orgScope"),
      memberships: callerMemberships,
      userRole: session.user.role,
      userId: session.user.id,
      // Self-scoped consultant endpoint.
      allowAllForOwner: true,
    });
    if (!scopeResolution.ok) {
      return NextResponse.json(
        { error: scopeResolution.message, code: scopeResolution.code },
        { status: scopeResolution.status },
      );
    }
    // Split on the plan's host org: personal inventory is every event on a
    // plan no org hosts, booked or not.
    const planHost = scopeToPlanHostWhere(scopeResolution.scope);

    // Read once, so the owned and collaborated class queries bound their slot
    // rows to the same instant and a session cannot straddle the two.
    const classSlotsAround = classInclude(new Date());

    const managedPlans = managedAsNamedExpertWhere(consultantId);

    // Fetch owned plans, collaborated plans, and collaborator roles in parallel
    const [
      ownedWebinarsRaw,
      ownedClassesRaw,
      collabWebinarsRaw,
      collabClassesRaw,
      collabRoles,
    ] = await Promise.all([
      // The plans this expert manages: an organisation's plan only while its
      // active expert.
      prisma.webinar.findMany({
        relationLoadStrategy: "join",
        where: { webinarPlan: { ...managedPlans, ...planHost } },
        include: webinarInclude,
      }),
      prisma.class.findMany({
        relationLoadStrategy: "join",
        where: { classPlan: { ...managedPlans, ...planHost } },
        include: classSlotsAround,
      }),
      // Collaborated plans (only ACCEPTED)
      prisma.webinar.findMany({
        relationLoadStrategy: "join",
        where: {
          webinarPlan: {
            ...planHost,
            collaborators: {
              some: { expertProfileId: consultantId, status: "ACCEPTED" },
            },
          },
        },
        include: webinarInclude,
      }),
      prisma.class.findMany({
        relationLoadStrategy: "join",
        where: {
          classPlan: {
            ...planHost,
            collaborators: {
              some: { expertProfileId: consultantId, status: "ACCEPTED" },
            },
          },
        },
        include: classSlotsAround,
      }),
      // Collaborator role lookups (#784 — one merged model for both plan types)
      prisma.collaborator.findMany({
        where: { expertProfileId: consultantId, status: "ACCEPTED" },
        select: { webinarPlanId: true, classPlanId: true, role: true },
      }),
    ]);

    // Build role lookup maps — exactly one plan FK is set per record (#784)
    const webinarRoleMap: Record<string, string> = {};
    const classRoleMap: Record<string, string> = {};
    for (const c of collabRoles) {
      if (c.webinarPlanId) webinarRoleMap[c.webinarPlanId] = c.role;
      else if (c.classPlanId) classRoleMap[c.classPlanId] = c.role;
    }

    // Collect owned IDs for deduplication
    const ownedWebinarIds = new Set(ownedWebinarsRaw.map((w) => w.id));
    const ownedClassIds = new Set(ownedClassesRaw.map((c) => c.id));

    // Filter out any collaborated plans that are also owned (defensive)
    const uniqueCollabWebinars = collabWebinarsRaw.filter(
      (w) => !ownedWebinarIds.has(w.id),
    );
    const uniqueCollabClasses = collabClassesRaw.filter(
      (c) => !ownedClassIds.has(c.id),
    );

    // Transform topics and annotate with roles
    const webinars: WebinarEvent[] = [
      ...ownedWebinarsRaw.map((w) => ({
        ...withPlanCurrency(transformNestedPlanTopics(w, "webinarPlan")),
        type: "webinar" as const,
        collaboratorRole: "HOST",
        isCollaborated: false,
        waitingCount: 0,
      })),
      ...uniqueCollabWebinars.map((w) => ({
        ...withPlanCurrency(transformNestedPlanTopics(w, "webinarPlan")),
        type: "webinar" as const,
        collaboratorRole: webinarRoleMap[w.webinarPlanId] || "COLLABORATOR",
        isCollaborated: true,
        waitingCount: 0,
      })),
    ];

    const classes: ClassEvent[] = [
      ...ownedClassesRaw.map((c) => ({
        ...withPlanCurrency(transformNestedPlanTopics(c, "classPlan")),
        type: "class" as const,
        collaboratorRole: "HOST",
        isCollaborated: false,
        firstSessionAt: null,
        waitingCount: 0,
      })),
      ...uniqueCollabClasses.map((c) => ({
        ...withPlanCurrency(transformNestedPlanTopics(c, "classPlan")),
        type: "class" as const,
        collaboratorRole: classRoleMap[c.classPlanId] || "COLLABORATOR",
        isCollaborated: true,
        firstSessionAt: null,
        waitingCount: 0,
      })),
    ];

    // #1346 — classInclude's slot window drops rows outside ±24h of now, so
    // the earliest session must be read separately, unwindowed, in one
    // batched query rather than per-card.
    const classAppointmentIds = classes.flatMap((c) =>
      c.appointment ? [c.appointment.id] : [],
    );
    if (classAppointmentIds.length > 0) {
      const earliestSlots = await prisma.appointmentOccurrence.groupBy({
        by: ["appointmentId"],
        where: {
          appointmentId: { in: classAppointmentIds },
          deletedAt: null,
          completionStatus: { notIn: ["CANCELLED", "RESCHEDULED"] },
        },
        _min: { startsAt: true },
      });
      const appointmentToClassId: Record<string, string> = {};
      for (const c of classes) {
        if (c.appointment) appointmentToClassId[c.appointment.id] = c.id;
      }
      const earliestByClassId: Record<string, Date> = {};
      for (const row of earliestSlots) {
        const classId = appointmentToClassId[row.appointmentId];
        const startsAt = row._min.startsAt;
        if (!classId || !startsAt) continue;
        const existing = earliestByClassId[classId];
        if (!existing || startsAt < existing) {
          earliestByClassId[classId] = startsAt;
        }
      }
      for (const c of classes) {
        c.firstSessionAt = earliestByClassId[c.id]?.toISOString() ?? null;
      }
    }

    // Participant counts for all events (owned + collaborated).
    // FIX #556: the consultant's own userId is excluded — reuse the
    // consultantUser already fetched for org-scope resolution above (the
    // old code re-fetched the identical row here).
    const classIds = classes.map((c) => c.id);
    const participantCounts = {
      ...countWebinarParticipants(webinars, consultantUser?.userId),
      ...(await getClassParticipantCounts(classIds, consultantUser?.userId)),
    };

    const waitingCounts = await getWaitingCounts(
      [...webinars, ...classes].flatMap((e) =>
        e.appointment ? [e.appointment.id] : [],
      ),
    );
    for (const event of [...webinars, ...classes]) {
      if (event.appointment) {
        event.waitingCount = waitingCounts.get(event.appointment.id) ?? 0;
      }
    }

    // Counted above; who holds the seats is not the planner's to send.
    for (const webinar of webinars) {
      if (webinar.appointment) webinar.appointment.participants = [];
    }

    const plannerData: PlannerData = {
      webinars,
      classes,
      participantCounts,
    };

    return NextResponse.json({
      data: plannerData,
      success: true,
    });
  } catch (error) {
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "dashboard" } },
    );
    console.error("Error fetching planner data:", error);
    return NextResponse.json(
      { error: "Failed to fetch planner data" },
      { status: 500 },
    );
  }
}
