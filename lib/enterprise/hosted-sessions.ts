import type { AppointmentStatus, Prisma } from "@prisma/client";

import type { PrismaLike } from "@/lib/prisma";
import {
  soldTermsOf,
  subscriptionEntitlement,
  subscriptionIsOver,
} from "@/lib/booking/entitlement";
import { isLiveSession } from "@/lib/booking/misses";
import {
  MembershipGuardError,
  type GuardedMembership,
} from "@/lib/enterprise/membership-guards";
import type { HostedSession } from "@/lib/enterprise/removal-obligations";
import {
  buildDeadHoldFilter,
  buildOccupiedAppointmentFilter,
} from "@/utils/scheduling-engine/occupancyPolicy";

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
  class: { select: { status: true, classPlan: TITLE } },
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
    },
  },
} satisfies Prisma.AppointmentSelect;

type HostedRow = Prisma.AppointmentGetPayload<{ select: typeof HOSTED_SELECT }>;

const AWAITING_A_TIME: readonly AppointmentStatus[] = [
  "PENDING",
  "APPROVED",
  "APPROVED_PENDING_PAYMENT",
];

/** Sessions still to come or on now; one released for a move keeps its booking open. */
const aheadOf = (row: HostedRow, now: Date) =>
  row.occurrences.filter(
    (o) =>
      !o.hostCancelledAt &&
      (o.completionStatus === "SCHEDULED" ||
        o.completionStatus === "RESCHEDULED") &&
      o.endsAt > now,
  );

/** Whether the booking owes its learner a session that has no time yet. */
function owesUntimedSession(row: HostedRow, now: Date): boolean {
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
  // A class session lost to the host is owed a make-up or a refund.
  return (
    row.class !== null &&
    row.occurrences.some(
      (o) =>
        o.seatsSettledAt === null &&
        (o.hostCancelledAt !== null || o.voidedAt !== null),
    )
  );
}

function hostedSession(row: HostedRow, now: Date): HostedSession | null {
  if (row.webinar?.status === "DRAFT" || row.class?.status === "DRAFT") {
    return null;
  }
  const ahead = aheadOf(row, now);
  if (ahead.length === 0 && !owesUntimedSession(row, now)) return null;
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
 * host: a session on now or ahead, a move in progress, or a paid session with no time yet.
 */
export async function readHostedSessions(
  db: Pick<PrismaLike, "appointment">,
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
  return rows
    .flatMap((row) => hostedSession(row, now) ?? [])
    .sort((a, b) => (a.startsAt ?? "").localeCompare(b.startsAt ?? ""));
}

/**
 * Refuses to take an expert out of an organisation while they still host its
 * sessions. No role overrides it: a learner is never left with a session and no host.
 */
export async function assertHostsNoSessions(
  tx: Pick<PrismaLike, "appointment">,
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
