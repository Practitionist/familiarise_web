/**
 * What a payment dispute does to the plan it was raised on. While it is open
 * the plan is frozen: its placed sessions go back to the plan and no door
 * places a new one. The verdict follows the money: settled in the platform's
 * favour, the plan resumes with its end moved out by the time frozen; settled
 * against it, the plan ends and the plan-end pass settles what is left.
 */
import { OccurrenceCompletionStatus, type Prisma } from "@prisma/client";
import type { Tx } from "@/lib/prisma";
import {
  LIVE_SUBSCRIPTION_STATUSES,
  transitionOccurrenceCompletion,
  transitionRescheduleRequest,
} from "@/lib/booking/transitions";
import { settleParentAfterReschedule } from "@/lib/booking/reschedule-restore";
import {
  flushBackupInterestNotices,
  stageNoticesForFreedWindows,
  type StagedBackupInterestNotices,
} from "@/lib/booking/backup-interest";
import { flushNotificationsAfter } from "@/lib/novu/stage-then-attempt";
import { subscriptionPlanEnd } from "@/lib/booking/entitlement";
import { DISPUTE_FREEZE_REASON } from "@/lib/booking/released-sessions";
import { releaseParticipant } from "@/lib/booking/participants";
import { stageSeatOpenedNotices } from "@/lib/booking/event-waitlist";
import { persistSeatRevocationInTx } from "@/lib/stream/access-revocation";
import { releasedSeatOwedTx } from "@/lib/payments/operations/event-refunds";
import { stampRefundOwed } from "@/lib/payments/operations/refund-owed";
import { REFUNDABLE_BALANCE_SELECT } from "@/lib/payments/refundable-balance";
import { DISPUTE_LOST_REFUND_REASON } from "@/lib/payments/refund-reasons";
import { NOVU_WORKFLOWS, type AnnouncementPayload } from "@/lib/novu/workflows";
import { stageBell } from "@/lib/novu/stage-bell";
import type { StagedTrigger } from "@/lib/novu/outbox";
import {
  DEFAULT_NOTIFICATION_TIMEZONE,
  formatNotificationDateTime,
  resolveRecipientTimezones,
} from "@/lib/novu/humanize";
import { notificationHref } from "@/lib/novu/resolve-href";
import { stageAppointmentCancelledEmail } from "@/lib/email/senders/booking";
import type { StagedRecipientEmail } from "@/lib/email/send-to-recipients";

const FREEZE_EMAIL_REASON =
  "a payment dispute was opened on this plan, so its upcoming sessions went back to the plan and none can be booked until the bank decides";

const formatCount = (n: number) =>
  n === 1 ? "1 upcoming session" : `${n} upcoming sessions`;

const FROZEN_PLAN_SELECT = {
  id: true,
  organizationId: true,
  subscription: {
    select: {
      id: true,
      requestedBy: { select: { user: { select: { id: true, name: true } } } },
      subscriptionPlan: {
        select: {
          title: true,
          consultantProfile: {
            select: { user: { select: { id: true, name: true } } },
          },
        },
      },
    },
  },
} satisfies Prisma.AppointmentSelect;

/** What the freeze staged in its transaction; the caller attempts it after the commit. */
export interface StagedFreezeNotices {
  bells: (StagedTrigger | null)[];
  emails: StagedRecipientEmail[];
  waiters: StagedBackupInterestNotices;
}

/**
 * Freezes the plan a disputed payment bought, in the transaction that records
 * the dispute: an open reschedule proposal is closed at no cost to either
 * side's cap, every session placed in the future (and every one the proposal
 * had released) goes back to the plan, the host's waiters are told, and both
 * sides get one notice. Null for any other booking: a consultation keeps its
 * one session, and a class or webinar seat is suspended at the room door.
 */
export async function freezePlanForDispute(
  tx: Tx,
  args: { paymentId: string; disputeRowId: string; now: Date },
): Promise<StagedFreezeNotices | null> {
  const payment = await tx.payment.findUnique({
    where: { id: args.paymentId },
    select: { appointment: { select: FROZEN_PLAN_SELECT } },
  });
  const wrapper = payment?.appointment;
  const sub = wrapper?.subscription;
  if (!wrapper || !sub) return null;

  const proposal = await tx.rescheduleRequest.findFirst({
    where: { openForAppointmentId: wrapper.id },
    select: {
      id: true,
      appointmentId: true,
      createdAt: true,
      originStatus: true,
      releasedOccurrenceIds: true,
      appointment: { select: { consultationId: true, subscriptionId: true } },
    },
  });
  if (proposal) {
    // The note is what the reschedule caps read: this close costs nobody a move.
    await transitionRescheduleRequest(tx, {
      where: { id: proposal.id },
      to: "EXPIRED",
      reason: DISPUTE_FREEZE_REASON,
      data: { resolutionNote: DISPUTE_FREEZE_REASON },
    });
    await settleParentAfterReschedule(tx, proposal, {
      actorUserId: null,
      reason: DISPUTE_FREEZE_REASON,
      op: "dispute-freeze",
    });
  }

  const released = await tx.appointmentOccurrence.findMany({
    where: {
      appointmentId: wrapper.id,
      deletedAt: null,
      OR: [
        {
          completionStatus: OccurrenceCompletionStatus.SCHEDULED,
          startsAt: { gt: args.now },
        },
        ...(proposal
          ? [
              {
                id: { in: proposal.releasedOccurrenceIds },
                completionStatus: OccurrenceCompletionStatus.RESCHEDULED,
              },
            ]
          : []),
      ],
    },
    orderBy: { startsAt: "asc" },
    select: {
      id: true,
      startsAt: true,
      endsAt: true,
      consultantProfileId: true,
    },
  });
  if (released.length > 0) {
    await transitionOccurrenceCompletion(tx, {
      where: {
        id: { in: released.map((row) => row.id) },
        appointmentId: wrapper.id,
        deletedAt: null,
      },
      to: OccurrenceCompletionStatus.CANCELLED,
      fromIn: [
        OccurrenceCompletionStatus.SCHEDULED,
        OccurrenceCompletionStatus.RESCHEDULED,
      ],
      actorUserId: null,
      reason: DISPUTE_FREEZE_REASON,
      organizationId: wrapper.organizationId,
      appointmentId: wrapper.id,
      allowZero: true,
    });
  }

  const waiters: StagedBackupInterestNotices = { bells: [], emails: [] };
  const byHost = new Map<string, typeof released>();
  for (const row of released) {
    if (!row.consultantProfileId) continue;
    byHost.set(row.consultantProfileId, [
      ...(byHost.get(row.consultantProfileId) ?? []),
      row,
    ]);
  }
  for (const [host, rows] of byHost) {
    const staged = await stageNoticesForFreedWindows(tx, host, rows);
    waiters.bells.push(...staged.bells);
    waiters.emails.push(...staged.emails);
  }

  const expert = sub.subscriptionPlan.consultantProfile?.user;
  const learner = sub.requestedBy?.user;
  const userIds = [expert?.id, learner?.id].filter(
    (id): id is string => typeof id === "string",
  );
  const dashboardUrl = notificationHref(wrapper.organizationId, "appointments");
  const title = sub.subscriptionPlan.title;
  const bells = await stagePlanBells(tx, userIds, {
    key: `dispute-freeze:${args.disputeRowId}`,
    payload: {
      title: "Plan paused by a payment dispute",
      content:
        released.length > 0
          ? `A payment dispute was opened on ${title}. Its ${formatCount(released.length)} went back to the plan, and no session can be booked until the bank decides.`
          : `A payment dispute was opened on ${title}. No session can be booked on it until the bank decides.`,
      linkUrl: dashboardUrl,
    },
  });
  // An email names a session only when one was cancelled.
  const emails =
    released.length > 0
      ? await stageAppointmentCancelledEmail(tx, {
          appointmentId: wrapper.id,
          userIds,
          startsAt: released[0].startsAt,
          cancelledBy: "Familiarise",
          reason: FREEZE_EMAIL_REASON,
          dashboardUrl,
        })
      : [];
  return { bells, emails, waiters };
}

/** One bell per recipient under the general notice, keyed per recipient. */
async function stagePlanBells(
  tx: Tx,
  userIds: readonly string[],
  notice: { key: string; payload: AnnouncementPayload },
): Promise<(StagedTrigger | null)[]> {
  const bells: (StagedTrigger | null)[] = [];
  for (const userId of userIds) {
    bells.push(
      await stageBell(tx, {
        workflowId: NOVU_WORKFLOWS.GENERAL_ANNOUNCEMENT,
        recipients: [userId],
        payload: notice.payload,
        dedupeKey: `${notice.key}:${userId}`,
      }),
    );
  }
  return bells;
}

/** The attempt after the freeze committed. Never throws: the outbox relays deliver a miss. */
export async function flushFreezeNotices(
  staged: StagedFreezeNotices,
): Promise<void> {
  await flushNotificationsAfter(
    {
      bells: staged.bells,
      emails: [{ rows: staged.emails, emailType: "APPOINTMENT_CANCELLED" }],
    },
    "dispute-freeze",
  );
  await flushBackupInterestNotices(staged.waiters);
}

const VERDICT_SELECT = {
  id: true,
  userId: true,
  amount: true,
  paymentIntent: true,
  createdAt: true,
  ...REFUNDABLE_BALANCE_SELECT,
  appointment: {
    select: {
      id: true,
      organizationId: true,
      classId: true,
      webinarId: true,
      subscription: {
        select: {
          id: true,
          status: true,
          planEndsAt: true,
          schedulingPeriodStartsAt: true,
          schedulingTimezone: true,
          requestedBy: { select: { user: { select: { id: true } } } },
          subscriptionPlan: {
            select: {
              durationInMonths: true,
              title: true,
              consultantProfile: { select: { user: { select: { id: true } } } },
            },
          },
        },
      },
    },
  },
} satisfies Prisma.PaymentSelect;

type VerdictArgs = {
  paymentId: string;
  /** The dispute's row id: it keys the refund a lost seat is still owed. */
  disputeRowId: string;
  /** When the dispute opened: a plan it froze resumes later by the time since. */
  openedAt: Date;
  settledAs: "won" | "lost";
  now: Date;
};
const readDisputedPayment = (tx: Tx, paymentId: string) =>
  tx.payment.findUnique({ where: { id: paymentId }, select: VERDICT_SELECT });
type DisputedPayment = NonNullable<
  Awaited<ReturnType<typeof readDisputedPayment>>
>;
type DisputedBooking = NonNullable<DisputedPayment["appointment"]>;

/**
 * The booking's half of a dispute verdict. Callers run it once, in the
 * transaction whose compare-and-set records the verdict.
 */
export async function applyDisputeVerdictToBooking(
  tx: Tx,
  args: VerdictArgs,
): Promise<void> {
  const payment = await readDisputedPayment(tx, args.paymentId);
  const booking = payment?.appointment;
  if (!payment || !booking) return;
  if (booking.subscription) {
    await applyVerdictToPlan(tx, booking, booking.subscription, args);
  } else if (
    (booking.classId || booking.webinarId) &&
    args.settledAs === "lost"
  ) {
    await endDisputedSeat(tx, booking.id, payment, args);
  }
}

/**
 * Settled in the platform's favour: the plan's end moves out by the time the
 * dispute was open, and both sides are told. Settled against it: the plan
 * ends now, and the plan-end pass pays only what is undelivered and still
 * held, which is nothing when the whole payment was lost. The rule for a
 * partly lost dispute is this branch.
 */
async function applyVerdictToPlan(
  tx: Tx,
  booking: DisputedBooking,
  sub: NonNullable<DisputedBooking["subscription"]>,
  args: VerdictArgs,
): Promise<void> {
  if (!LIVE_SUBSCRIPTION_STATUSES.includes(sub.status)) return;
  const endsAt = subscriptionPlanEnd(sub);
  if (args.settledAs === "lost" && endsAt.getTime() <= args.now.getTime()) {
    return;
  }
  const frozenMs = Math.max(0, args.now.getTime() - args.openedAt.getTime());
  const newEnd =
    args.settledAs === "won" ? new Date(endsAt.getTime() + frozenMs) : args.now;
  const moved = await tx.subscription.updateMany({
    where: { id: sub.id, status: sub.status, planEndsAt: sub.planEndsAt },
    data: { planEndsAt: newEnd },
  });
  if (moved.count === 0 || args.settledAs === "lost") return;

  // Staged with the verdict; the outbox relay delivers it.
  const userIds = [
    sub.subscriptionPlan.consultantProfile?.user.id,
    sub.requestedBy?.user.id,
  ].filter((id): id is string => typeof id === "string");
  const zones = await resolveRecipientTimezones(userIds, tx);
  for (const userId of userIds) {
    await stageBell(tx, {
      workflowId: NOVU_WORKFLOWS.GENERAL_ANNOUNCEMENT,
      recipients: [userId],
      payload: {
        title: "Plan resumed",
        content: `The payment dispute on ${sub.subscriptionPlan.title} is closed, so sessions can be booked again. The plan now ends on ${formatNotificationDateTime(
          newEnd,
          zones.get(userId) ?? DEFAULT_NOTIFICATION_TIMEZONE,
        )}.`,
        linkUrl: notificationHref(booking.organizationId, "appointments"),
      } satisfies AnnouncementPayload,
      dedupeKey: `dispute-resumed:${sub.id}:${newEnd.getTime()}:${userId}`,
    });
  }
}

/** The refund a seat ended by a lost dispute is still owed, one per dispute and payment. */
export const disputeLostRefundKey = (disputeRowId: string, paymentId: string) =>
  `dispute-lost:${disputeRowId}:pay:${paymentId}`;

/**
 * A class or webinar seat whose dispute was lost ends: the seat is released,
 * its room access is revoked, the place it held opens to the waitlist, and
 * what is undelivered and still held, net of what the bank returned, is
 * stamped owed for the refund sweep. A payment lost in full is owed nothing.
 * The event runs on for every other seat.
 */
async function endDisputedSeat(
  tx: Tx,
  appointmentId: string,
  payment: DisputedPayment,
  args: VerdictArgs,
): Promise<void> {
  const seat = await tx.appointmentParticipant.findFirst({
    where: {
      appointmentId,
      userId: payment.userId,
      role: "CONSULTEE",
      status: { in: ["HELD", "CONFIRMED", "ATTENDED"] },
    },
    select: { id: true, status: true },
  });
  if (!seat) return;
  const released = await releaseParticipant(
    tx,
    { id: seat.id, role: "CONSULTEE" },
    {
      fromIn: [seat.status],
      history: { reason: "payment_dispute_lost", actorUserId: null },
    },
  );
  if (released === 0) return;
  await persistSeatRevocationInTx(tx, appointmentId, [payment.userId]);
  await stageSeatOpenedNotices(tx, appointmentId, args.now);
  const owed = await releasedSeatOwedTx(tx, {
    appointmentId,
    userId: payment.userId,
    payment,
    releasedAt: args.now,
    cause: "payment dispute lost",
    lessDisputeReturn: true,
  });
  // Another door's owed refund already on the payment stays; this one adds nothing.
  if (owed?.amountPaise) {
    await stampRefundOwed(tx, {
      paymentId: payment.id,
      amountPaise: owed.amountPaise,
      key: disputeLostRefundKey(args.disputeRowId, payment.id),
      reason: DISPUTE_LOST_REFUND_REASON,
    });
  }
}
