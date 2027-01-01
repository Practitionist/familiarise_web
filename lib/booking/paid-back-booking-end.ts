/** The end of a 1:1 booking, a mentorship or a trial once all the money paid for it went back. */
import { atSessionPrice } from "@/lib/payments/billing/paid-by-member";
import { planPricing } from "@/lib/payments/billing/plan-payers-read";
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
  coverWithGoodwill,
  undeliveredDuePaise,
} from "@/lib/payments/operations/goodwill-cost";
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
import { goodwillRoomPaise } from "./plan-advances";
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
      organizationId: true,
      amountPaise: true,
      paymentIntent: true,
      goodwillCoveredPaise: true,
      disputes: REFUNDABLE_BALANCE_SELECT.disputes,
      refunds: {
        where: { status: "SUCCEEDED" },
        select: {
          amountPaise: true,
          metadata: true,
          status: true,
          purpose: true,
        },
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

async function readBooking(tx: Tx, id: string) {
  const booking = await tx.appointment.findUnique({
    where: { id },
    relationLoadStrategy: "join",
    select: PAID_BACK_SELECT,
  });
  return (
    booking && {
      ...booking,
      payments: await atSessionPrice(tx, booking.payments),
    }
  );
}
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
 * to come are released, the learners waiting for those times are told, and so is the expert, who gets no strike and,
 * after goodwill, keeps the share of the sessions held. False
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
  // A voided session goes back into the plan; one that has started counts as held.
  const held = booking.occurrences.filter(
    (s) => s.completionStatus !== "VOIDED" && !ahead.includes(s),
  ).length;
  const total = mentorship ? sessionsTotalOf(mentorship) : 1;
  const unheld = mentorship ? Math.max(0, total - held) : 1;
  if (ahead.length === 0 && !(mentorship && unheld > 0)) return false;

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
  for (const payment of booking.payments) {
    const paymentId = payment.id;
    const pricing = await planPricing(tx, payment);
    // Goodwill took nothing from the shares; this close takes back those of the sessions never held.
    await coverWithGoodwill(tx, {
      paymentId,
      owedPaise: undeliveredDuePaise(payment, unheld, total, {
        salePaise: pricing.salePaise,
        adjustPaise: (await pricing.atClose()).adjustPaise,
      }),
      sendsPaise: 0,
      goodwillPaise: goodwillRoomPaise(payment),
      key: `paid-back:${appointmentId}`,
      reason: PAID_BACK_REASON,
    });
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
