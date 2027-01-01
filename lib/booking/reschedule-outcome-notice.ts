import type { RescheduleInitiatorRole } from "@prisma/client";
import prisma from "@/lib/prisma";
import { reportSentryError } from "@/lib/observability/report";
import { notifyAppointmentRescheduled } from "@/lib/novu";
import { sendAppointmentRescheduledEmail } from "@/lib/email";
import { notificationScope } from "@/lib/novu/workflows";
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

/**
 * Tell both parties that a reschedule ended with the booking back on its
 * original time: the initiator withdrew it (PR 2e), or nobody answered and it
 * expired (#1846, #1527 decision 9). One event on the existing
 * `appointment-rescheduled` family and its email twin, both awaited, because a
 * trigger left running after the response is lost when the instance freezes.
 *
 * Never throws: the ending has committed, and a notice failure must not undo
 * it or abort a sweep. `oldDateTime` is the earliest restored session, so the
 * copy can say which time stands.
 */
export async function notifyRescheduleRestored(
  rescheduleRequestId: string,
  outcome: "WITHDRAWN" | "EXPIRED",
  emailBudgetMs: number,
): Promise<void> {
  await notifyRescheduleEnded(rescheduleRequestId, outcome, emailBudgetMs);
}

/**
 * Tell both parties that a proposal lapsed but the original time was taken
 * meanwhile, so the sessions stay released and the expert sets new times.
 * Never throws, like {@link notifyRescheduleRestored}.
 */
export async function notifyLapsedProposalReleased(
  rescheduleRequestId: string,
  emailBudgetMs: number,
): Promise<void> {
  await notifyRescheduleEnded(rescheduleRequestId, "RELEASED", emailBudgetMs);
}

async function notifyRescheduleEnded(
  rescheduleRequestId: string,
  outcome: "WITHDRAWN" | "EXPIRED" | "RELEASED",
  emailBudgetMs: number,
): Promise<void> {
  try {
    const detail = await prisma.rescheduleRequest.findUnique({
      where: { id: rescheduleRequestId },
      select: {
        initiatedById: true,
        initiatorRole: true,
        releasedOccurrenceIds: true,
        appointment: {
          select: {
            id: true,
            organizationId: true,
            appointmentType: true,
            ...RESCHEDULE_PARTIES_SELECT,
          },
        },
      },
    });
    const appt = detail?.appointment;
    const parties = appt ? rescheduleParties(appt) : null;
    if (!detail || !parties || !appt) return;

    const { planTitle, expertUser, learnerUser } = parties;
    const userIds = rescheduleNoticeUserIds(detail, parties);

    // The earliest session that stands again, or on a released lapse the earliest one still needing a time.
    const restored = await prisma.appointmentOccurrence.findFirst({
      where: {
        id: { in: detail.releasedOccurrenceIds },
        completionStatus: outcome === "RELEASED" ? "RESCHEDULED" : "SCHEDULED",
        deletedAt: null,
      },
      orderBy: { startsAt: "asc" },
      select: { startsAt: true },
    });
    // Every released session was placed or ended meanwhile: nothing is left without a time.
    if (outcome === "RELEASED" && !restored) return;
    const dashboardUrl = appointmentItemHref(appt.id);
    // A lapse reaches every party; a withdrawal reaches everyone but the proposer who withdrew.
    const required =
      outcome !== "WITHDRAWN"
        ? { kind: "PROPOSAL_LAPSED" as const, recipients: userIds }
        : {
            kind: "PROPOSAL_WITHDRAWN" as const,
            recipients: userIds.filter((id) => id !== detail.initiatedById),
          };

    await notifyAppointmentRescheduled(
      userIds,
      {
        ...notificationScope(appt.organizationId),
        appointmentId: appt.id,
        appointmentType: appt.appointmentType,
        expertName: expertUser.name || "Expert",
        learnerName: learnerUser.name || "Learner",
        planTitle,
        dashboardUrl,
        outcome,
        ...(restored ? { oldDateTime: restored.startsAt.toISOString() } : {}),
      },
      { required },
    );
    // #1653 — the email twin; the sender never throws.
    await sendAppointmentRescheduledEmail(
      {
        appointmentId: appt.id,
        userIds,
        attendeeUserIds: [learnerUser.id],
        outcome,
        appointmentType: appt.appointmentType,
        oldStartsAt: restored?.startsAt ?? null,
        requiredFor: required.recipients,
        dashboardUrl,
      },
      emailBudgetMs,
    );
  } catch (notifyErr) {
    reportSentryError(
      notifyErr instanceof Error ? notifyErr : new Error(String(notifyErr)),
      {
        subsystem: "bookings",
        op:
          outcome === "WITHDRAWN"
            ? "reschedule-withdraw-notify"
            : "reschedule-expiry-notify",
        expected: true,
      },
    );
  }
}
