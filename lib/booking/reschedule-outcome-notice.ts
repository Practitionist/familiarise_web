import type { AppointmentsType, RescheduleInitiatorRole } from "@prisma/client";
import type { Tx } from "@/lib/prisma";
import { stageAppointmentRescheduledEmail } from "@/lib/email/senders/booking";
import { ReleasedSessionsSchema } from "@/lib/booking/released-sessions";
import { notifyAppointmentRescheduled } from "@/lib/novu/service";
import {
  flushNotificationsAfter,
  type StagedNotificationBundle,
} from "@/lib/novu/stage-then-attempt";
import {
  notificationScope,
  type RescheduleOutcomeFields,
} from "@/lib/novu/workflows";
import { appointmentItemHref } from "@/lib/novu/resolve-href";

const PARTY_USER = { select: { user: { select: { id: true, name: true } } } };

/**
 * The parties' names and the plan title a reschedule notice needs, for each
 * 1:1 kind that can be moved (consultation, mentorship, trial). Spread into
 * an appointment select and read back with {@link rescheduleParties}.
 */
export const RESCHEDULE_PARTIES_SELECT = {
  consultation: {
    select: {
      requestedBy: PARTY_USER,
      consultationPlan: {
        select: { title: true, expertProfile: PARTY_USER },
      },
    },
  },
  mentorship: {
    select: {
      requestedBy: PARTY_USER,
      mentorshipPlan: {
        select: { title: true, expertProfile: PARTY_USER },
      },
    },
  },
  trial: {
    select: {
      learnerProfile: PARTY_USER,
      mentorshipPlan: {
        select: { title: true, expertProfile: PARTY_USER },
      },
    },
  },
} as const;

type PartyUser = { id: string; name: string | null };
type PlanSide = {
  title: string;
  expertProfile: { user: PartyUser };
};

export interface RescheduleParties {
  planTitle: string;
  expertUser: PartyUser;
  learnerUser: PartyUser;
}

/** The two parties of a moved booking, or null for a kind that never reschedules. */
export function rescheduleParties(appointment: {
  consultation?: {
    requestedBy: { user: PartyUser };
    consultationPlan: PlanSide;
  } | null;
  mentorship?: {
    requestedBy: { user: PartyUser };
    mentorshipPlan: PlanSide;
  } | null;
  trial?: {
    learnerProfile: { user: PartyUser };
    mentorshipPlan: PlanSide;
  } | null;
}): RescheduleParties | null {
  const pick = (learner: PartyUser, plan: PlanSide): RescheduleParties => ({
    planTitle: plan.title,
    expertUser: plan.expertProfile.user,
    learnerUser: learner,
  });
  if (appointment.consultation) {
    return pick(
      appointment.consultation.requestedBy.user,
      appointment.consultation.consultationPlan,
    );
  }
  if (appointment.mentorship) {
    return pick(
      appointment.mentorship.requestedBy.user,
      appointment.mentorship.mentorshipPlan,
    );
  }
  if (appointment.trial) {
    return pick(
      appointment.trial.learnerProfile.user,
      appointment.trial.mentorshipPlan,
    );
  }
  return null;
}

/** Everyone a move's ending is told to: both parties and whoever opened it, but never an operator. */
export function rescheduleNoticeUserIds(
  request: { initiatedById: string; initiatorRole: RescheduleInitiatorRole },
  { expertUser, learnerUser }: RescheduleParties,
): string[] {
  const opener =
    request.initiatorRole === "OPERATOR" ? [] : [request.initiatedById];
  return [...new Set([...opener, expertUser.id, learnerUser.id])];
}

type MoveEnding = {
  requestId: string;
  /** RELEASED only for a session an earlier build released, whose original time was taken. */
  outcome: "DECLINED" | "WITHDRAWN" | "EXPIRED" | "RELEASED";
  /** Who declined; absent on a withdrawal or a lapse. */
  declinedById?: string;
};

/** Whom the ending must reach whatever their switches say: everyone it was done to. */
function requiredFor(
  { outcome, declinedById }: MoveEnding,
  userIds: string[],
  openerId: string,
) {
  if (declinedById) {
    return {
      kind: "REQUEST_DECLINED" as const,
      recipients: userIds.filter((id) => id !== declinedById),
    };
  }
  return outcome === "WITHDRAWN"
    ? {
        kind: "PROPOSAL_WITHDRAWN" as const,
        recipients: userIds.filter((id) => id !== openerId),
      }
    : { kind: "PROPOSAL_LAPSED" as const, recipients: userIds };
}

const MOVE_NOTICE_SELECT = {
  initiatedById: true,
  initiatorRole: true,
  releasedOccurrenceIds: true,
  releasedSessions: true,
  appointment: {
    select: {
      id: true,
      organizationId: true,
      appointmentType: true,
      ...RESCHEDULE_PARTIES_SELECT,
    },
  },
} as const;

/**
 * Stages the bell and the email that tell both parties a move ended without a
 * new time, in the transaction that ends it: the ending and its notices commit
 * together or not at all. The caller sends them with {@link sendMoveNotices}.
 */
export async function stageMoveEnding(
  tx: Tx,
  ending: MoveEnding,
): Promise<StagedNotificationBundle> {
  const { outcome } = ending;
  const detail = await tx.rescheduleRequest.findUnique({
    relationLoadStrategy: "join",
    where: { id: ending.requestId },
    select: MOVE_NOTICE_SELECT,
  });
  const appt = detail?.appointment;
  const parties = appt ? rescheduleParties(appt) : null;
  if (!detail || !parties || !appt) return {};

  // The earliest session that stands, or the earliest one left without a time.
  const session = await tx.appointmentOccurrence.findFirst({
    where: {
      id: { in: detail.releasedOccurrenceIds },
      completionStatus: outcome === "RELEASED" ? "RESCHEDULED" : "SCHEDULED",
      deletedAt: null,
    },
    orderBy: { startsAt: "asc" },
    select: { startsAt: true },
  });
  // Placed, held, dropped or cancelled meanwhile: there is no time left to speak of.
  if (!session) return {};
  const userIds = rescheduleNoticeUserIds(detail, parties);
  return stageMoveNotices(tx, {
    appointment: appt,
    parties,
    userIds,
    outcome,
    oldStartsAt: session.startsAt,
    required: requiredFor(ending, userIds, detail.initiatedById),
  });
}

/** Stages the notices of a move the other side accepted, in the transaction that moves the sessions. */
export async function stageMoveAccepted(
  tx: Tx,
  args: {
    requestId: string;
    newStartsAt: Date;
    /** Who just accepted, when they need no notice of it. */
    exceptUserId?: string;
  },
): Promise<StagedNotificationBundle> {
  const detail = await tx.rescheduleRequest.findUnique({
    relationLoadStrategy: "join",
    where: { id: args.requestId },
    select: MOVE_NOTICE_SELECT,
  });
  const appt = detail?.appointment;
  const parties = appt ? rescheduleParties(appt) : null;
  // The moved rows are replaced by now: the request's own record keeps their old times.
  const moved = ReleasedSessionsSchema.safeParse(detail?.releasedSessions);
  const first = moved.success
    ? moved.data.map((s) => new Date(s.startsAt)).sort((a, b) => +a - +b)[0]
    : undefined;
  if (!detail || !parties || !appt || !first) return {};
  return stageMoveNotices(tx, {
    appointment: appt,
    parties,
    userIds: rescheduleNoticeUserIds(detail, parties).filter(
      (id) => id !== args.exceptUserId,
    ),
    outcome: "MOVED",
    oldStartsAt: first,
    newStartsAt: args.newStartsAt,
  });
}

async function stageMoveNotices(
  tx: Tx,
  args: {
    appointment: {
      id: string;
      organizationId: string | null;
      appointmentType: AppointmentsType;
    };
    parties: RescheduleParties;
    userIds: string[];
    outcome: MoveEnding["outcome"] | "MOVED";
    oldStartsAt: Date | null;
    newStartsAt?: Date;
    required?: ReturnType<typeof requiredFor>;
  },
): Promise<StagedNotificationBundle> {
  const { appointment: appt, parties, userIds, oldStartsAt, required } = args;
  const dashboardUrl = appointmentItemHref(appt.id);
  const oldDateTime = oldStartsAt?.toISOString();
  const fields: RescheduleOutcomeFields =
    args.outcome === "MOVED"
      ? {
          outcome: "MOVED",
          oldDateTime: oldDateTime ?? "",
          newDateTime: args.newStartsAt?.toISOString() ?? "",
        }
      : { outcome: args.outcome, ...(oldDateTime ? { oldDateTime } : {}) };
  const bells = await notifyAppointmentRescheduled(
    userIds,
    {
      ...notificationScope(appt.organizationId),
      appointmentId: appt.id,
      appointmentType: appt.appointmentType,
      expertName: parties.expertUser.name || "Expert",
      learnerName: parties.learnerUser.name || "Learner",
      planTitle: parties.planTitle,
      dashboardUrl,
      ...fields,
    },
    { tx, deferAttempt: true, ...(required ? { required } : {}) },
  );
  const rows = await stageAppointmentRescheduledEmail(tx, {
    appointmentId: appt.id,
    userIds,
    attendeeUserIds: [parties.learnerUser.id],
    outcome: args.outcome,
    appointmentType: appt.appointmentType,
    oldStartsAt,
    newStartsAt: args.newStartsAt,
    requiredFor: required?.recipients,
    dashboardUrl,
  });
  return {
    bells: bells.map((row) => row.staged),
    emails: [{ rows, emailType: "APPOINTMENT_RESCHEDULED" }],
  };
}

/** Attempts committed move notices; the relay delivers what this misses. */
export function sendMoveNotices(
  staged: StagedNotificationBundle,
  op: string,
  budgetMs?: number,
): Promise<void> {
  return flushNotificationsAfter(
    {
      bells: staged.bells,
      emails: staged.emails?.map((entry) => ({ ...entry, budgetMs })),
    },
    op,
  );
}
