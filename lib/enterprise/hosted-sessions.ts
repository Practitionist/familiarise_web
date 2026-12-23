import type { AppointmentStatus, Prisma } from "@prisma/client";

import type { PrismaLike } from "@/lib/prisma";
import {
  soldTermsOf,
  subscriptionEntitlement,
  subscriptionIsOver,
} from "@/lib/booking/entitlement";
import { classIsFinished } from "@/lib/booking/class-completion";
import { isLiveSession } from "@/lib/booking/misses";
import {
  MembershipGuardError,
  type GuardedMembership,
} from "@/lib/enterprise/membership-guards";
import type { HostedSession } from "@/lib/enterprise/removal-obligations";
import { resolveRoomEndsAt } from "@/lib/meetings/duration-cap";
import {
  buildDeadHoldFilter,
  buildOccupiedAppointmentFilter,
} from "@/utils/scheduling-engine/occupancyPolicy";
import { isReleasedForReschedule } from "@/utils/scheduling-engine/types";

type HostedDb = Pick<
  PrismaLike,
  "appointment" | "class" | "appointmentOccurrence"
>;

/** Bookings on the plans an organisation owns, whoever paid for them. */
export function onOrgPlanWhere(
  organizationId: string,
): Prisma.AppointmentWhereInput {
  const owned = { organizationId };
  return {
    OR: [
      { consultation: { consultationPlan: owned } },
      { mentorship: { mentorshipPlan: owned } },
      { webinar: { webinarPlan: owned } },
      { class: { classPlan: owned } },
      { trial: { mentorshipPlan: owned } },
    ],
  };
}

const TITLE = { select: { title: true } } as const;

const HOSTED_SELECT = {
  id: true,
  appointmentType: true,
  consultation: { select: { status: true, consultationPlan: TITLE } },
  mentorship: {
    select: {
      status: true,
      schedulingPeriodStartsAt: true,
      schedulingTimezone: true,
      planEndsAt: true,
      sessionsTotal: true,
      sessionsPerWeek: true,
      sessionMinutes: true,
      sessionsRefunded: true,
      mentorshipPlan: {
        select: {
          title: true,
          totalSessions: true,
          sessionsPerWeek: true,
          durationInMonths: true,
          sessionDurationInHours: true,
        },
      },
    },
  },
  webinar: { select: { status: true, webinarPlan: TITLE } },
  class: { select: { id: true, status: true, classPlan: TITLE } },
  trial: { select: { mentorshipPlan: TITLE } },
  occurrences: {
    where: { deletedAt: null },
    orderBy: { startsAt: "asc" },
    select: {
      startsAt: true,
      endsAt: true,
      completionStatus: true,
      isTentative: true,
      deletedAt: true,
      hostCancelledAt: true,
      voidedAt: true,
      seatsSettledAt: true,
      meeting: { select: { extendedSeconds: true } },
    },
  },
} satisfies Prisma.AppointmentSelect;

type HostedRow = Prisma.AppointmentGetPayload<{ select: typeof HOSTED_SELECT }>;

const AWAITING_A_TIME: readonly AppointmentStatus[] = [
  "PENDING",
  "APPROVED",
  "APPROVED_PENDING_PAYMENT",
];

/** Sessions still to come, or whose room has not reached its end, the host's extension included. */
const aheadOf = (row: HostedRow, now: Date) =>
  row.occurrences.filter(
    (o) =>
      o.completionStatus === "SCHEDULED" &&
      !o.hostCancelledAt &&
      resolveRoomEndsAt(o.endsAt, o.meeting?.extendedSeconds ?? 0) > now,
  );

/** Whether the booking owes its learner a session that has no time yet. */
async function owesUntimedSession(
  db: HostedDb,
  row: HostedRow,
  now: Date,
): Promise<boolean> {
  // A session released for a move waits for its new time, whenever the old one was.
  if (row.occurrences.some(isReleasedForReschedule)) return true;
  const { consultation, mentorship } = row;
  if (consultation) {
    // A voided session is settled by its own remedy, a refund unless rebooked first.
    return (
      AWAITING_A_TIME.includes(consultation.status) &&
      !row.occurrences.some((o) => isLiveSession(o) || o.voidedAt !== null)
    );
  }
  if (mentorship) {
    if (subscriptionIsOver(mentorship, now)) return false;
    return (
      subscriptionEntitlement({
        ...soldTermsOf(mentorship),
        occurrences: row.occurrences,
        schedulingPeriodStartsAt: mentorship.schedulingPeriodStartsAt,
        schedulingTimezone: mentorship.schedulingTimezone,
        planEndsAt: mentorship.planEndsAt,
        now,
      }).remaining > 0
    );
  }
  if (!row.class) return false;
  // A class session lost to the host is owed a make-up or a refund; a class between batches owes the rest.
  return (
    row.occurrences.some(
      (o) =>
        o.seatsSettledAt === null &&
        (o.hostCancelledAt !== null || o.voidedAt !== null),
    ) || !(await classIsFinished(db, row.class.id, now))
  );
}

async function hostedSession(
  db: HostedDb,
  row: HostedRow,
  now: Date,
): Promise<HostedSession | null> {
  // An extra sits on no plan of its own, so it is never one of these rows.
  if (row.appointmentType === "EXTRA_SESSION") return null;
  if (row.webinar?.status === "DRAFT" || row.class?.status === "DRAFT") {
    return null;
  }
  const ahead = aheadOf(row, now);
  if (ahead.length === 0 && !(await owesUntimedSession(db, row, now))) {
    return null;
  }
  const plan =
    row.consultation?.consultationPlan ??
    row.mentorship?.mentorshipPlan ??
    row.webinar?.webinarPlan ??
    row.class?.classPlan ??
    row.trial?.mentorshipPlan;
  return {
    appointmentId: row.id,
    kind: row.appointmentType,
    title: plan?.title ?? "Session",
    startsAt: ahead[0]?.startsAt.toISOString() ?? null,
  };
}

/**
 * The open bookings on an organisation's plans that this expert still has to
 * host: a session on now or ahead, a move in progress, or a sold session with no time yet.
 */
export async function readHostedSessions(
  db: HostedDb,
  expert: { organizationId: string; expertProfileId: string },
  now: Date,
): Promise<HostedSession[]> {
  const rows = await db.appointment.findMany({
    relationLoadStrategy: "join",
    where: {
      deletedAt: null,
      AND: [
        onOrgPlanWhere(expert.organizationId),
        { OR: buildOccupiedAppointmentFilter(expert.expertProfileId) },
        { NOT: buildDeadHoldFilter(now) },
      ],
    },
    orderBy: { id: "asc" },
    select: HOSTED_SELECT,
  });
  const sessions: HostedSession[] = [];
  for (const row of rows) {
    const session = await hostedSession(db, row, now);
    if (session) sessions.push(session);
  }
  return sessions.sort((a, b) =>
    (a.startsAt ?? "").localeCompare(b.startsAt ?? ""),
  );
}

/**
 * Refuses to take an expert out of an organisation while they still host its
 * sessions. No role overrides it: a learner is never left with a session and no host.
 */
export async function assertHostsNoSessions(
  tx: HostedDb,
  m: Pick<GuardedMembership, "organizationId" | "expertProfileId">,
  now: Date,
): Promise<void> {
  if (!m.expertProfileId) return;
  const sessions = await readHostedSessions(
    tx,
    { organizationId: m.organizationId, expertProfileId: m.expertProfileId },
    now,
  );
  if (sessions.length === 0) return;
  throw new MembershipGuardError(
    "EXPERT_HOSTS_SESSIONS",
    "This expert still hosts sessions on your organization's offerings. Cancel those bookings, or let the sessions finish, and then try again.",
    409,
    undefined,
    sessions,
  );
}
