import { readProposedTimes } from "@/lib/booking/proposed-times";
import { ownSeatWhere } from "@/lib/booking/seat-clash";
import { z } from "zod";
import * as Sentry from "@sentry/nextjs";
import prisma from "@/lib/prisma";
import { withServerTiming } from "@/lib/observability/server-timing";
import {
  AppointmentSlot,
  BOOKING_STATUS,
  CustomSlot,
  isValidOvernightSlot,
  makeLocalizer,
  processAvailabilitySlots,
  synthesizeOrphanCells,
  THIRTY_MIN_MS,
  WeeklySlot,
} from "@/utils/scheduling-engine/intervals";
import { NextRequest, NextResponse } from "next/server";
import {
  buildExpertOccupancyWhere,
  OCCUPYING_OCCURRENCE_WHERE,
} from "@/utils/scheduling-engine/occupancyPolicy";
import {
  asHeld,
  EXTENSION_READ,
  holdsTimeDuring,
  type HeldSession,
} from "@/utils/scheduling-engine/extendedTime";
import { isOccupiedByLiveAppointment } from "@/utils/scheduling-engine/ScheduleValidationService";
import { getSession } from "@/lib/auth-server";
import {
  buildHeldBuckets,
  buildOverlapMetaIndex,
  isHeldOnly,
  overlapMetaCandidatesFor,
  type OverlapAppointmentMeta,
  type AppointmentForOverlapMeta,
} from "@/lib/booking/overlap-meta";
import { isPrivileged } from "@/lib/auth-helpers";
import { rolesWithOrgPermission } from "@/lib/auth/org-permissions";
import { apiError } from "@/lib/errors/api-error";
import { malformedIdResponse } from "@/lib/api/parse";
import { Refusal } from "@/lib/errors/refusal";
import {
  availabilityGridEtag,
  horizonBucket,
  ifNoneMatchSatisfied,
  leadTimeBucket,
  readAvailabilityGridMarker,
  mentorshipQuotaFold,
} from "@/lib/scheduling/availabilityGridMarker";
import {
  cellLimitReached,
  computeGridQuota,
  quotaDayKey,
  type GridQuota,
} from "@/lib/scheduling/grid-quota";
import { soldTermsOf, mentorshipEntitlement } from "@/lib/booking/entitlement";
import {
  isBeyondBookingHorizon,
  LEAD_PURPOSES,
  leadMsFor,
  MAX_BOOKING_HORIZON_MS,
} from "@/lib/booking/lead-time";
import {
  createWeeklyCoverage,
  partitionWeeklyRows,
  weeklyRowLocalDurationMinutes,
  type NullableWeeklyRowLocalColumns,
} from "@/utils/schedule/weekly-projection";
import { reportIncompleteWeeklyRows } from "@/lib/scheduling/incomplete-weekly-rows";
import {
  anomalyCollector,
  occupiedIntervalsIn,
} from "@/lib/appointments/normalize";
import { scheduleAnomalyReport } from "@/lib/appointments/report-anomalies";
import type { TIntervalTiming } from "@/types/slots";
import type { BookingStatus } from "@/utils/scheduling-engine/intervals";

/** A weekly row as loaded, before its local columns are checked. */
type StoredWeeklyRow = { id: string } & NullableWeeklyRowLocalColumns;

type SlotTimingWithOverlap = TIntervalTiming & {
  isAllocated: boolean;
  bookingStatus: BookingStatus;
  overlappingAppointments?: OverlapAppointmentMeta[];
  /** Free for the host, but an accepted co-host has not published this half-hour. */
  outsideCoHostHours?: true;
  /** Those co-hosts' first names; only for a viewer who may see names. */
  outsideCoHostHoursOf?: string[];
  /** Starts later than a 1:1 booking may be placed. */
  beyondHorizon?: true;
  /** The caller's own session covers it; never sent about anyone else. */
  viewerBusy?: true;
  /** A booked session of the host's own that no published window covers; only for a viewer who sees booking details. */
  outsidePublishedHours?: true;
  /** Wholly held for a host booking that is not confirmed yet; only for a viewer who sees booking details. */
  onHold?: true;
};

// #1164 — browser-only cache for the polling grid. `private`, not the sibling's
// `public, s-maxage`: the same URL answers differently by session (the
// includeAppointmentDetails/learnerUserId gates below), so a shared cache
// would cross identities. Bounded staleness is safe — allocation re-validates
// server-side — and the one caller that must never see it, the post-allocation
// refetch, asks for `cache: "no-store"` (AllocationService, #1164).
// No SWR: the 60s poll and return-tick must repaint fresh, not one-interval-old.
const GridLeadQuerySchema = z.object({
  purpose: z.enum(LEAD_PURPOSES).default("book"),
  unpaid: z.enum(["1"]).optional(),
});

// The body depends on the signed-in viewer, so a browser's stored copy is per cookie.
const GRID_CACHE_HEADERS = {
  "Cache-Control": "private, max-age=30",
  Vary: "Cookie",
} as const;

/**
 * The grid is O(window width) CPU, so a caller asking for a whole scheduling
 * period (1/6/12 months) ran past the ~26 s edge ceiling and got a text/plain
 * timeout. Every client asks for the visible day, week or month; anything
 * wider is refused so it paginates instead of timing out (supersedes #1577).
 */
// 32, not 31: a 31-day month that ends daylight-saving time is 31 d + 1 h of
// elapsed time, and the expert page reads a whole month in one call (#1785).
const MAX_AVAILABILITY_WINDOW_DAYS = 32;
const MAX_AVAILABILITY_WINDOW_MS =
  MAX_AVAILABILITY_WINDOW_DAYS * 24 * 60 * 60 * 1000;

/** Unbroken time some co-host has not published; `hostClosed` says it is not a cell of the host's own hours. */
interface CoHostClosedRun {
  startsAt: string;
  endsAt: string;
  outsideCoHostHours: true;
  hostClosed: true;
}

/** The half-hours of [start, end) that `covered` rejects, joined into runs. */
function closedRuns(
  start: Date,
  end: Date,
  covered: (start: Date, end: Date) => boolean,
): CoHostClosedRun[] {
  const runs: CoHostClosedRun[] = [];
  let runStart: number | null = null;
  const first = Math.floor(start.getTime() / THIRTY_MIN_MS) * THIRTY_MIN_MS;
  for (let t = first; t <= end.getTime(); t += THIRTY_MIN_MS) {
    const closed =
      t < end.getTime() && !covered(new Date(t), new Date(t + THIRTY_MIN_MS));
    if (closed) {
      runStart ??= t;
    } else if (runStart !== null) {
      runs.push({
        startsAt: new Date(runStart).toISOString(),
        endsAt: new Date(t).toISOString(),
        outsideCoHostHours: true,
        hostClosed: true,
      });
      runStart = null;
    }
  }
  return runs;
}

/** A missing or soft-deleted expert publishes nothing. */
function expertGone() {
  return NextResponse.json(
    {
      error: "This expert is no longer taking bookings.",
      code: "EXPERT_NOT_FOUND",
    },
    { status: 404 },
  );
}

/** Same answer whether the plan is missing, someone else's, or not theirs to read. */
function quotaRefused() {
  return NextResponse.json(
    {
      error: "You can't see the booking limits for this plan.",
      code: "QUOTA_FORBIDDEN",
    },
    { status: 403 },
  );
}

/** An occurrence that still belongs to the booking: painted "this booking", never "Limit reached". */
function isOwnLiveSession(o: {
  deletedAt: Date | null;
  completionStatus: string | null;
}): boolean {
  return (
    !o.deletedAt &&
    o.completionStatus !== "CANCELLED" &&
    o.completionStatus !== "RESCHEDULED"
  );
}

// An org operator acting for a member expert (RequestSchedulingTab
// mounts mode="allocate" for org admins allocating on an expert's behalf)
// is authorized the same as the owning expert. isPrivileged only covers
// PLATFORM staff, so without this an org admin 403s and loses the whole
// calendar rather than just the tooltip detail. The roles come from the org
// matrix; expertProfileId + persona: "EXPERT" identifies the org the
// expert belongs to.
//
// decision 10 — only for the org's own members. With a learner named,
// that person must be an ACTIVE member of the SAME org: the busy/free oracle
// used to answer for any user id on the platform.
async function isOrgAdminOfExpert(
  userId: string,
  expertId: string,
  learnerUserId?: string,
): Promise<boolean> {
  const expertMember = {
    orgMemberships: {
      some: {
        expertProfileId: expertId,
        persona: "EXPERT" as const,
        status: "ACTIVE" as const,
      },
    },
  };
  const membership = await prisma.orgMembership.findFirst({
    where: {
      userId,
      status: "ACTIVE",
      role: {
        in: rolesWithOrgPermission("appointments.allocate.calendarRead"),
      },
      organization: learnerUserId
        ? {
            AND: [
              expertMember,
              {
                orgMemberships: {
                  some: { userId: learnerUserId, status: "ACTIVE" },
                },
              },
            ],
          }
        : expertMember,
    },
    select: { id: true },
  });
  return !!membership;
}

type RouteContext = { params: Promise<{ expertId: string }> };

export async function GET(req: NextRequest, context: RouteContext) {
  return withServerTiming(() => readAvailabilityGrid(req, context));
}

async function readAvailabilityGrid(
  req: NextRequest,
  { params }: RouteContext,
) {
  try {
    const { expertId } = await params;
    const malformed = malformedIdResponse(expertId);
    if (malformed) return malformed;
    const { searchParams } = new URL(req.url);

    // Support both old and new parameter names for backward compatibility
    const startDateInUtc =
      searchParams.get("startDateInUtc") || searchParams.get("startDate");
    const endDateInUtc =
      searchParams.get("endDateInUtc") || searchParams.get("endDate");
    const timezone = searchParams.get("timezone") || "UTC";

    // #997 Phase 2 — explicit opt-in for the expert Allocate-Slots
    // calendar's per-interval tooltip metadata (title/participant name).
    // This route is otherwise PUBLIC (learner/trials browsing, see
    // middleware.ts) so the richer include is gated behind BOTH the flag
    // AND session ownership — a learner's request never satisfies the
    // ownership check, so their response is byte-identical to before.
    const includeAppointmentDetailsRequested =
      searchParams.get("includeAppointmentDetails") === "true";
    const requestedLearnerUserId = searchParams.get("learnerUserId");
    const webinarId = searchParams.get("webinarId");
    const classId = searchParams.get("classId");
    // A picker that lets the host go outside their own hours must still know
    // which of that time a co-host has closed.
    const wantsCoHostClosed = searchParams.get("coHostClosed") === "1";
    const wantsProposals = searchParams.get("proposals") === "1";
    const requestedMentorshipId = searchParams.get("mentorshipId");
    // The purpose picks the lead time the cells honour (`leadMsFor`), so the
    // grid never paints free what the writer for that purpose refuses.
    const leadQuery = GridLeadQuerySchema.safeParse({
      purpose: searchParams.get("purpose") ?? undefined,
      unpaid: searchParams.get("unpaid") ?? undefined,
    });
    if (!leadQuery.success) {
      return NextResponse.json(
        { error: "Unknown purpose", code: "VALIDATION_ERROR" },
        { status: 400 },
      );
    }
    const leadMs = leadMsFor(leadQuery.data.purpose, {
      settled: leadQuery.data.unpaid !== "1",
    });
    // A host moving their own webinar or class may land on that event's own time.
    const movingEvent =
      leadQuery.data.purpose === "reschedule" && Boolean(webinarId || classId);
    // So may a host planning their class again: the save replaces its sessions.
    // Unlike a move, the lead time stays the one the purpose names.
    const freesOwnSessions =
      movingEvent || (searchParams.get("replan") === "1" && Boolean(classId));
    // The booking horizon binds a 1:1 session, request or trial, placed or
    // moved: not a webinar, a class or a mentorship's plan weeks.
    const horizonApplies = !webinarId && !classId && !requestedMentorshipId;

    // The gates below need the caller's identity, so resolve it once. Skipped
    // on the public path, where none of these parameters is present.
    const session =
      includeAppointmentDetailsRequested ||
      requestedLearnerUserId ||
      requestedMentorshipId ||
      wantsProposals ||
      webinarId ||
      classId
        ? await getSession()
        : null;
    // Ownership is a fact about the database, not about the session.
    //
    // The session field is a snapshot from when the session was minted, so a
    // expert whose profile link changed since then fails this check while
    // requirePersonalProfileAccess — which re-reads the user — lets them onto
    // the page. The result was a page that rendered and then 403'd its own
    // calendar. Session first because it is free and almost always right; the
    // read only happens when it disagrees.
    const isOwningExpert =
      !!session?.user?.id &&
      (session.user.expertProfileId === expertId ||
        (await prisma.expertProfile.count({
          where: { id: expertId, userId: session.user.id },
        })) > 0);

    // Resolved lazily, only when details were asked for. The learner gate
    // below runs its own narrower check, which also needs the learner to be
    // a member of the admin's org (#1851 decision 10).
    let orgAdminCheck: Promise<boolean> | null = null;
    const isOrgAdmin = () => {
      if (!session?.user?.id) return Promise.resolve(false);
      orgAdminCheck ??= isOrgAdminOfExpert(session.user.id, expertId);
      return orgAdminCheck;
    };

    // Co-hosts' time is for whoever plans the event; anyone else naming it gets
    // the expert's plain grid.
    const plansEvent =
      Boolean(webinarId || classId) &&
      !!session?.user?.id &&
      (isOwningExpert ||
        isPrivileged(session.user.role) ||
        (await isOrgAdmin()));
    const plannedEvent = {
      webinarId: plansEvent ? webinarId : null,
      classId: plansEvent ? classId : null,
    };

    // A proposed time names a learner, so it goes only to the expert and staff;
    // anyone else asking gets the grid without it.
    const showsProposals =
      wantsProposals &&
      !!session?.user?.id &&
      (isOwningExpert || isPrivileged(session.user.role));

    let includeAppointmentDetails = false;
    if (includeAppointmentDetailsRequested) {
      // Three outcomes, not two.
      //
      // The detail payload carries plan titles and participant names. The
      // expert may see their own; platform staff may see anyone's. An org
      // admin allocating for a member expert needs the CALENDAR — which
      // cells are taken — but not what each block is: the expert's personal
      // bookings with unrelated learners are content, and ADR 20 gives an org
      // metadata, not content.
      //
      // So they are neither authorized nor refused. They get the same
      // busy/free grid a buyer gets, and the allocate surface works. 403ing
      // them cost the whole calendar over a tooltip they must not see anyway.
      const maySeeDetails =
        !!session?.user?.id &&
        (isOwningExpert || isPrivileged(session.user.role));
      const maySeeCalendar = maySeeDetails || (await isOrgAdmin());

      if (!maySeeCalendar) {
        return apiError({
          tag: "[Availability.GET]",
          error: new Refusal({
            code: "NOT_OWNER",
            httpStatus: 403,
            userMessage: "Only this expert can see their appointment details.",
            devMessage:
              "Forbidden: appointment details require expert ownership",
            context: { expertId, userId: session?.user?.id },
          }),
        });
      }
      includeAppointmentDetails = maySeeDetails;
    }

    // The allocator treats the LEARNER's bookings with ANY expert as
    // occupied, so a grid that only knows the expert paints cells green
    // that then fail validateNoConflicts. Callers who know whose calendar is
    // being booked pass it here.
    //
    // Gated because this route is otherwise PUBLIC: an ungated parameter would
    // be a busy/free oracle for any user id. You may ask about yourself, or the
    // expert (and staff) may ask about a learner booking with them.
    let learnerUserId: string | null = null;
    let learnerIsCaller = false;
    // A 1:1 door that asks before booking over the caller's own class or webinar
    // seat offers those times; only for the caller's own calendar.
    let overOwnSeats = false;
    if (requestedLearnerUserId) {
      // The org-admin arm belongs here too. This parameter only marks cells
      // BUSY — it carries no titles or names — so it is metadata, which ADR 20
      // does allow an org to see, and allocation is wrong without it: the grid
      // would paint cells green that validation then rejects. It answers only
      // for a learner in the admin's own org.
      const isSelf = session?.user?.id === requestedLearnerUserId;
      // Role gates must read fresh even on the cached path: the cached
      // session can lag a demotion or ban by ~5 min (#1807), and this branch
      // authorizes a cross-user oracle. The extra read runs only here — self
      // polls and the public path never reach it, so #1697's poll budget
      // is unchanged.
      const gateRole =
        !isSelf && !isOwningExpert
          ? (await getSession())?.user?.role
          : session?.user?.role;
      if (
        !isSelf &&
        !isOwningExpert &&
        !isPrivileged(gateRole) &&
        !(
          !!session?.user?.id &&
          (await isOrgAdminOfExpert(
            session.user.id,
            expertId,
            requestedLearnerUserId,
          ))
        )
      ) {
        return NextResponse.json(
          { error: "Forbidden: cannot read another user's calendar" },
          { status: 403 },
        );
      }
      learnerUserId = requestedLearnerUserId;
      learnerIsCaller = isSelf;
      overOwnSeats = isSelf && searchParams.get("overOwnSeats") === "1";
    }

    if (!startDateInUtc || !endDateInUtc) {
      return NextResponse.json(
        { error: "startDateInUtc and endDateInUtc are required" },
        { status: 400 },
      );
    }

    // Validate dates
    let startDate: Date, endDate: Date;
    try {
      startDate = new Date(startDateInUtc);
      endDate = new Date(endDateInUtc);
      if (isNaN(startDate.getTime()) || isNaN(endDate.getTime())) {
        throw new Error("Invalid date format");
      }
    } catch (_error) {
      return NextResponse.json(
        { error: "Dates must be in UTC ISO format" },
        { status: 400 },
      );
    }
    if (endDate <= startDate) {
      return NextResponse.json(
        { error: "endDateInUtc must be after startDateInUtc" },
        { status: 400 },
      );
    }
    if (endDate.getTime() - startDate.getTime() > MAX_AVAILABILITY_WINDOW_MS) {
      return NextResponse.json(
        {
          error: `That date range is too wide. Ask for up to ${MAX_AVAILABILITY_WINDOW_DAYS} days at a time — the visible week or month.`,
          code: "WINDOW_TOO_WIDE",
          maxWindowDays: MAX_AVAILABILITY_WINDOW_DAYS,
        },
        { status: 400 },
      );
    }

    // A client-controlled zone string reaches `new Intl.DateTimeFormat` in the
    // slot localizer, which throws RangeError on a bad IANA name — a 400, not
    // a 500. Validated here so every downstream use is safe.
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: timezone });
    } catch (_error) {
      return NextResponse.json(
        { error: "Invalid timezone: must be a valid IANA timezone name" },
        { status: 400 },
      );
    }

    const now = new Date();

    // The quota overlay. Authorized and folded before the conditional GET so
    // a 304 never serves it to a caller who has lost access; the fold reads
    // an aggregate, and the full occurrence list loads only on a 200.
    // `releasing` names the sessions a reschedule is moving: they count as
    // released, so their cycle place and their day are free to re-pick.
    const releasingIds = new Set(
      (searchParams.get("releasing") ?? "")
        .split(",")
        .map((id) => id.trim())
        .filter(Boolean)
        .slice(0, 200),
    );
    let quotaSubject: {
      id: string;
      sessionsTotal: number;
      sessionsRefunded: number;
      sessionsPerWeek: number;
      durationInMonths: number;
      schedulingPeriodStartsAt: Date;
      schedulingTimezone: string;
      planEndsAt: Date | null;
      fold: string;
    } | null = null;
    if (requestedMentorshipId) {
      const mentorship = await prisma.mentorship.findFirst({
        where: {
          id: requestedMentorshipId,
          deletedAt: null,
          mentorshipPlan: { expertProfileId: expertId },
        },
        select: {
          id: true,
          updatedAt: true,
          sessionsTotal: true,
          sessionsPerWeek: true,
          sessionsRefunded: true,
          schedulingPeriodStartsAt: true,
          schedulingTimezone: true,
          planEndsAt: true,
          requestedBy: { select: { userId: true } },
          mentorshipPlan: {
            select: {
              sessionsPerWeek: true,
              durationInMonths: true,
              totalSessions: true,
            },
          },
        },
      });
      if (!mentorship || !session?.user?.id) return quotaRefused();
      const callerId = session.user.id;
      const mentorshipLearnerId = mentorship.requestedBy.userId;
      const isMentorshipLearner = callerId === mentorshipLearnerId;
      // Fresh role, as in the learner gate: the cached session can lag a demotion.
      const mayReadQuota =
        isMentorshipLearner ||
        isOwningExpert ||
        isPrivileged((await getSession())?.user?.role) ||
        (await isOrgAdminOfExpert(callerId, expertId, mentorshipLearnerId));
      if (!mayReadQuota) return quotaRefused();

      const occurrenceStats = await prisma.appointmentOccurrence.aggregate({
        where: { appointment: { mentorshipId: mentorship.id } },
        _count: { _all: true },
        _max: { updatedAt: true },
      });
      quotaSubject = {
        id: mentorship.id,
        ...soldTermsOf(mentorship),
        schedulingPeriodStartsAt: mentorship.schedulingPeriodStartsAt,
        schedulingTimezone: mentorship.schedulingTimezone,
        planEndsAt: mentorship.planEndsAt,
        fold: mentorshipQuotaFold({
          mentorshipId: mentorship.id,
          mentorshipUpdatedAt: mentorship.updatedAt,
          occurrenceCount: occurrenceStats._count._all,
          occurrencesUpdatedAt: occurrenceStats._max.updatedAt,
          todayKey: quotaDayKey(now, mentorship.schedulingTimezone),
          releasingIds: [...releasingIds],
        }),
      };
    }

    const customWindowOverlapWhere = {
      OR: [
        {
          startsAt: {
            gte: startDate,
            lt: endDate,
          },
        },
        {
          endsAt: {
            gt: startDate,
            lte: endDate,
          },
        },
        {
          startsAt: { lte: startDate },
          endsAt: { gte: endDate },
        },
      ],
    };

    // The event's ACCEPTED co-hosts and its appointment, read at most once:
    // the move exclusion needs the id before the ETag, the co-host fold after.
    const collabSelect = {
      where: { status: "ACCEPTED" as const },
      select: {
        expertProfileId: true,
        expertProfile: {
          select: {
            id: true,
            userId: true,
            scheduleType: true,
            availabilityWindowsWeekly: true,
            availabilityWindowsCustom: { where: customWindowOverlapWhere },
            user: { select: { id: true, name: true } },
          },
        },
      },
    };
    type EventCollaboratorRow = {
      expertProfileId: string;
      expertProfile?: {
        id?: string;
        userId?: string;
        scheduleType?: string;
        availabilityWindowsWeekly?: StoredWeeklyRow[];
        availabilityWindowsCustom?: {
          id: string;
          startsAt: Date;
          endsAt: Date;
        }[];
        user?: { id?: string; name?: string | null } | null;
      } | null;
    };
    type EventLookup = {
      appointmentId: string | null;
      collaborators: EventCollaboratorRow[] | undefined;
    } | null;
    const readEvent = async (): Promise<EventLookup> => {
      if (webinarId && prisma.webinar?.findFirst) {
        const w = await prisma.webinar.findFirst({
          relationLoadStrategy: "join",
          where: {
            id: webinarId,
            webinarPlan: { expertProfileId: expertId },
          },
          select: {
            appointment: { select: { id: true } },
            webinarPlan: { select: { collaborators: collabSelect } },
          },
        });
        return w
          ? {
              appointmentId: w.appointment?.id ?? null,
              collaborators: w.webinarPlan?.collaborators,
            }
          : null;
      }
      if (classId && prisma.class?.findFirst) {
        const c = await prisma.class.findFirst({
          relationLoadStrategy: "join",
          where: {
            id: classId,
            classPlan: { expertProfileId: expertId },
          },
          select: {
            appointment: { select: { id: true } },
            classPlan: { select: { collaborators: collabSelect } },
          },
        });
        return c
          ? {
              appointmentId: c.appointment?.id ?? null,
              collaborators: c.classPlan?.collaborators,
            }
          : null;
      }
      return null;
    };
    let eventLookup: Promise<EventLookup> | null = null;
    const loadEvent = () => (eventLookup ??= readEvent());
    // Only the owning host's move or new plan frees the event's own sessions;
    // everyone else still sees them busy.
    const excludedAppointmentId =
      freesOwnSessions && isOwningExpert
        ? ((await loadEvent())?.appointmentId ?? null)
        : null;

    // #1319 PR 9 — conditional GET, computed BEFORE the heavy reads.
    //
    // Every open calendar re-asks this endpoint once a minute (ADR 16: polling,
    // not Realtime) and the answer is almost always the one it already has. One
    // indexed marker read decides that in a single statement, against the 8
    // statements the public grid costs and the 18 the detail grid costs (#997,
    // docs/booking/20-availability-grid-cost.md).
    //
    // Placed after the authorization gates on purpose: a caller who has since
    // lost access is refused up there, so a 304 can never serve stale
    // permission. The resolved (not requested) detail flag and the learner id
    // are hashed into the tag, so the two payload shapes cannot collide.
    // Window-scoped (#1697): a booking in another week leaves this tag alone.
    const marker = await readAvailabilityGridMarker(
      prisma,
      expertId,
      learnerUserId,
      { startsAt: startDate, endsAt: endDate },
      { ...plannedEvent, ...(showsProposals ? { proposalsAt: now } : {}) },
    );
    // A soft-deleted expert is refused before the 304, so no poller keeps
    // a stale green grid for them.
    if (marker?.expertDeletedAt) return expertGone();
    // No marker = no such expert; fall through so the 404 below still answers.
    const etag = marker
      ? availabilityGridEtag(marker, {
          expertId,
          startIso: startDate.toISOString(),
          endIso: endDate.toISOString(),
          timezone,
          includeAppointmentDetails,
          learnerUserId,
          overOwnSeats,
          ...plannedEvent,
          leadBucket: leadTimeBucket(now.getTime(), leadMs),
          leadMs,
          // Only a window that reaches past the horizon has cells it can open.
          horizonBucket:
            horizonApplies &&
            endDate.getTime() > now.getTime() + MAX_BOOKING_HORIZON_MS
              ? horizonBucket(now.getTime())
              : null,
          quotaFold: quotaSubject?.fold ?? null,
          excludedAppointmentId,
          coHostClosed: wantsCoHostClosed,
          proposals: showsProposals,
        })
      : null;
    const ifNoneMatchHeader =
      req.headers.get("if-none-match") ??
      req.headers.get("x-availability-if-none-match");
    if (etag && ifNoneMatchSatisfied(ifNoneMatchHeader, etag)) {
      return new NextResponse(null, {
        status: 304,
        headers: { ...GRID_CACHE_HEADERS, ETag: etag },
      });
    }

    // 1. Fetch expert's availability
    // #1691 Item 2 — When the ETag marker probe already returned the primary
    // expert's `scheduleType`, only fetch the active availability window
    // relation (`WEEKLY` or `CUSTOM`) instead of loading both tables.
    const expert = await prisma.expertProfile.findUnique({
      where: { id: expertId },
      include: {
        availabilityWindowsWeekly: marker?.scheduleType
          ? marker.scheduleType === "WEEKLY"
          : true,
        availabilityWindowsCustom:
          !marker?.scheduleType || marker.scheduleType === "CUSTOM"
            ? { where: customWindowOverlapWhere }
            : false,
      },
    });

    if (!expert || expert.deletedAt) return expertGone();

    if (marker?.scheduleType && expert.scheduleType !== marker.scheduleType) {
      const refetched = await prisma.expertProfile.findUnique({
        where: { id: expertId },
        include: {
          availabilityWindowsWeekly: expert.scheduleType === "WEEKLY",
          availabilityWindowsCustom:
            expert.scheduleType === "CUSTOM"
              ? { where: customWindowOverlapWhere }
              : false,
        },
      });
      if (refetched) {
        expert.availabilityWindowsWeekly = refetched.availabilityWindowsWeekly;
        expert.availabilityWindowsCustom = refetched.availabilityWindowsCustom;
      }
    }

    // #1689 — When allocating a webinar or class, load ACCEPTED co-hosts so the
    // grid reflects both their busy commitments and their availability schedules.
    type CoHostScheduleProfile = {
      expertProfileId: string;
      userId: string;
      firstName: string | null;
      scheduleType?: string;
      availabilityWindowsWeekly?: StoredWeeklyRow[];
      availabilityWindowsCustom?: {
        id: string;
        startsAt: Date;
        endsAt: Date;
      }[];
    };
    const coHostProfiles: CoHostScheduleProfile[] = [];
    if (plansEvent) {
      const rawCollabs = (await loadEvent())?.collaborators;
      if (Array.isArray(rawCollabs)) {
        for (const row of rawCollabs) {
          const cp = row.expertProfile;
          const uid = cp?.userId ?? cp?.user?.id;
          if (!row.expertProfileId || !uid) continue;
          coHostProfiles.push({
            expertProfileId: row.expertProfileId,
            userId: uid,
            firstName: cp?.user?.name?.trim().split(/\s+/)[0] || null,
            scheduleType: cp?.scheduleType,
            availabilityWindowsWeekly: cp?.availabilityWindowsWeekly,
            availabilityWindowsCustom: cp?.availabilityWindowsCustom,
          });
        }
      }
    }

    // 2. Fetch all appointments to find allocated slots.
    //
    // The grid must answer occupancy the same way the allocator does, or it
    // paints cells green that every allocation mode then rejects. Both now
    // share buildExpertOccupancyWhere.
    const slotsInWindow = {
      occurrences: {
        some: {
          ...OCCUPYING_OCCURRENCE_WHERE,
          ...holdsTimeDuring({ startsAt: startDate, endsAt: endDate }),
        },
      },
    };

    // #1691 Item 4 — bound child occurrences in `include` to the requested
    // half-open window `[startDate, endDate)`. Any occurrence overlapping the
    // window satisfies `startsAt < endDate AND endsAt > startDate` (including
    // cross-boundary sessions that started before `startDate`), while
    // out-of-window occurrences on multi-month subscriptions/classes are not
    // fetched on every 60s poll.
    const windowOccurrencesWhere = {
      ...OCCUPYING_OCCURRENCE_WHERE,
      ...holdsTimeDuring({ startsAt: startDate, endsAt: endDate }),
    };

    // The moved or re-planned event's own appointment, left out of host and co-host occupancy.
    const notMovingEvent = excludedAppointmentId
      ? [{ id: { not: excludedAppointmentId } }]
      : [];
    const occupiedAppointmentWhere = {
      AND: [
        buildExpertOccupancyWhere(expertId, expert.userId, now),
        slotsInWindow,
        ...notMovingEvent,
      ],
    };

    // The parent's status and payment window decide whether a hold is still
    // live; without them isOccupiedByLiveAppointment cannot drop an expired
    // APPROVED_PENDING_PAYMENT and the grid blanks out genuinely free time.
    const LIVE_OCCUPANCY_SELECT = {
      consultation: { select: { status: true, bookingSource: true } },
      mentorship: { select: { status: true, bookingSource: true } },
      trial: { select: { status: true, paymentDueAt: true } },
      payments: { select: { expiresAt: true, paymentStatus: true } },
    } as const;

    // #997 Phase 2 — two separate queries (rather than one conditionally-built
    // `include`) so the PUBLIC path (majority of traffic — learner/trials
    // browsing) never pays for the extra plan-title/participant-name joins.
    let rawSlotsOfAppointment: (HeldSession & { id: string })[];
    let overlapMetaIndex: Map<number, OverlapAppointmentMeta[]> = new Map();
    let detailAppointments: AppointmentForOverlapMeta[] = [];
    const occupancyNow = now;

    // The learner's own bookings — with ANY expert — folded in below so
    // the grid and the allocator agree on what is free for BOTH parties.
    //
    // Deliberately a SECOND query rather than a third arm of the expert's
    // OR: the detail branch attaches plan titles and participant names, and a
    // learner's booking with a *different* expert must read as busy and
    // nothing more (ADR 20). Merged, those rows would inherit that metadata.
    // A PrismaPromise does not execute until awaited, so it is handed to the
    // Promise.all below to run alongside the expert query rather than
    // after it — separate query, same round-trip.
    //
    // A learner who is an expert is busy on their own calendar too (hosted
    // sessions, accepted co-host seats), as checkout reads them.
    const learnerProfile = learnerUserId
      ? await prisma.expertProfile.findUnique({
          where: { userId: learnerUserId },
          select: { id: true },
        })
      : null;
    const learnerOccupancy = learnerUserId
      ? prisma.appointment.findMany({
          relationLoadStrategy: "join",
          where: {
            AND: [
              buildExpertOccupancyWhere(learnerProfile?.id, learnerUserId, now),
              slotsInWindow,
              ...(overOwnSeats ? [{ NOT: ownSeatWhere(learnerUserId) }] : []),
            ],
          },
          include: {
            occurrences: {
              where: windowOccurrencesWhere,
              include: EXTENSION_READ,
            },
            ...LIVE_OCCUPANCY_SELECT,
          },
        })
      : Promise.resolve([]);

    // #1689 —ACCEPTED co-hosts' occupied appointments in `[startDate, endDate)`.
    const coHostOccupancy =
      coHostProfiles.length > 0
        ? prisma.appointment.findMany({
            relationLoadStrategy: "join",
            where: {
              AND: [
                {
                  OR: coHostProfiles.map((ch) =>
                    buildExpertOccupancyWhere(
                      ch.expertProfileId,
                      ch.userId,
                      now,
                    ),
                  ),
                },
                slotsInWindow,
                ...notMovingEvent,
              ],
            },
            include: {
              occurrences: {
                where: windowOccurrencesWhere,
                include: EXTENSION_READ,
              },
              ...LIVE_OCCUPANCY_SELECT,
            },
          })
        : Promise.resolve([]);

    if (includeAppointmentDetails) {
      const [fetched] = await Promise.all([
        prisma.appointment.findMany({
          relationLoadStrategy: "join",
          where: occupiedAppointmentWhere,
          include: {
            occurrences: {
              where: windowOccurrencesWhere,
              include: EXTENSION_READ,
            },
            consultation: {
              select: {
                status: true,
                bookingSource: true,
                consultationPlan: { select: { title: true } },
                requestedBy: { select: { user: { select: { name: true } } } },
              },
            },
            mentorship: {
              select: {
                status: true,
                bookingSource: true,
                mentorshipPlan: { select: { title: true } },
                requestedBy: { select: { user: { select: { name: true } } } },
              },
            },
            webinar: {
              select: {
                status: true,
                webinarPlan: { select: { title: true, expertProfileId: true } },
              },
            },
            class: {
              select: {
                status: true,
                classPlan: { select: { title: true, expertProfileId: true } },
              },
            },
            trial: {
              select: {
                status: true,
                paymentDueAt: true,
                learnerProfile: {
                  select: { user: { select: { name: true } } },
                },
              },
            },
            payments: { select: { expiresAt: true, paymentStatus: true } },
          },
        }),
        learnerOccupancy,
        coHostOccupancy,
      ]);
      detailAppointments = fetched.filter((appt) =>
        isOccupiedByLiveAppointment(appt, occupancyNow),
      );
      rawSlotsOfAppointment = detailAppointments.flatMap(
        (appt) => appt.occurrences,
      );
      overlapMetaIndex = buildOverlapMetaIndex(detailAppointments, expertId);
    } else {
      const [appointments] = await Promise.all([
        prisma.appointment.findMany({
          relationLoadStrategy: "join",
          where: occupiedAppointmentWhere,
          // Same tombstone + window exclusion as the detail branch above.
          include: {
            occurrences: {
              where: windowOccurrencesWhere,
              include: EXTENSION_READ,
            },
            ...LIVE_OCCUPANCY_SELECT,
          },
        }),
        learnerOccupancy,
        coHostOccupancy,
      ]);
      rawSlotsOfAppointment = appointments
        .filter((appt) => isOccupiedByLiveAppointment(appt, occupancyNow))
        .flatMap((appt) => appt.occurrences);
    }

    // No overlap metadata is attached to these: the expert may see that the
    // time is taken, not what it is taken by (ADR 20). Already resolved by the
    // Promise.all above — this await does not add a round-trip.
    const otherPartySlots: HeldSession[] = [];
    let callerSessions: { startsAt: Date; endsAt: Date }[] = [];
    if (learnerUserId || coHostProfiles.length > 0) {
      const [learnerAppointments, coHostAppointments] = await Promise.all([
        learnerOccupancy,
        coHostOccupancy,
      ]);
      if (learnerIsCaller) {
        callerSessions = learnerAppointments
          .filter((appt) => isOccupiedByLiveAppointment(appt, occupancyNow))
          .flatMap((appt) => appt.occurrences.map(asHeld));
      }

      const seen = new Set(rawSlotsOfAppointment.map((s) => s.id));
      for (const appt of [...learnerAppointments, ...coHostAppointments]) {
        if (!isOccupiedByLiveAppointment(appt, occupancyNow)) continue;
        for (const slot of appt.occurrences) {
          if (!seen.has(slot.id)) {
            seen.add(slot.id);
            rawSlotsOfAppointment.push(slot);
            otherPartySlots.push(slot);
          }
        }
      }
    }
    // Another party's busy time over a host hold leaves the cell booked.
    const heldBuckets = includeAppointmentDetails
      ? buildHeldBuckets(detailAppointments, otherPartySlots.map(asHeld))
      : new Set<number>();

    // Occupied time clipped to the window; an impossible row is dropped and
    // reported once per row per day, never once per poll.
    const occupiedFindings = anomalyCollector();
    // A zone with a :15 or :45 offset ends its day mid half-hour. Cells and
    // the busy time painted on them run to the end of that half-hour, so the
    // atom belongs to the window its start falls in.
    const cellsEnd = new Date(
      Math.ceil(endDate.getTime() / THIRTY_MIN_MS) * THIRTY_MIN_MS,
    );
    const occupiedSlots = occupiedIntervalsIn(
      rawSlotsOfAppointment.map(asHeld),
      { start: startDate, end: cellsEnd },
      occupiedFindings.sink,
    );
    scheduleAnomalyReport(occupiedFindings.anomalies(), "availability-grid");
    const appointmentSlots: AppointmentSlot[] = occupiedSlots.map((slot) => ({
      startsAt: slot.startsAt,
      endsAt: slot.endsAt,
    }));

    // Rows without valid local columns are a data error: refused, reported once.
    const weeklyPartition = partitionWeeklyRows(
      expert.availabilityWindowsWeekly ?? [],
    );
    reportIncompleteWeeklyRows(weeklyPartition.refused, {
      op: "availability-grid",
      expertProfileId: expertId,
    });
    const weeklySlots: WeeklySlot[] = weeklyPartition.usable
      .filter((slot) => {
        const minutes = weeklyRowLocalDurationMinutes(slot);
        return minutes > 0 && minutes <= 1440;
      })
      .map((slot) => ({
        id: slot.id,
        timezone: slot.timezone,
        localStartDay: slot.localStartDay,
        localStartMinutes: slot.localStartMinutes,
        localEndMinutes: slot.localEndMinutes,
        localEndDay: slot.localEndDay,
      }));

    const customSlots: CustomSlot[] = (expert.availabilityWindowsCustom ?? [])
      .filter((slot) => {
        // Defensive: Validate required fields exist
        if (!slot.startsAt || !slot.endsAt) {
          console.warn(
            `⚠️ Filtering out custom slot ${slot.id}: missing required fields`,
          );
          return false;
        }

        // Defensive: Validate dates are valid
        const start = new Date(slot.startsAt);
        const end = new Date(slot.endsAt);
        if (isNaN(start.getTime()) || isNaN(end.getTime())) {
          console.warn(
            `⚠️ Filtering out custom slot ${slot.id}: invalid date format`,
          );
          return false;
        }

        // Filter out invalid slots, but allow legitimate overnight slots
        if (!isValidOvernightSlot(slot.startsAt, slot.endsAt)) {
          console.warn(
            `❌ Filtering out invalid custom slot ${slot.id}: end time ${slot.endsAt.toISOString()} <= start time ${slot.startsAt.toISOString()}`,
          );
          return false;
        }

        // Defensive: Filter out slots that are unreasonably far in the past (>10 years)
        const tenYearsAgo = new Date();
        tenYearsAgo.setFullYear(tenYearsAgo.getFullYear() - 10);
        if (end < tenYearsAgo) {
          console.warn(
            `⚠️ Filtering out custom slot ${slot.id}: end time is more than 10 years in the past (${end.toISOString()})`,
          );
          return false;
        }

        // Defensive: Filter out slots that are unreasonably far in the future (>10 years)
        const tenYearsFromNow = new Date();
        tenYearsFromNow.setFullYear(tenYearsFromNow.getFullYear() + 10);
        if (start > tenYearsFromNow) {
          console.warn(
            `⚠️ Filtering out custom slot ${slot.id}: start time is more than 10 years in the future (${start.toISOString()})`,
          );
          return false;
        }

        // No length cap: rows coalesce on save, so a custom row may span days;
        // processCustomSlots clips it to the requested range.
        return true;
      })
      .map((slot) => ({
        id: slot.id,
        startsAt: slot.startsAt,
        endsAt: slot.endsAt,
      }));

    // Apply schedule type filtering based on expert's preference
    const filteredWeeklySlots =
      expert.scheduleType === "WEEKLY" ? weeklySlots : [];
    const filteredCustomSlots =
      expert.scheduleType === "CUSTOM" ? customSlots : [];

    // Process slots using the unified utility with filtered slots
    const slotsByDate: Record<string, SlotTimingWithOverlap[]> =
      processAvailabilitySlots(
        filteredWeeklySlots,
        filteredCustomSlots,
        appointmentSlots,
        startDate,
        cellsEnd,
        timezone,
      );

    // The allocator refuses a time a co-host has not published, so a free cell
    // outside their hours is flagged and no picker offers it; their
    // commitments block above.
    const coHostsWithSchedule = coHostProfiles.filter(
      (ch) =>
        ch.scheduleType &&
        (Array.isArray(ch.availabilityWindowsWeekly) ||
          Array.isArray(ch.availabilityWindowsCustom)),
    );
    const coHostClosed: CoHostClosedRun[] = [];
    if (coHostsWithSchedule.length > 0) {
      const weeklyCoverageByCoHost = new Map(
        coHostsWithSchedule.map((ch) => {
          const { usable, refused } = partitionWeeklyRows(
            ch.availabilityWindowsWeekly ?? [],
          );
          reportIncompleteWeeklyRows(refused, {
            op: "availability-grid-cohost",
            expertProfileId: ch.expertProfileId,
          });
          return [ch.expertProfileId, createWeeklyCoverage(usable)];
        }),
      );
      const isCoveredByCoHost = (
        slotStart: Date,
        slotEnd: Date,
        ch: (typeof coHostsWithSchedule)[number],
      ): boolean => {
        if (ch.scheduleType === "WEEKLY") {
          return (
            weeklyCoverageByCoHost
              .get(ch.expertProfileId)
              ?.covers(slotStart.getTime(), slotEnd.getTime()) ?? false
          );
        }
        return (ch.availabilityWindowsCustom ?? []).some(
          (c) =>
            new Date(c.startsAt) <= slotStart && new Date(c.endsAt) >= slotEnd,
        );
      };

      if (wantsCoHostClosed) {
        coHostClosed.push(
          ...closedRuns(startDate, cellsEnd, (s, e) =>
            coHostsWithSchedule.every((ch) => isCoveredByCoHost(s, e, ch)),
          ),
        );
      }

      for (const slot of Object.values(slotsByDate).flat()) {
        if (slot.isAllocated) continue;
        const s = new Date(slot.startsAt);
        const e = new Date(slot.endsAt);
        const outside = coHostsWithSchedule.filter(
          (ch) => !isCoveredByCoHost(s, e, ch),
        );
        if (outside.length === 0) continue;
        slot.outsideCoHostHours = true;
        if (includeAppointmentDetails) {
          slot.outsideCoHostHoursOf = outside.flatMap((ch) =>
            ch.firstName ? [ch.firstName] : [],
          );
        }
      }
    }

    // #997 Phase 2 & #1691 Item 3 — synthesize "orphan" booked cells for ALL
    // callers (not only `includeAppointmentDetails=true`): a booked appointment
    // slot whose availability row was edited/removed after booking (or a
    // learner/co-host busy interval outside the host's published hours) must
    // still show as `isAllocated: true, bookingStatus: "fully-booked"`. Per-slot
    // `overlappingAppointments` tooltip metadata stays gated on
    // `includeAppointmentDetails` (ADR 20).
    const orphanCells = synthesizeOrphanCells({
      existing: Object.values(slotsByDate).flat(),
      occupied: occupiedSlots,
      rangeStart: startDate,
      rangeEnd: endDate,
      timezone,
      type: expert.scheduleType === "WEEKLY" ? "WEEKLY" : "CUSTOM",
    });
    const uncoveredStarts = new Set(
      orphanCells.map((cell) => new Date(cell.startsAt).getTime()),
    );
    if (orphanCells.length > 0) {
      const loc = makeLocalizer(timezone);
      for (const cell of orphanCells) {
        const dateKey = loc.dateKey(new Date(cell.startsAt));
        slotsByDate[dateKey] ??= [];
        slotsByDate[dateKey].push(cell);
      }
      for (const dateKey of Object.keys(slotsByDate)) {
        slotsByDate[dateKey].sort(
          (a, b) =>
            new Date(a.startsAt).getTime() - new Date(b.startsAt).getTime(),
        );
      }
    }

    let quotaSource: {
      quota: GridQuota;
      ownSessions: { startsAt: Date; endsAt: Date }[];
    } | null = null;
    if (quotaSubject) {
      const stored = await prisma.appointmentOccurrence.findMany({
        where: { appointment: { mentorshipId: quotaSubject.id } },
        select: {
          id: true,
          startsAt: true,
          endsAt: true,
          completionStatus: true,
          isTentative: true,
          deletedAt: true,
        },
      });
      const occurrences = stored.map((o) =>
        releasingIds.has(o.id) && isOwnLiveSession(o)
          ? { ...o, isTentative: true, completionStatus: "RESCHEDULED" }
          : o,
      );
      const entitlement = mentorshipEntitlement({
        sessionsTotal: quotaSubject.sessionsTotal,
        sessionsRefunded: quotaSubject.sessionsRefunded,
        sessionsPerWeek: quotaSubject.sessionsPerWeek,
        durationInMonths: quotaSubject.durationInMonths,
        occurrences,
        schedulingPeriodStartsAt: quotaSubject.schedulingPeriodStartsAt,
        schedulingTimezone: quotaSubject.schedulingTimezone,
        planEndsAt: quotaSubject.planEndsAt,
        now,
      });
      quotaSource = {
        quota: computeGridQuota({
          entitlement,
          occurrences,
          schedulingTimezone: quotaSubject.schedulingTimezone,
        }),
        ownSessions: stored.filter(isOwnLiveSession),
      };
    }

    // Per-cell flags the client paints as their own non-selectable states.
    const nowMs = now.getTime();
    const leadCutoffMs = nowMs + leadMs;
    const ownSessionRanges = (quotaSource?.ownSessions ?? []).map((o) => [
      o.startsAt.getTime(),
      o.endsAt.getTime(),
    ]);
    for (const dateKey of Object.keys(slotsByDate)) {
      for (const slot of slotsByDate[dateKey]) {
        const startMs = new Date(slot.startsAt).getTime();
        const endMs = new Date(slot.endsAt).getTime();
        if (includeAppointmentDetails) {
          slot.overlappingAppointments = overlapMetaCandidatesFor(
            overlapMetaIndex,
            startMs,
            endMs,
          );
          // The index holds the host's own bookings only, so a learner's or a
          // co-host's busy time outside the hours is never flagged.
          if (
            uncoveredStarts.has(startMs) &&
            slot.overlappingAppointments.length > 0
          ) {
            slot.outsidePublishedHours = true;
          }
          if (
            slot.bookingStatus === BOOKING_STATUS.FULLY_BOOKED &&
            isHeldOnly(heldBuckets, startMs, endMs)
          ) {
            slot.onHold = true;
          }
        }
        if (
          callerSessions.some(
            (own) =>
              own.startsAt.getTime() < endMs && own.endsAt.getTime() > startMs,
          )
        ) {
          slot.viewerBusy = true;
        }
        // The writers refuse a start at or before the cutoff.
        if (endMs > nowMs && startMs <= leadCutoffMs) slot.tooSoon = true;
        if (horizonApplies && isBeyondBookingHorizon(startMs, nowMs)) {
          slot.beyondHorizon = true;
        }
        if (
          quotaSource &&
          cellLimitReached(quotaSource.quota, startMs, endMs) &&
          !ownSessionRanges.some(([s, e]) => s < endMs && e > startMs)
        ) {
          slot.limitReached = true;
        }
      }
    }

    const data: Record<string, (SlotTimingWithOverlap | CoHostClosedRun)[]> =
      slotsByDate;
    if (coHostClosed.length > 0) {
      const loc = makeLocalizer(timezone);
      for (const run of coHostClosed) {
        (data[loc.dateKey(new Date(run.startsAt))] ??= []).push(run);
      }
    }

    return NextResponse.json(
      {
        data,
        ...(quotaSource ? { quota: quotaSource.quota } : {}),
        leadMs,
        ...(showsProposals
          ? {
              proposals: await readProposedTimes(
                prisma,
                expertId,
                { startsAt: startDate, endsAt: endDate },
                now,
              ),
            }
          : {}),
      },
      {
        status: 200,
        headers: {
          ...GRID_CACHE_HEADERS,
          // #1319 PR 9 — what the next poll sends back as If-None-Match.
          ...(etag ? { ETag: etag } : {}),
        },
      },
    );
  } catch (error) {
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "scheduling" } },
    );
    console.error("Error fetching availability slots:", error);
    return NextResponse.json(
      { error: "An error occurred while fetching availability slots" },
      { status: 500 },
    );
  }
}
