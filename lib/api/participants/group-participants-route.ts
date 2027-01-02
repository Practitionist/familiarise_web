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
import { readSeatMoney } from "@/lib/data/seat-payments";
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
import {
  hostOrgMembership,
  hostOrgRemover,
  removalLogEntry,
} from "@/lib/booking/org-seat-removal";
import { liftSeatRemovalAsOrganiser } from "@/lib/booking/seat-removal-lift";
import {
  SeatLiftBodySchema,
  SeatLiftResponseSchema,
} from "@/schemas/seat-removal-lift";
import {
  CONDUCT_REMOVAL_REASON_LABELS,
  ConductRemovalBodySchema,
  ManagerRemovalReasonSchema,
} from "@/schemas/conduct-removal";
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
  hasAnyOrgPermission,
  hasOrgPermission,
  rolesWithOrgPermission,
  type OrgSurface,
} from "@/lib/auth/org-permissions";
import {
  ROSTER_EMAIL_GRANT,
  ROSTER_READ_GRANTS,
  ROSTER_REMOVE_GRANTS,
} from "@/lib/enterprise/host-roster";
import { maskAddress } from "@/lib/enterprise/mask-address";
import type { GroupEventKind } from "@/lib/events/roster-kind";
import { removalsUnderReview } from "@/lib/support/conduct-removal-state";
import {
  managedAsNamedExpertWhere,
  notSuspendedByPlanOrgWhere,
  orgPlanEditRefusal,
} from "@/lib/enterprise/membership-guards";
import { NO_ROW_ID } from "@/schemas/common/id";
import { withAmountCurrency } from "@/lib/payments/settlement-currency";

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
  orgPermissions: readonly OrgSurface[],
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
    : buildPlanAccessClauses(session, ROSTER_READ_GRANTS, true);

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
      organizationId: webinarEvent.webinarPlan.organizationId,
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
    organizationId: classEvent.classPlan.organizationId,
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

/** A removed attendee row: who, how they were last removed, whether support has decided, and their trail. */
function removedAttendee(
  user: Awaited<ReturnType<typeof readRemovedSeats>>[number]["user"],
  seatTrail: SeatTrailStep[],
  underReview: boolean,
) {
  const removal = lastRemovalKind(seatTrail);
  return {
    ...user,
    removal,
    underReview: removal === "CONDUCT" && underReview,
    seatTrail,
  };
}

/** A person whose address this reader may not see; a name that is an address is masked too. */
const withMaskedAddress = <U extends { name: string | null; email: string }>(
  user: U,
): U => ({
  ...user,
  name: user.name && maskAddress(user.name),
  email: maskAddress(user.email),
});

/** The event carries its own copy of the people on it, so their addresses follow the list's rule there too. */
function withShownSeats<
  E extends {
    appointment: {
      participants: { user: { name: string | null; email: string } }[];
    } | null;
  },
>(
  event: E,
  shown: <U extends { name: string | null; email: string }>(u: U) => U,
) {
  return {
    ...event,
    appointment: event.appointment && {
      ...event.appointment,
      participants: event.appointment.participants.map((seat) => ({
        ...seat,
        user: shown(seat.user),
      })),
    },
  };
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

interface RosterReach {
  /** What each seat paid. */
  payments: boolean;
  /** Where a removal's refund goes. */
  refundPlaces: boolean;
  /** Whole email addresses of the people who joined. */
  emails: boolean;
  /** The team's email addresses. */
  managesPlan: boolean;
}

const STAFF_REACH: RosterReach = {
  payments: true,
  refundPlaces: true,
  emails: true,
  managesPlan: false,
};

/**
 * What the roster sends this reader beyond the names. The plan's expert and a presenter read
 * addresses; a reader admitted by the host organisation alone reads no price, and whole
 * addresses only with the people data key.
 */
async function rosterReach(
  loaded: NonNullable<Awaited<ReturnType<typeof queryGroupEventForRead>>>,
  { id: userId, expertProfileId }: Session["user"],
): Promise<RosterReach> {
  const [{ viewer }, orgRole] = await Promise.all([
    resolveCollaborationViewer(prisma, loaded.planRef, userId),
    activeOrgRole(prisma, loaded.organizationId, userId),
  ]);
  const managesPlan = viewer.kind === "manager";
  const givesIt =
    (viewer.kind === "manager" && viewer.via === "owner") ||
    loaded.collaborators.some(
      (c) => c.tier === "PRESENTER" && c.expertProfile.id === expertProfileId,
    );
  return {
    payments: givesIt && seesAttendeePayments(viewer, orgRole),
    refundPlaces: managesPlan,
    emails:
      givesIt ||
      (orgRole !== null &&
        hasOrgPermission({ role: orgRole }, ROSTER_EMAIL_GRANT)),
    managesPlan,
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
    if (!loaded) return eventNotFound(kind);

    const participants = deduplicateParticipants(loaded.appointment);
    const appointmentId = loaded.appointment?.id;
    const reach = isPrivileged(session.user.role)
      ? STAFF_REACH
      : await rosterReach(loaded, session.user);
    const { event, collaborators } = teamForReader(loaded, reach.managesPlan);
    const [seatMoney, waitingCount, removedSeats] = await Promise.all([
      reach.payments || reach.refundPlaces
        ? readSeatMoney(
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
    const [trails, underReview] = await Promise.all([
      readSeatTrails(prisma, [
        ...participants.map((p) => p.participantId),
        ...removedSeats.map((seat) => seat.id),
      ]),
      appointmentId
        ? removalsUnderReview(
            prisma,
            appointmentId,
            removedSeats.map((seat) => seat.user.id),
          )
        : new Set<string>(),
    ]);
    const shown = reach.emails ? <U>(user: U) => user : withMaskedAddress;

    return NextResponse.json({
      [loaded.key]: withShownSeats(event, shown),
      participants: participants.map(({ participantId, ...p }) => ({
        ...shown(p),
        seatTrail: trails.get(participantId) ?? [],
      })),
      removedAttendees: removedSeats.map((seat) =>
        removedAttendee(
          shown(seat.user),
          trails.get(seat.id) ?? [],
          underReview.has(seat.user.id),
        ),
      ),
      collaborators,
      ...(reach.payments && {
        seatPayments: seatMoney?.map((seat) => seat.payment),
      }),
      ...(reach.refundPlaces && {
        refundPlaces: seatMoney?.map((seat) => seat.refund),
      }),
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

/**
 * Whether the caller could act on any event's attendees at all; the event itself is checked
 * after. The allow-back door takes experts only, never staff or an organisation's manager.
 */
async function canOrganiserRemoveParticipant(
  session: Session,
  { expertOnly = false }: { expertOnly?: boolean } = {},
): Promise<boolean> {
  if (session.user.expertProfileId) return true;
  if (expertOnly) return false;
  if (isPrivileged(session.user.role)) return true;
  const memberships = await prisma.orgMembership.findMany({
    where: {
      userId: session.user.id,
      status: "ACTIVE",
      organization: { status: { not: "DEACTIVATED" } },
    },
    select: { role: true },
  });
  return memberships.some((m) => hasAnyOrgPermission(m, ROSTER_REMOVE_GRANTS));
}

/** Whether the event exists, for a caller held to their own plans when `planAccess` is set. */
async function groupEventExists(
  kind: GroupEventKind,
  eventId: string,
  planAccess: ReturnType<typeof buildPlanAccessClauses> | undefined,
): Promise<boolean> {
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

/** What a caller reads for an event that is missing or not theirs, so neither is told apart. */
const eventNotFound = (kind: GroupEventKind) =>
  new NextResponse(
    kind === "webinar" ? "Webinar not found" : "Class not found",
    { status: 404 },
  );

const appointmentOf = (kind: GroupEventKind, eventId: string) =>
  kind === "webinar" ? { webinarId: eventId } : { classId: eventId };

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
  authorizeRefund?: NonNullable<AuthorizeRefund>;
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

/** An optional JSON body: null when empty, a 400 when it does not match `schema`. */
async function readOptionalBody<S extends z.ZodTypeAny>(
  request: Request,
  schema: S,
): Promise<
  { ok: true; body: z.infer<S> | null } | { ok: false; response: NextResponse }
> {
  const text = await request.text().catch(() => "");
  if (text.trim() === "") return { ok: true, body: null };
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  const parsed = schema.safeParse(body);
  if (parsed.success) return { ok: true, body: parsed.data };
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
  return (
    (await hostOrgMembership(db, plan.organizationId, session.user.id)) !== null
  );
}

/**
 * Removes an attendee from the appointment's webinar or class for conduct
 * (`lib/booking/conduct-removal.ts`): the seat ends now and support reviews it.
 * `notYours` answers a caller who may not, before the body says anything about the event.
 */
export async function handleConductRemoval(
  request: Request,
  session: Session,
  appointmentId: string,
  notYours: () => NextResponse = () =>
    forbiddenResponse("Only the host or a co-host can remove attendees"),
): Promise<NextResponse> {
  try {
    if (!(await canRemoveForConduct(session, appointmentId))) return notYours();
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
    const removed = await removeAttendeeForConduct({
      appointmentId,
      targetUserId,
      actorUserId: session.user.id,
      reason,
      note,
      authorizeTx: (tx) => canRemoveForConduct(session, appointmentId, tx),
      recordTx: async (tx) => {
        const remover = await hostOrgRemover(
          tx,
          { id: appointmentId },
          session.user.id,
        );
        if (!remover) return;
        await tx.orgAuditLog.create({
          data: removalLogEntry(remover, {
            removedUserId: targetUserId,
            conduct: true,
            reason: CONDUCT_REMOVAL_REASON_LABELS[reason],
            note,
          }),
        });
      },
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
    where: appointmentOf(kind, parsedEventId.data),
    select: { id: true },
  });
  if (!appointment) return eventNotFound(kind);
  return handleConductRemoval(request, session, appointment.id, () =>
    eventNotFound(kind),
  );
}

type AuthorizeRefund = Parameters<typeof leaveEventSeat>[0]["authorizeRefund"];

/** Writes the removal's log row in the release's own transaction, beside the refund it owes. */
const withRemovalLog =
  (
    entry: ReturnType<typeof removalLogEntry>,
    authorizeRefund: AuthorizeRefund,
  ): NonNullable<AuthorizeRefund> =>
  async (tx, refund) => {
    await authorizeRefund?.(tx, refund);
    await tx.orgAuditLog.create({ data: entry });
  };

/** A release that owes no refund asks nothing in its transaction, so its row is written here; a row already there stays. */
async function ensureRemovalLogged(
  entry: ReturnType<typeof removalLogEntry>,
): Promise<void> {
  try {
    await prisma.orgAuditLog.createMany({
      data: [entry],
      skipDuplicates: true,
    });
  } catch (error) {
    // The seat is already released: the caller is told so, and the missing row is reported.
    reportSentryError(error, { subsystem: "bookings", op: "removal-log" });
  }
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

    const exists = await groupEventExists(
      kind,
      eventId,
      isSelfLeave || isPrivileged(session.user.role)
        ? undefined
        : buildPlanAccessClauses(session, ROSTER_REMOVE_GRANTS, false),
    );
    if (!exists) return eventNotFound(kind);

    let expected: SeatLeaveClick | undefined;
    let logEntry: ReturnType<typeof removalLogEntry> | null = null;
    if (isSelfLeave) {
      const windowRefusal = await checkSelfLeaveWindow(kind, eventId);
      if (windowRefusal) return windowRefusal;
      const read = await readOptionalBody(request, SeatLeaveBodySchema);
      if (!read.ok) return read.response;
      expected = read.body ?? {};
    } else {
      const read = await readOptionalBody(request, ManagerRemovalReasonSchema);
      if (!read.ok) return read.response;
      const remover = await hostOrgRemover(
        prisma,
        appointmentOf(kind, eventId),
        session.user.id,
      );
      const reason = read.body?.reason ?? null;
      // The plan's own expert and platform staff remove without one.
      const mustSayWhy =
        remover !== null &&
        !isPrivileged(session.user.role) &&
        remover.planExpertProfileId !== session.user.expertProfileId;
      if (mustSayWhy && !reason) {
        return NextResponse.json(
          {
            error: "Say why you are removing them.",
            code: "REASON_REQUIRED",
          },
          { status: 400 },
        );
      }
      logEntry =
        remover &&
        removalLogEntry(remover, {
          removedUserId: userId,
          conduct: false,
          reason,
        });
    }

    const leave = (authorizeRefund?: AuthorizeRefund) =>
      executeGroupSeatLeave({
        kind,
        eventId,
        userId,
        actorUserId: session.user.id,
        isSelfLeave,
        exitMode: searchParams.get("mode") === "exit",
        expected,
        authorizeRefund: logEntry
          ? withRemovalLog(logEntry, authorizeRefund)
          : authorizeRefund,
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
    if (logEntry) await ensureRemovalLogged(logEntry);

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
 * "Allow back" for an attendee the plan's own expert removed. Support lifts a
 * conduct removal that stands, and every removal for a manager of the organisation.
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
    if (!(await canOrganiserRemoveParticipant(session, { expertOnly: true }))) {
      return forbiddenResponse(
        "Only the session's expert or our support team can allow someone back.",
      );
    }
    const exists = await groupEventExists(
      kind,
      parsedEventId.data,
      buildPlanAccessClauses(session, [], false),
    );
    const appointment = exists
      ? await prisma.appointment.findFirst({
          where: appointmentOf(kind, parsedEventId.data),
          select: { id: true },
        })
      : null;
    if (!appointment) return eventNotFound(kind);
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
