/** The end of a 1:1 booking, a mentorship or a trial once all the money paid for it went back. */
import {
  CancellationReason,
  type AppointmentStatus,
  type Prisma,
} from "@prisma/client";

import { stageAppointmentCancelledEmail } from "@/lib/email/senders/booking";
import { IllegalTransitionError } from "@/lib/enterprise/transitions";
import { planTitleOrSessionLabel } from "@/lib/novu/humanize";
import { appointmentItemHref } from "@/lib/novu/resolve-href";
import { notifyAppointmentCancelled } from "@/lib/novu/service";
import { notificationScope } from "@/lib/novu/workflows";
import { isFreeCreditIntent } from "@/lib/payments/funding-rail";
import {
  disputeReturnedPaise,
  REFUNDABLE_BALANCE_SELECT,
} from "@/lib/payments/refundable-balance";
import { isPartialCreditReturn } from "@/lib/payments/utils/refund-balance";
import type { Tx } from "@/lib/prisma";
import {
  softCancelTrialAppointmentInTx,
  stampTrialEarningsOnCancel,
} from "@/lib/trials/cancellation";
import { stageNoticesForFreedWindows } from "./backup-interest";
import { sessionsTotalOf } from "./entitlement";
import { stampTranchesOnCancel } from "./mentorship-cycle";
import { declineOpenReschedules } from "./reschedule-decline";
import {
  SLOT_RESCHEDULABLE_FROM,
  transitionConsultationRequest,
  transitionMentorshipRequest,
  transitionOccurrenceCompletion,
  transitionTrial,
} from "./transitions";

const PLAN = {
  title: true,
  expertProfile: { select: { user: { select: { id: true, name: true } } } },
} as const;
const REQUEST = {
  id: true,
  status: true,
  requestedBy: { select: { user: { select: { name: true } } } },
} as const;

const PAID_BACK_SELECT = {
  organizationId: true,
  consultation: {
    select: { ...REQUEST, consultationPlan: { select: PLAN } },
  },
  mentorship: {
    select: {
      ...REQUEST,
      sessionsTotal: true,
      mentorshipPlan: { select: { ...PLAN, totalSessions: true } },
    },
  },
  trial: {
    select: {
      id: true,
      mentorshipPlan: { select: PLAN },
      learnerProfile: { select: { user: { select: { name: true } } } },
    },
  },
  payments: {
    where: { paymentStatus: "SUCCEEDED", deletedAt: null },
    select: {
      id: true,
      amountPaise: true,
      paymentIntent: true,
      disputes: REFUNDABLE_BALANCE_SELECT.disputes,
      refunds: {
        where: { status: "SUCCEEDED" },
        select: { amountPaise: true, metadata: true },
      },
    },
  },
  occurrences: {
    where: { deletedAt: null, completionStatus: { not: "CANCELLED" } },
    orderBy: { startsAt: "asc" },
    select: {
      id: true,
      startsAt: true,
      endsAt: true,
      completionStatus: true,
      expertProfileId: true,
    },
  },
  rescheduleRequests: {
    where: { openForAppointmentId: { not: null } },
    select: { id: true },
  },
} satisfies Prisma.AppointmentSelect;

const readBooking = (tx: Tx, id: string) =>
  tx.appointment.findUnique({
    where: { id },
    relationLoadStrategy: "join",
    select: PAID_BACK_SELECT,
  });
type PaidBackBooking = NonNullable<Awaited<ReturnType<typeof readBooking>>>;

/** Whether some of a payment is still with us, counting only refunds the bank confirmed. */
function stillPaid(payment: PaidBackBooking["payments"][number]): boolean {
  if (payment.amountPaise > 0) {
    const returned =
      payment.refunds.reduce((sum, r) => sum + r.amountPaise, 0) +
      payment.disputes.reduce((sum, d) => sum + disputeReturnedPaise(d), 0);
    return returned < payment.amountPaise;
  }
  return (
    isFreeCreditIntent(payment.paymentIntent) &&
    !payment.refunds.some((r) => !isPartialCreditReturn(r.metadata))
  );
}

/** The sessions still to come: placed ahead, or released by a move and not placed again. */
const stillToCome =
  (at: Date) => (session: PaidBackBooking["occurrences"][number]) =>
    session.completionStatus === "RESCHEDULED" ||
    (session.completionStatus === "SCHEDULED" && session.startsAt > at);

const PAID_BACK_REASON = "The payment went back to the learner in full";

/**
 * Cancels a live 1:1 booking, mentorship or trial in the transaction that settled its last refund: its sessions still
 * to come are released, the learners waiting for those times are told, and so is the expert, who gets no strike. False
 * for an event, a booking another door ended, one with nothing left to hold, or while another payment for it stands.
 */
export async function endPaidBackBooking(
  tx: Tx,
  appointmentId: string,
  { at, actorUserId = null }: { at: Date; actorUserId?: string | null },
): Promise<boolean> {
  const booking = await readBooking(tx, appointmentId);
  const request = booking?.consultation ?? booking?.mentorship;
  const trial = booking?.trial;
  if (!booking || !(request || trial) || booking.payments.some(stillPaid))
    return false;

  const { consultation, mentorship, organizationId } = booking;
  const ahead = booking.occurrences.filter(stillToCome(at));
  const placed = ahead.filter((s) => s.completionStatus === "SCHEDULED");
  const used = booking.occurrences.length - ahead.length;
  const unused = mentorship ? sessionsTotalOf(mentorship) > used : false;
  if (ahead.length === 0 && !unused) return false;

  const audit = {
    actorUserId,
    appointmentId,
    organizationId,
    reason: "paid-back-in-full",
  };
  // A move of the whole booking keeps a paid one PENDING while its proposal is open.
  const fromIn: AppointmentStatus[] =
    booking.rescheduleRequests.length > 0
      ? ["APPROVED", "PENDING"]
      : ["APPROVED"];
  const cancel = {
    ...audit,
    to: "CANCELLED" as const,
    fromIn,
    data: {
      cancelledAt: at,
      cancelledById: null,
      cancellationReason: CancellationReason.OTHER,
      cancellationNotes: PAID_BACK_REASON,
    },
  };
  try {
    if (consultation) {
      await transitionConsultationRequest(tx, {
        ...cancel,
        where: { id: consultation.id },
      });
    } else if (mentorship) {
      await transitionMentorshipRequest(tx, {
        ...cancel,
        where: { id: mentorship.id },
      });
    } else if (trial) {
      await transitionTrial(tx, {
        ...audit,
        where: { id: trial.id },
        to: "CANCELLED",
        fromIn: ["SCHEDULED"],
      });
    }
  } catch (error) {
    // Another door ended it first, with its own notices.
    if (error instanceof IllegalTransitionError) return false;
    throw error;
  }
  await declineOpenReschedules(tx, appointmentId, audit);
  await transitionOccurrenceCompletion(tx, {
    ...audit,
    where: { id: { in: ahead.map((session) => session.id) }, deletedAt: null },
    to: "CANCELLED",
    fromIn: SLOT_RESCHEDULABLE_FROM,
    data: { deletedAt: at },
    allowZero: true,
  });
  const host = placed[0]?.expertProfileId;
  if (host) await stageNoticesForFreedWindows(tx, host, placed);
  for (const { id: paymentId } of booking.payments) {
    if (mentorship) await stampTranchesOnCancel(tx, { paymentId, now: at });
    if (trial) await stampTrialEarningsOnCancel(tx, { paymentId, now: at });
  }
  if (trial) await softCancelTrialAppointmentInTx(tx, appointmentId);
  await tellExpert(tx, appointmentId, booking, ahead[0]?.startsAt ?? null);
  return true;
}

/** The expert's bell and email, staged with the cancel; the outbox relay delivers them. */
async function tellExpert(
  tx: Tx,
  appointmentId: string,
  booking: PaidBackBooking,
  startsAt: Date | null,
): Promise<void> {
  const plan =
    booking.consultation?.consultationPlan ??
    booking.mentorship?.mentorshipPlan ??
    booking.trial?.mentorshipPlan;
  const expert = plan?.expertProfile?.user;
  if (!expert) return;
  let appointmentType: "CONSULTATION" | "MENTORSHIP" | "TRIAL" = "MENTORSHIP";
  if (booking.consultation) appointmentType = "CONSULTATION";
  if (booking.trial) appointmentType = "TRIAL";
  const learner =
    (booking.consultation ?? booking.mentorship)?.requestedBy ??
    booking.trial?.learnerProfile;
  const dashboardUrl = appointmentItemHref(appointmentId);
  await notifyAppointmentCancelled(
    [expert.id],
    {
      ...notificationScope(booking.organizationId),
      appointmentId,
      appointmentType,
      expertName: expert.name ?? "Expert",
      learnerName: learner?.user.name ?? "Learner",
      planTitle: planTitleOrSessionLabel(plan.title, appointmentType),
      ...(startsAt ? { dateTime: startsAt.toISOString() } : {}),
      reason: PAID_BACK_REASON,
      cancelledBy: "system",
      dashboardUrl,
    },
    {
      tx,
      deferAttempt: true,
      entityRef: `appointment:${appointmentId}`,
      dedupeKey: `paid-back:${appointmentId}`,
    },
  );
  await stageAppointmentCancelledEmail(tx, {
    appointmentId,
    userIds: [expert.id],
    attendeeUserIds: [],
    startsAt,
    cancelledBy: "Familiarise",
    reason: PAID_BACK_REASON,
    dashboardUrl,
  });
}
