import { NextResponse } from "next/server";
import { reportSentryError } from "@/lib/observability/report";
import { z } from "zod";
import type { Session } from "@/lib/auth";
import prisma, { type PrismaLike } from "@/lib/prisma";
import {
  liveParticipant,
  RELEASED_PARTICIPANT_STATUSES,
} from "@/lib/booking/participants";
import { readSeatTrails, type SeatTrailStep } from "@/lib/booking/seat-history";
import { lastRemovalKind } from "@/lib/booking/seat-trail-copy";
import type { PlanRef } from "@/lib/collaborators/team";
import {
  activeOrgRole,
  resolveCollaborationViewer,
  seesAttendeePayments,
} from "@/lib/collaborators/viewer";
import { readSeatPayments } from "@/lib/data/seat-payments";
import {
  requireApiAuth,
  isPrivileged,
  forbiddenResponse,
} from "@/lib/auth-helpers";
import { leaveEventSeat } from "@/lib/booking/seat-leave";
import { SeatRefundQuoteError } from "@/lib/booking/seat-leave-quote";
import { startCutoffRefusal } from "@/lib/booking/seat-leave-cutoff";
import { SeatLeaveBodySchema, type SeatLeaveClick } from "@/schemas/seat-leave";
import { removeAttendeeForConduct } from "@/lib/booking/conduct-removal";
import { liftSeatRemovalAsOrganiser } from "@/lib/booking/seat-removal-lift";
import {
  SeatLiftBodySchema,
  SeatLiftResponseSchema,
} from "@/schemas/seat-removal-lift";
import { ConductRemovalBodySchema } from "@/schemas/conduct-removal";
import { BookingRuleError } from "@/lib/booking/booking-rule-error";
import { bookingRuleResponse } from "@/lib/booking/booking-rule-response";
import { opsActorOf } from "@/lib/backoffice/ops-action-log";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import { removeWithinStaffLimit } from "@/lib/backoffice/seat-removal-limit";
import { isRefusal } from "@/lib/errors/refusal";
import { recordRefundNeedsSupport } from "@/lib/payments/operations/refund-owed";
import {
  applyRateLimit,
  eventMutationLimiter,
  participantReadLimiter,
} from "@/lib/rate-limit";
import {
  hasOrgPermission,
  rolesWithOrgPermission,
} from "@/lib/auth/org-permissions";
import {
  managedAsNamedExpertWhere,
  notSuspendedByPlanOrgWhere,
  orgPlanEditRefusal,
} from "@/lib/enterprise/membership-guards";
import { NO_ROW_ID } from "@/schemas/common/id";
import { withAmountCurrency } from "@/lib/payments/settlement-currency";

export type GroupEventKind = "webinar" | "class";

const EVENT_ID = z.string().trim().min(1).max(64);

const PARTICIPANT_USER_SELECT = {
  id: true,
  name: true,
  email: true,
  image: true,
} as const;

const COLLABORATORS_INCLUDE = {
  where: {
    status: "ACCEPTED" as const,
    expertProfile: { deletedAt: null },
  },
  select: {
    id: true,
    role: true,
    tier: true,
    expertProfile: {
      select: {
        id: true,
        user: { select: PARTICIPANT_USER_SELECT },
      },
    },
  },
  orderBy: { createdAt: "asc" as const },
} as const;

const APPOINTMENT_PARTICIPANTS_SELECT = {
  select: {
    id: true,
    participants: {
      where: { ...liveParticipant(), role: "LEARNER" as const },
      select: {
        id: true,
        status: true,
        role: true,
        user: { select: PARTICIPANT_USER_SELECT },
      },
    },
  },
} as const;

function buildPlanAccessClauses(
  session: Session,
  orgPermissions: (
    "catalog.manage" | "operations.read" | "appointments.actForOrg.cancel"
  )[],
  includePresenterCollaborator: boolean,
) {
  const allowedOrgRoles = orgPermissions.flatMap((perm) =>
    rolesWithOrgPermission(perm),
  );
  return {
    OR: [
      // The plan's own expert, on an organisation's plan only while its active expert.
      ...(session.user.expertProfileId
        ? [managedAsNamedExpertWhere(session.user.expertProfileId)]
        : []),
      {
        organization: {
          status: { not: "DEACTIVATED" as const },
          orgMemberships: {
            some: {
              userId: session.user.id,
              status: "ACTIVE" as const,
              role: { in: allowedOrgRoles },
            },
          },
        },
      },
      ...(includePresenterCollaborator
        ? [
            {
              ...notSuspendedByPlanOrgWhere(session.user.id),
              collaborators: {
                some: {
                  expertProfileId: session.user.expertProfileId ?? NO_ROW_ID,
                  status: "ACCEPTED" as const,
                  tier: "PRESENTER" as const,
                  expertProfile: { deletedAt: null },
                },
              },
            },
          ]
        : []),
    ],
  };
}

function deduplicateParticipants(
  appointment:
    | {
        id: string;
        participants: {
          id: string;
          status: string;
          role: string;
          user: {
            id: string;
            name: string | null;
            email: string;
            image: string | null;
          };
        }[];
      }
    | null
    | undefined,
) {
  return Array.from(
    new Map(
      appointment?.participants.map((participant) => [
        participant.user.id,
        {
          ...participant.user,
          participantId: participant.id,
          participantStatus: participant.status,
          participantRole: participant.role,
        },
      ]) ?? [],
    ).values(),
  );
}

async function queryGroupEventForRead(
  kind: GroupEventKind,
  eventId: string,
  session: Session,
) {
  const planAccess = isPrivileged(session.user.role)
    ? undefined
    : buildPlanAccessClauses(
        session,
        ["catalog.manage", "operations.read"],
        true,
      );

  if (kind === "webinar") {
    const webinarEvent = await prisma.webinar.findFirst({
      relationLoadStrategy: "join",
      where: {
        id: eventId,
        ...(planAccess ? { webinarPlan: planAccess } : {}),
      },
      include: {
        webinarPlan: { include: { collaborators: COLLABORATORS_INCLUDE } },
        appointment: APPOINTMENT_PARTICIPANTS_SELECT,
      },
    });
    if (!webinarEvent) return null;
    return {
      key: "webinarEvent" as const,
      event: webinarEvent,
      appointment: webinarEvent.appointment,
      collaborators: webinarEvent.webinarPlan.collaborators,
      planRef: {
        planType: "webinar",
        planId: webinarEvent.webinarPlanId,
      } satisfies PlanRef,
    };
  }

  const classEvent = await prisma.class.findFirst({
    relationLoadStrategy: "join",
    where: {
      id: eventId,
      ...(planAccess ? { classPlan: planAccess } : {}),
    },
    include: {
      classPlan: { include: { collaborators: COLLABORATORS_INCLUDE } },
      appointment: APPOINTMENT_PARTICIPANTS_SELECT,
    },
  });
  if (!classEvent) return null;
  return {
    key: "classEvent" as const,
    event: classEvent,
    appointment: classEvent.appointment,
    collaborators: classEvent.classPlan.collaborators,
    planRef: {
      planType: "class",
      planId: classEvent.classPlanId,
    } satisfies PlanRef,
  };
}

/** Seats an organiser or a conduct removal ended that still block a rejoin. */
function readRemovedSeats(appointmentId: string) {
  return prisma.appointmentParticipant.findMany({
    where: {
      appointmentId,
      role: "LEARNER",
      removedByUserId: { not: null },
      status: { in: RELEASED_PARTICIPANT_STATUSES },
    },
    select: { id: true, user: { select: PARTICIPANT_USER_SELECT } },
    orderBy: { updatedAt: "desc" },
  });
}

/** A removed attendee row: who, how they were last removed, and their trail. */
function removedAttendee(
  seat: Awaited<ReturnType<typeof readRemovedSeats>>[number],
  seatTrail: SeatTrailStep[],
) {
  return { ...seat.user, removal: lastRemovalKind(seatTrail), seatTrail };
}

type RosterCollaborator = NonNullable<
  Awaited<ReturnType<typeof queryGroupEventForRead>>
>["collaborators"][number];

/** A collaborator as anyone but the plan's manager reads them: no email address. */
function withoutContact(row: RosterCollaborator) {
  const { user, ...profile } = row.expertProfile;
  return {
    ...row,
    expertProfile: {
      ...profile,
      user: { id: user.id, name: user.name, image: user.image },
    },
  };
}

/** The roster's event and team; the plan inside the event carries the same team, so both are cut together. */
function teamForReader(
  loaded: NonNullable<Awaited<ReturnType<typeof queryGroupEventForRead>>>,
  managesPlan: boolean,
) {
  const { event, collaborators } = loaded;
  if (managesPlan) return { event, collaborators };
  const team = collaborators.map(withoutContact);
  return {
    event:
      "webinarPlan" in event
        ? {
            ...event,
            webinarPlan: { ...event.webinarPlan, collaborators: team },
          }
        : { ...event, classPlan: { ...event.classPlan, collaborators: team } },
    collaborators: team,
  };
}

/** What the roster sends this reader beyond the attendees: their payments, and the team's email addresses. */
async function rosterReach(
  planRef: PlanRef,
  userId: string,
): Promise<{ payments: boolean; managesPlan: boolean }> {
  const { viewer, plan } = await resolveCollaborationViewer(
    prisma,
    planRef,
    userId,
  );
  if (viewer.kind === "manager") return { payments: true, managesPlan: true };
  const orgRole = await activeOrgRole(
    prisma,
    plan?.organizationId ?? null,
    userId,
  );
  return {
    payments: seesAttendeePayments(viewer, orgRole),
    managesPlan: false,
  };
}

export async function handleGroupParticipantsGet(
  _request: Request,
  kind: GroupEventKind,
  eventId: string,
): Promise<NextResponse> {
  const authResult = await requireApiAuth();
  if (authResult.error) return authResult.error;
  const { session } = authResult;

  const rl = await applyRateLimit(participantReadLimiter, session.user.id);
  if (rl) return rl;

  try {
    const loaded = await queryGroupEventForRead(kind, eventId, session);
    if (!loaded) {
      const notFoundMsg =
        kind === "webinar" ? "Webinar not found" : "Class not found";
      return new NextResponse(notFoundMsg, { status: 404 });
    }

    const participants = deduplicateParticipants(loaded.appointment);
    const appointmentId = loaded.appointment?.id;
    // Everyone the gate above admitted reads the roster; what an attendee
    // paid goes to platform staff and to whoever `seesAttendeePayments` names,
    // and the team's email addresses to the plan's manager alone.
    const reach = isPrivileged(session.user.role)
      ? { payments: true, managesPlan: false }
      : await rosterReach(loaded.planRef, session.user.id);
    const { event, collaborators } = teamForReader(loaded, reach.managesPlan);
    const [seatPayments, waitingCount, removedSeats] = await Promise.all([
      reach.payments
        ? readSeatPayments(
            appointmentId ? [appointmentId] : [],
            participants.map((u) => u.id),
          )
        : null,
      // A count only: the host never sees who is waiting.
      appointmentId
        ? prisma.appointmentWaitlist.count({
            where: { appointmentId, status: { in: ["WAITING", "NOTIFIED"] } },
          })
        : Promise.resolve(0),
      appointmentId ? readRemovedSeats(appointmentId) : Promise.resolve([]),
    ]);
    const trails = await readSeatTrails(prisma, [
      ...participants.map((p) => p.participantId),
      ...removedSeats.map((seat) => seat.id),
    ]);

    return NextResponse.json({
      [loaded.key]: event,
      participants: participants.map(({ participantId, ...p }) => ({
        ...p,
        seatTrail: trails.get(participantId) ?? [],
      })),
      removedAttendees: removedSeats.map((seat) =>
        removedAttendee(seat, trails.get(seat.id) ?? []),
      ),
      collaborators,
      ...(seatPayments && { seatPayments }),
      waitingCount,
    });
  } catch (error) {
    reportSentryError(error, {
      subsystem: "bookings",
      op: `${kind}-participants.read`,
    });
    return new NextResponse("Internal error", { status: 500 });
  }
}

/** Platform staff act through the organiser's doors unless `staffBypass` is off; the allow-back door turns it off. */
async function canOrganiserRemoveParticipant(
  session: Session,
  { staffBypass = true }: { staffBypass?: boolean } = {},
): Promise<boolean> {
  if (
    (staffBypass && isPrivileged(session.user.role)) ||
    Boolean(session.user.expertProfileId)
  ) {
    return true;
  }
  const memberships = await prisma.orgMembership.findMany({
    where: {
      userId: session.user.id,
      status: "ACTIVE",
      organization: { status: { not: "DEACTIVATED" } },
    },
    select: { role: true },
  });
  return memberships.some(
    (m) =>
      hasOrgPermission(m, "catalog.manage") ||
      hasOrgPermission(m, "appointments.actForOrg.cancel"),
  );
}

async function verifyGroupEventExistsForDelete(
  kind: GroupEventKind,
  eventId: string,
  session: Session,
  isSelfLeave: boolean,
  { staffBypass = true }: { staffBypass?: boolean } = {},
): Promise<boolean> {
  const planAccess =
    isSelfLeave || (staffBypass && isPrivileged(session.user.role))
      ? undefined
      : buildPlanAccessClauses(
          session,
          ["catalog.manage", "appointments.actForOrg.cancel"],
          false,
        );

  if (kind === "webinar") {
    const found = await prisma.webinar.findFirst({
      where: {
        id: eventId,
        ...(planAccess ? { webinarPlan: planAccess } : {}),
      },
      select: { id: true },
    });
    return Boolean(found);
  }

  const found = await prisma.class.findFirst({
    where: {
      id: eventId,
      ...(planAccess ? { classPlan: planAccess } : {}),
    },
    select: { id: true },
  });
  return Boolean(found);
}

/** A fast refusal before the lock; the leave's commit decides again at its own instant. */
async function checkSelfLeaveWindow(
  kind: GroupEventKind,
  eventId: string,
): Promise<NextResponse | null> {
  const started = await startCutoffRefusal(kind, eventId, new Date());
  return started ? bookingRuleResponse(started) : null;
}

async function executeGroupSeatLeave(opts: {
  kind: GroupEventKind;
  eventId: string;
  userId: string;
  actorUserId: string;
  isSelfLeave: boolean;
  exitMode: boolean;
  expected?: SeatLeaveClick;
  authorizeRefund?: Parameters<typeof leaveEventSeat>[0]["authorizeRefund"];
}) {
  if (opts.kind === "webinar") {
    return leaveEventSeat({
      kind: "webinar",
      eventId: opts.eventId,
      userId: opts.userId,
      actorUserId: opts.actorUserId,
      isSelfLeave: opts.isSelfLeave,
      expected: opts.expected,
      authorizeRefund: opts.authorizeRefund,
    });
  }
  return leaveEventSeat({
    kind: "class",
    eventId: opts.eventId,
    userId: opts.userId,
    actorUserId: opts.actorUserId,
    isSelfLeave: opts.isSelfLeave,
    exit: opts.isSelfLeave && opts.exitMode,
    expected: opts.expected,
    authorizeRefund: opts.authorizeRefund,
  });
}

/** The terms a learner's own leave confirmed: an empty body confirms nothing, a malformed one answers 400. */
async function readSeatLeaveClick(
  request: Request,
): Promise<
  { ok: true; click: SeatLeaveClick } | { ok: false; response: NextResponse }
> {
  const text = await request.text().catch(() => "");
  if (text.trim() === "") return { ok: true, click: {} };
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  const parsed = SeatLeaveBodySchema.safeParse(body);
  if (parsed.success) return { ok: true, click: parsed.data };
  return {
    ok: false,
    response: NextResponse.json(
      {
        error: "Validation failed",
        code: "VALIDATION_FAILED",
        details: parsed.error.issues,
      },
      { status: 400 },
    ),
  };
}

/** Staff, the plan owner, an org operator who may remove attendees, or an accepted presenter co-host. */
async function canRemoveForConduct(
  session: Session,
  appointmentId: string,
  db: PrismaLike = prisma,
): Promise<boolean> {
  const profileId = session.user.expertProfileId ?? null;
  const planSelect = {
    expertProfileId: true,
    organizationId: true,
    collaborators: {
      where: {
        expertProfileId: profileId ?? NO_ROW_ID,
        status: "ACCEPTED" as const,
        tier: "PRESENTER" as const,
        expertProfile: { deletedAt: null },
      },
      select: { id: true },
    },
  };
  // join-loading: allow shared helper whose client can be a transaction
  const appointment = await db.appointment.findFirst({
    where: { id: appointmentId, deletedAt: null },
    select: {
      webinar: { select: { webinarPlan: { select: planSelect } } },
      class: { select: { classPlan: { select: planSelect } } },
    },
  });
  const plan =
    appointment?.webinar?.webinarPlan ?? appointment?.class?.classPlan;
  if (!plan) return false;
  if (isPrivileged(session.user.role)) return true;
  if (
    profileId &&
    plan.expertProfileId === profileId &&
    !(await orgPlanEditRefusal(db, plan, profileId))
  ) {
    return true;
  }
  if (plan.collaborators.length > 0) return true;
  if (!plan.organizationId) return false;
  const membership = await db.orgMembership.findFirst({
    where: {
      userId: session.user.id,
      organizationId: plan.organizationId,
      status: "ACTIVE",
      organization: { status: { not: "DEACTIVATED" } },
    },
    select: { role: true },
  });
  return (
    !!membership &&
    (hasOrgPermission(membership, "catalog.manage") ||
      hasOrgPermission(membership, "appointments.actForOrg.cancel"))
  );
}

/**
 * Removes an attendee from the appointment's webinar or class for conduct
 * (`lib/booking/conduct-removal.ts`): the seat ends now and support reviews it.
 */
export async function handleConductRemoval(
  request: Request,
  session: Session,
  appointmentId: string,
): Promise<NextResponse> {
  try {
    const parsed = ConductRemovalBodySchema.safeParse(
      await request.json().catch(() => null),
    );
    if (!parsed.success) {
      return NextResponse.json(
        { error: "Choose a reason, and say why when the reason is Other." },
        { status: 400 },
      );
    }
    const { targetUserId, reason, note } = parsed.data;
    if (targetUserId === session.user.id) {
      return NextResponse.json(
        { error: "You cannot remove yourself. Leave the session instead." },
        { status: 400 },
      );
    }
    if (!(await canRemoveForConduct(session, appointmentId))) {
      return forbiddenResponse(
        "Only the host or a co-host can remove attendees",
      );
    }
    const removed = await removeAttendeeForConduct({
      appointmentId,
      targetUserId,
      actorUserId: session.user.id,
      reason,
      note,
      authorizeTx: (tx) => canRemoveForConduct(session, appointmentId, tx),
    }).catch((error: unknown) => {
      if (error instanceof BookingRuleError) return error;
      throw error;
    });
    if (removed instanceof BookingRuleError)
      return bookingRuleResponse(removed);
    if (!removed) return NextResponse.json({ removed: false });
    return NextResponse.json({
      removed: true,
      caseReference: removed.caseReference,
      earningsHeld: removed.earningsHeld,
    });
  } catch (error) {
    // The reporter logs the fault line and flushes before the function freezes.
    reportSentryError(error, { subsystem: "bookings", op: "conduct-removal" });
    return new NextResponse("Internal error", { status: 500 });
  }
}

/** POST /api/participants/{webinar|class}/[eventId]/remove — the roster's and the event chat's door. */
export async function handleGroupConductRemoval(
  request: Request,
  kind: GroupEventKind,
  eventId: string,
): Promise<NextResponse> {
  const authResult = await requireApiAuth();
  if (authResult.error) return authResult.error;
  const { session } = authResult;
  const rl = await applyRateLimit(eventMutationLimiter, session.user.id);
  if (rl) return rl;
  const parsedEventId = EVENT_ID.safeParse(eventId);
  if (!parsedEventId.success) {
    return NextResponse.json(
      { error: "Event ID is required" },
      { status: 400 },
    );
  }
  const appointment = await prisma.appointment.findFirst({
    where:
      kind === "webinar"
        ? { webinarId: parsedEventId.data }
        : { classId: parsedEventId.data },
    select: { id: true },
  });
  if (!appointment) {
    return new NextResponse(
      kind === "webinar" ? "Webinar not found" : "Class not found",
      { status: 404 },
    );
  }
  return handleConductRemoval(request, session, appointment.id);
}

/** The leave's own durable revoker ends the seat's chat and call access after its commit. */
export async function handleGroupParticipantDelete(
  request: Request,
  kind: GroupEventKind,
  eventId: string,
): Promise<NextResponse> {
  const authResult = await requireApiAuth();
  if (authResult.error) return authResult.error;
  const { session } = authResult;

  const rl = await applyRateLimit(eventMutationLimiter, session.user.id);
  if (rl) return rl;

  try {
    const { searchParams } = new URL(request.url);
    const parsedUserId = z
      .string()
      .trim()
      .min(1)
      .max(64)
      .safeParse(searchParams.get("userId"));
    if (!parsedUserId.success) {
      return new NextResponse("User ID is required", { status: 400 });
    }
    const userId = parsedUserId.data;

    const isSelfLeave = userId === session.user.id;
    if (!isSelfLeave && !(await canOrganiserRemoveParticipant(session))) {
      return forbiddenResponse("Only experts can remove other participants");
    }

    const exists = await verifyGroupEventExistsForDelete(
      kind,
      eventId,
      session,
      isSelfLeave,
    );
    if (!exists) {
      const notFoundMsg =
        kind === "webinar" ? "Webinar not found" : "Class not found";
      return new NextResponse(notFoundMsg, { status: 404 });
    }

    let expected: SeatLeaveClick | undefined;
    if (isSelfLeave) {
      const windowRefusal = await checkSelfLeaveWindow(kind, eventId);
      if (windowRefusal) return windowRefusal;
      const read = await readSeatLeaveClick(request);
      if (!read.ok) return read.response;
      expected = read.click;
    }

    const leave = (
      authorizeRefund?: Parameters<typeof leaveEventSeat>[0]["authorizeRefund"],
    ) =>
      executeGroupSeatLeave({
        kind,
        eventId,
        userId,
        actorUserId: session.user.id,
        isSelfLeave,
        exitMode: searchParams.get("mode") === "exit",
        expected,
        authorizeRefund,
      });
    const left = await (
      isSelfLeave
        ? leave()
        : removeWithinStaffLimit(
            opsActorOf(session),
            kind === "webinar" ? { webinarId: eventId } : { classId: eventId },
            leave,
          )
    ).catch((error: unknown) => {
      if (
        error instanceof BookingRuleError ||
        error instanceof SeatRefundQuoteError ||
        error instanceof OpsRefusal ||
        isRefusal(error)
      )
        return error;
      throw error;
    });
    if (left instanceof BookingRuleError) return bookingRuleResponse(left);
    // Above a staff member's refund limit: nothing was released.
    if (left instanceof OpsRefusal) {
      return NextResponse.json(
        { error: left.message, code: left.code },
        { status: left.httpStatus },
      );
    }
    // The terms changed, or none were confirmed: nothing was released.
    if (left instanceof SeatRefundQuoteError) {
      return NextResponse.json(withAmountCurrency(left.toBody()), {
        status: left.httpStatus,
      });
    }
    // Another door's refund still owed on the seat: nothing was released.
    if (isRefusal(left)) {
      await recordRefundNeedsSupport(left);
      return NextResponse.json(
        { error: left.userMessage, code: left.code },
        { status: left.httpStatus },
      );
    }

    if (!left) {
      return NextResponse.json({ removed: false, refund: null });
    }

    return NextResponse.json(
      withAmountCurrency({
        removed: true,
        refund: left.refund,
        // A person sizes this seat's refund: nothing was sent automatically.
        ...(left.supportReason ? { supportReason: left.supportReason } : {}),
      }),
    );
  } catch (error) {
    reportSentryError(error, {
      subsystem: "bookings",
      op: `${kind}-participants.remove`,
    });
    return new NextResponse("Internal error", { status: 500 });
  }
}

/**
 * POST /api/participants/{webinar|class}/[eventId]/allow-back — the roster's
 * "Allow back" for an attendee the organiser removed. A conduct removal that
 * stands is refused here; support lifts it.
 */
export async function handleGroupSeatLift(
  request: Request,
  kind: GroupEventKind,
  eventId: string,
): Promise<NextResponse> {
  const authResult = await requireApiAuth();
  if (authResult.error) return authResult.error;
  const { session } = authResult;
  const rl = await applyRateLimit(eventMutationLimiter, session.user.id);
  if (rl) return rl;
  try {
    const parsedEventId = EVENT_ID.safeParse(eventId);
    const body = SeatLiftBodySchema.safeParse(
      await request.json().catch(() => null),
    );
    if (!parsedEventId.success || !body.success) {
      return NextResponse.json(
        { error: "Choose the attendee to allow back.", code: "INVALID_BODY" },
        { status: 400 },
      );
    }
    // Staff lift through the step-up staff door, which keeps the audit row.
    const organiserOnly = { staffBypass: false };
    if (!(await canOrganiserRemoveParticipant(session, organiserOnly))) {
      return forbiddenResponse("Only the organiser can allow attendees back");
    }
    const exists = await verifyGroupEventExistsForDelete(
      kind,
      parsedEventId.data,
      session,
      false,
      organiserOnly,
    );
    const appointment = exists
      ? await prisma.appointment.findFirst({
          where:
            kind === "webinar"
              ? { webinarId: parsedEventId.data }
              : { classId: parsedEventId.data },
          select: { id: true },
        })
      : null;
    if (!appointment) {
      return new NextResponse(
        kind === "webinar" ? "Webinar not found" : "Class not found",
        { status: 404 },
      );
    }
    const lifted = await liftSeatRemovalAsOrganiser({
      appointmentId: appointment.id,
      userId: body.data.userId,
      actorUserId: session.user.id,
    }).catch((error: unknown) => {
      if (error instanceof BookingRuleError) return error;
      throw error;
    });
    if (lifted instanceof BookingRuleError) return bookingRuleResponse(lifted);
    return NextResponse.json(
      SeatLiftResponseSchema.parse({
        lifted: true,
        rejoinPath: lifted.rejoinPath,
        conduct: lifted.conduct,
      }),
    );
  } catch (error) {
    reportSentryError(error, { subsystem: "bookings", op: "seat-lift" });
    return new NextResponse("Internal error", { status: 500 });
  }
}
