import { NextRequest, NextResponse } from "next/server";
import { AppointmentStatus, AppointmentsType } from "@prisma/client";
import { requireApiAuth, isPrivileged } from "@/lib/auth-helpers";
import { resolveCallerScope } from "@/lib/api/scope/caller-scope";
import {
  readExpertAppointmentsPage,
  withPublicRequesterForStaff,
} from "@/lib/data/expert-appointments";
import { z } from "zod";
import {
  EXPERT_APPOINTMENTS_WINDOWS,
  decodeAppointmentsCursor,
} from "@/lib/appointments/window";
import { canReadEventSlots } from "@/lib/booking/event-slots-access";
import { reportSentryError } from "@/lib/observability/report";
import { withAmountCurrency } from "@/lib/payments/settlement-currency";

export async function GET(request: NextRequest) {
  const authResult = await requireApiAuth();
  if (authResult.error) return authResult.error;
  const { session } = authResult;

  const { searchParams } = new URL(request.url);

  const type = searchParams.get("type")?.toUpperCase();
  const expertProfileId = searchParams.get("expertProfileId");
  const learnerProfileId = searchParams.get("learnerProfileId");
  const userId = searchParams.get("userId");

  // Get specific event IDs for filtering
  const webinarId = searchParams.get("webinarId");
  const classId = searchParams.get("classId");
  const consultationId = searchParams.get("consultationId");
  const mentorshipId = searchParams.get("mentorshipId");

  // Get status for each appointment type
  const consultationStatus = searchParams
    .get("consultationStatus")
    ?.toUpperCase();
  const mentorshipStatus = searchParams.get("mentorshipStatus")?.toUpperCase();
  const webinarStatus = searchParams.get("webinarStatus")?.toUpperCase();
  const classStatus = searchParams.get("classStatus")?.toUpperCase();

  // Non-privileged users must scope to their own data. The session's profile
  // ids are the cheap first answer; canReadEventSlots re-reads them fresh and
  // admits an event's own two parties (FAMILIARISE_WEB-2V, #1703 B10).
  if (!isPrivileged(session.user.role)) {
    const hasOwnFilter =
      (expertProfileId && expertProfileId === session.user.expertProfileId) ||
      (learnerProfileId &&
        learnerProfileId === session.user.learnerProfileId) ||
      (userId && userId === session.user.id);
    const allowed =
      hasOwnFilter ||
      (await canReadEventSlots({
        userId: session.user.id,
        filter: { expertProfileId, learnerProfileId },
        eventIds: {
          webinarId,
          classId,
          consultationId,
          mentorshipId,
        },
      }));
    if (!allowed) {
      return NextResponse.json(
        { error: "Forbidden: must filter by your own profile" },
        { status: 403 },
      );
    }
  }

  // Validate appointment type
  if (
    type &&
    !Object.values(AppointmentsType).includes(type as AppointmentsType)
  ) {
    return NextResponse.json(
      { error: "Invalid appointment type" },
      { status: 400 },
    );
  }

  // Validate statuses — consultation/subscription use AppointmentStatus enum,
  // webinar/class use their own event lifecycle statuses
  const validRequestStatuses: string[] = Object.values(AppointmentStatus);
  const validEventStatuses = ["SCHEDULED", "COMPLETED", "CANCELLED"];
  if (
    consultationStatus &&
    !validRequestStatuses.includes(consultationStatus)
  ) {
    return NextResponse.json(
      { error: "Invalid consultation status" },
      { status: 400 },
    );
  }
  if (mentorshipStatus && !validRequestStatuses.includes(mentorshipStatus)) {
    return NextResponse.json(
      { error: "Invalid mentorship status" },
      { status: 400 },
    );
  }
  if (webinarStatus && !validEventStatuses.includes(webinarStatus)) {
    return NextResponse.json(
      { error: "Invalid webinar status" },
      { status: 400 },
    );
  }
  if (classStatus && !validEventStatuses.includes(classStatus)) {
    return NextResponse.json(
      { error: "Invalid class status" },
      { status: 400 },
    );
  }

  // #674 personal-vs-org scope filter. The leak this closes: an expert
  // who hosts under Acme + Zeta would see appointments from both orgs in
  // a single "Appointments" tab regardless of which org context the
  // dashboard had selected. Filter via the denormalized
  // Appointment.organizationId column populated by the #674 backfill.
  const scopeResolution = await resolveCallerScope({
    rawOrgScope: searchParams.get("orgScope"),
    user: session.user,
  });
  if (!scopeResolution.ok) return scopeResolution.response;
  try {
    const startDate = searchParams.get("startDate");
    const endDate = searchParams.get("endDate");
    // ?window=older&before=<cursor> is one "Load older" page; absent means recent.
    const windowParse = z
      .enum(EXPERT_APPOINTMENTS_WINDOWS)
      .default("recent")
      .safeParse(searchParams.get("window") ?? undefined);
    const rawBefore = searchParams.get("before");
    const before = decodeAppointmentsCursor(rawBefore);
    if (!windowParse.success || (rawBefore !== null && before === null)) {
      return NextResponse.json(
        {
          error: "window must be 'recent' or 'older', with a valid cursor",
          code: "INVALID_WINDOW",
        },
        { status: 400 },
      );
    }
    const window = windowParse.data;

    const { rows, nextCursor } = await readExpertAppointmentsPage({
      type: type as AppointmentsType | undefined,
      expertProfileId,
      learnerProfileId,
      userId,
      statuses: {
        consultation: consultationStatus || undefined,
        mentorship: mentorshipStatus || undefined,
        webinar: webinarStatus || undefined,
        class: classStatus || undefined,
      },
      startDate,
      endDate,
      eventIds: {
        webinarId,
        classId,
        consultationId,
        mentorshipId,
      },
      // #674 defect 13 / B2B gap 9 — the Scope goes down whole. The
      // hand-rolled projection this replaces tested only `kind === "org"`, so
      // an org member below `operations.read` (resolved to `orgMember`) fell
      // through to the empty filter and got every org's appointments plus
      // their personal ones — the opposite of picking one org.
      scope: scopeResolution.scope,
      window,
      before,
    });

    // `meta.nextCursor` is where the next "Load older" page starts.
    return NextResponse.json(
      withAmountCurrency({
        data: rows.map((row) => withPublicRequesterForStaff(row, session.user)),
        meta: { nextCursor },
      }),
    );
  } catch (error) {
    reportSentryError(error, {
      subsystem: "bookings",
      op: "scheduling.appointments.list",
      expected: false,
    });
    return NextResponse.json(
      { error: "An error occurred while fetching appointments" },
      { status: 500 },
    );
  }
}
