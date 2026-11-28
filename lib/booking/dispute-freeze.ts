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
import { NOVU_WORKFLOWS } from "@/lib/novu/workflows";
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

/** The `BookingStatusHistory.reason` of a session or proposal the freeze released. */
export const DISPUTE_FREEZE_REASON = "PAYMENT_DISPUTE_OPENED";

const FREEZE_NOTICE_REASON =
  "a payment dispute was opened on this plan, so its upcoming sessions went back to the plan and none can be booked until the bank decides";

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
    // `restoredAt` is what the reschedule caps read: this close costs nobody a move.
    await transitionRescheduleRequest(tx, {
      where: { id: proposal.id },
      to: "EXPIRED",
      reason: DISPUTE_FREEZE_REASON,
      data: { restoredAt: args.now },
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
  // The notice is dated by the first session released, or by the freeze itself.
  const noticeAt = released[0]?.startsAt ?? args.now;
  const zones = await resolveRecipientTimezones(userIds, tx);
  const bells: (StagedTrigger | null)[] = [];
  for (const userId of userIds) {
    bells.push(
      await stageBell(tx, {
        workflowId: NOVU_WORKFLOWS.APPOINTMENT_CANCELLED,
        recipients: [userId],
        payload: {
          appointmentType: "subscription session",
          planTitle: sub.subscriptionPlan.title,
          consultantName: expert?.name ?? "Consultant",
          consulteeName: learner?.name ?? "Client",
          cancelledBy: "Familiarise",
          reason: FREEZE_NOTICE_REASON,
          dateTime: formatNotificationDateTime(
            noticeAt,
            zones.get(userId) ?? DEFAULT_NOTIFICATION_TIMEZONE,
          ),
          dashboardUrl,
        },
        dedupeKey: `dispute-freeze:${args.disputeRowId}:${userId}`,
      }),
    );
  }
  const emails = await stageAppointmentCancelledEmail(tx, {
    appointmentId: wrapper.id,
    userIds,
    startsAt: noticeAt,
    cancelledBy: "Familiarise",
    reason: FREEZE_NOTICE_REASON,
    dashboardUrl,
  });
  return { bells, emails, waiters };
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

const PLAN_END_SELECT = {
  id: true,
  status: true,
  planEndsAt: true,
  schedulingPeriodStartsAt: true,
  schedulingTimezone: true,
  subscriptionPlan: { select: { durationInMonths: true } },
} satisfies Prisma.SubscriptionSelect;

async function livePlanOf(tx: Tx, paymentId: string) {
  const payment = await tx.payment.findUnique({
    where: { id: paymentId },
    select: {
      appointment: { select: { subscription: { select: PLAN_END_SELECT } } },
    },
  });
  const sub = payment?.appointment?.subscription;
  return sub && LIVE_SUBSCRIPTION_STATUSES.includes(sub.status) ? sub : null;
}

/**
 * The plan's half of a dispute verdict. Callers run it once, in the
 * transaction whose compare-and-set records the verdict.
 *
 * Settled in the platform's favour: the plan's end moves out by the time the
 * dispute was open. Settled against it: the plan ends now, and the plan-end
 * pass pays only what is undelivered and still held, which is nothing when the
 * whole payment was lost. The rule for a partly lost dispute is this branch.
 */
export async function applyDisputeVerdictToPlan(
  tx: Tx,
  args: {
    paymentId: string;
    openedAt: Date;
    settledAs: "won" | "lost";
    now: Date;
  },
): Promise<void> {
  const sub = await livePlanOf(tx, args.paymentId);
  if (!sub) return;
  const endsAt = subscriptionPlanEnd(sub);
  if (args.settledAs === "lost" && endsAt.getTime() <= args.now.getTime()) {
    return;
  }
  const frozenMs = Math.max(0, args.now.getTime() - args.openedAt.getTime());
  await tx.subscription.updateMany({
    where: { id: sub.id, status: sub.status, planEndsAt: sub.planEndsAt },
    data: {
      planEndsAt:
        args.settledAs === "won"
          ? new Date(endsAt.getTime() + frozenMs)
          : args.now,
    },
  });
}
