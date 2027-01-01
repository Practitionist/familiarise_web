/**
 * #1780 row 4 (E-4) — settle the class sessions a host cancelled 14 days ago.
 *
 * A host-cancelled session is made up (a live row with the same ordinal) or,
 * once 14 days pass without one, every seat that held it gets one unit back:
 * `refundBookingPayment` keyed `occ:<occurrence>:pay:<payment>`, the same key
 * the learner's own "skip the make-up" uses, so no seat is refunded twice.
 * State-as-outbox: the cohort is the unsettled row, `seatsSettledAt` is the
 * claim, and a gateway failure leaves the row unstamped so the next tick
 * retries only the seats whose key is still missing.
 *
 * #1569 D4 — a VOIDED class, webinar or consultation session rides the same
 * machine (a webinar or consultation seat gets its full refundable balance).
 *
 * A mentorship whose plan end has passed settles once: every session not
 * delivered (voided, returned or never placed) is refunded pro rata through a
 * durable `plan-end:` owed marker stamped in the commit that completes the plan.
 * A plan already COMPLETED with a void still unsettled settles it through the
 * same marker; only a cancelled, expired or rejected plan's void is stamped
 * without money, because its own refund path paid it.
 * The plan-end pass resumes each tick where the last one stopped, so plans
 * that must wait never starve the ones behind them.
 *
 * Imported by jobs/appointments/settle-cancelled-sessions.ts (GitHub Actions)
 * and app/api/cleanup/settle-cancelled-sessions/route.ts (the ticker twin).
 */

import {
  atSessionPrice,
  oneAtSessionPrice,
} from "@/lib/payments/billing/paid-by-member";
import { planPricing } from "@/lib/payments/billing/plan-payers-read";
import { settleCloseWithoutRefund } from "@/lib/payments/billing/removed-sessions";
import { bookingIsFrozen } from "@/lib/payments/dispute-guard";
import { HOST_CANCELLED_SESSION_REASON } from "@/lib/booking/class-sessions";
import { refundNoticeText } from "@/lib/notifications/refund-wording";
import {
  CLASS_SESSION_REFUND_REASON,
  refundNoticeKind,
} from "@/lib/payments/operations/refund-cause";
import { HOST_ATTRIBUTED_OUTCOMES } from "@/lib/booking/session-outcome";
import { PLAN_END_REFUND_REASON } from "@/lib/payments/refund-reasons";
import {
  AppointmentStatus,
  OccurrenceCompletionStatus,
  Prisma,
  type RefundPurpose,
} from "@prisma/client";

import { z } from "zod";

import prisma, { type Tx, type PrismaLike } from "../../lib/prisma";
import { readJobCheckpoint, withCronLock } from "@/lib/cron/with-cron-lock";
import { withAppointmentLock } from "@/utils/appointmentlock";
import { withSerializableRetry } from "@/lib/db/serializable-retry";
import { refundBookingPayment } from "@/lib/payments/operations/booking-refund";
import { creditStillUsedPaise } from "@/lib/payments/operations/credit-plan-return";
import {
  owedBalancePaise,
  REFUNDABLE_BALANCE_SELECT,
  refundableBalancePaise,
} from "@/lib/payments/refundable-balance";
import { queueCreditSessionTx } from "@/lib/booking/credit-session-item";
import {
  readSessionShare,
  sessionNumberRefunded,
} from "@/lib/booking/session-number-refunds";
import {
  PAID_SEAT_PAYMENT_WHERE,
  seatJoinedAt,
  missedSessionClaim,
  seatsOfPayments,
  sessionRefundSpent,
} from "@/lib/booking/seat-session";
import {
  MAKEUP_WINDOW_DAYS,
  occurrenceRefundKey,
} from "@/lib/booking/class-sessions";
import {
  isCompletedOccurrence,
  sessionsTotalOf,
  mentorshipIsOver,
} from "@/lib/booking/entitlement";
import {
  goodwillRoomPaise,
  lockBookingPayments,
} from "@/lib/booking/plan-advances";
import {
  coverWithGoodwill,
  undeliveredDuePaise,
} from "@/lib/payments/operations/goodwill-cost";
import { transitionMentorshipRequest } from "@/lib/booking/transitions";
import { stampTranchesOnCancel } from "@/lib/booking/mentorship-cycle";
import {
  planInReviewNotice,
  tellPlanLearner,
} from "@/lib/booking/plan-learner-notice";
import { IllegalTransitionError } from "@/lib/enterprise/transitions";
import {
  awaitsDisputeFigure,
  driveRefundOwed,
  stampOwedOrHeld,
  stampRefundOwed,
  type RefundOwedMarker,
} from "@/lib/payments/operations/refund-owed";
import {
  AWAITING_HUMAN,
  isNegativeMoneyOutcome,
  LIVE_SESSION_STATUSES,
  SETTLEABLE_VOID_VERDICT,
  UNCONFIRMED_NEGATIVE_VOID,
  voidWindowStartedBefore,
  webinarAbsenceDueWhere,
} from "@/lib/booking/misses";
import { NOVU_WORKFLOWS, notificationScope } from "@/lib/novu/workflows";
import type { StagedTrigger } from "@/lib/novu/outbox";
import { notificationHref } from "@/lib/novu/resolve-href";
import { startDeadline, untilAborted } from "@/lib/cron/run-deadline";
import { subMonths } from "date-fns";
import { stageBell } from "@/lib/novu/stage-bell";
import { flushNotificationsAfter } from "@/lib/novu/stage-then-attempt";
import { stageAppointmentCancelledEmail } from "@/lib/email/senders/booking";
import { goHref } from "@/lib/dashboard/go";
import { reportSentryError } from "@/lib/observability/report";
import { createRunFailureReporter } from "@/lib/observability/run-failures";
import { scrubStringValue } from "@/lib/observability/sentry-scrubber";
import { recordSystemEvent } from "@/lib/enterprise/system-events";
import {
  isFreeCreditIntent,
  REFUND_RETURNED_TO,
} from "@/lib/payments/funding-rail";
import { formatNotificationMoney } from "@/lib/novu/humanize";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";

export interface SettleCancelledSessionsResult {
  success: boolean;
  scanned: number;
  /** Plans past their end read by the plan-end pass. */
  plansScanned: number;
  /** Plans past their end that could not settle yet and are revisited. */
  plansWaiting: number;
  stamped: number;
  refunded: number;
  errors: number;
  /** The run hit its start deadline with due sessions or plans left. */
  hasMore: boolean;
  timestamp: string;
  /** Where the plan-end pass resumes next run; null starts both cohorts over. */
  checkpoint: string | null;
}

const JOB_NAME = "settle-cancelled-sessions";

// Per-seat refund failures collapse to one event per run.
const runFailures = createRunFailureReporter("bookings");
const DEFAULT_LIMIT = 10;
const DAY_MS = 86_400_000;

type CancelledSession = Prisma.AppointmentOccurrenceGetPayload<{
  select: typeof DUE_SELECT;
}>;

/** The plan-end refund of a mentorship's undelivered sessions, one per payment. */
export const planEndRefundKey = (mentorshipId: string, paymentId: string) =>
  `plan-end:${mentorshipId}:pay:${paymentId}`;
const PLAN_ENDED_HISTORY_REASON = "PLAN_ENDED";
const PLAN_LIVE_STATUSES: AppointmentStatus[] = [AppointmentStatus.APPROVED];

// #476 — one lock for every entry; fail-closed because this sweep refunds.
export async function settleCancelledSessions(
  opts: { limit?: number } = {},
): Promise<SettleCancelledSessionsResult> {
  return withCronLock(
    "settle-cancelled-sessions",
    { failMode: "closed" },
    ({ signal }) => settleUnlocked(opts.limit ?? DEFAULT_LIMIT, signal),
  );
}

async function settleUnlocked(
  limit: number,
  signal: AbortSignal,
): Promise<SettleCancelledSessionsResult> {
  const now = new Date();
  const result: SettleCancelledSessionsResult = {
    success: true,
    scanned: 0,
    plansScanned: 0,
    plansWaiting: 0,
    stamped: 0,
    refunded: 0,
    errors: 0,
    hasMore: false,
    timestamp: now.toISOString(),
    checkpoint: await readJobCheckpoint(JOB_NAME),
  };
  // One deadline for the whole run: a slow gateway cuts it between rows.
  const outOfTime = untilAborted(startDeadline(), signal);
  const due = await prisma.appointmentOccurrence.findMany({
    where: dueWhere(now),
    orderBy: { startsAt: "asc" },
    take: limit,
    select: DUE_SELECT,
  });
  result.scanned = due.length;

  // One Sentry event per run, never per row: a systemic fault fails
  // every row and used to cost one event each.
  const failedIds: string[] = [];
  let firstError: unknown;
  for (const session of due) {
    if (outOfTime()) {
      result.hasMore = true;
      break;
    }
    try {
      await settleAndStamp(session, result, signal);
    } catch (error) {
      result.errors += 1;
      firstError ??= error;
      failedIds.push(session.id);
      // Console bypasses the Sentry scrubber, so log a scrubbed message only.
      console.error(
        `settle-cancelled-sessions: occurrence ${session.id} failed:`,
        scrubStringValue(
          error instanceof Error ? error.message : String(error),
        ),
      );
    }
  }
  if (failedIds.length > 0) {
    reportSentryError(firstError, {
      subsystem: "bookings",
      op: "settle-cancelled-sessions",
      fingerprint: ["settle-cancelled-sessions"],
      extra: { failed: failedIds.length, sample: failedIds.slice(0, 10) },
    });
  }
  if (!signal.aborted) {
    result.stamped += await settleVoidsOfEndedPlans(now);
  }
  if (!outOfTime()) {
    await settleVoidsOfCompletedPlans(now, limit, result, outOfTime, signal);
  }
  await settleEndedPlans(now, limit, result, outOfTime, signal);
  runFailures.flush();
  result.success = result.errors === 0;
  return result;
}

/**
 * The cohort: a host-cancelled class session or a voided class, webinar or
 * consultation session whose make-up window is over; not yet settled.
 * A void whose negative verdict is unconfirmed waits for it, and its 14 days
 * then run from the confirmation. A webinar its host missed waits 3 days for a
 * new date, or not at all when that was missed too. Mentorship voids settle with
 * their plan instead.
 */
function dueWhere(now: Date): Prisma.AppointmentOccurrenceWhereInput {
  const windowOver = new Date(now.getTime() - MAKEUP_WINDOW_DAYS * DAY_MS);
  return {
    seatsSettledAt: null,
    deletedAt: null,
    OR: [
      {
        completionStatus: OccurrenceCompletionStatus.CANCELLED,
        hostCancelledAt: { lt: windowOver },
        appointment: { classId: { not: null } },
      },
      {
        completionStatus: OccurrenceCompletionStatus.VOIDED,
        AND: [SETTLEABLE_VOID_VERDICT, voidWindowStartedBefore(windowOver)],
        appointment: {
          OR: [
            { classId: { not: null } },
            { webinarId: { not: null } },
            { consultationId: { not: null } },
          ],
        },
      },
      webinarAbsenceDueWhere(now),
    ],
  };
}

const DUE_SELECT = {
  id: true,
  appointmentId: true,
  ordinal: true,
  startsAt: true,
  completionStatus: true,
  outcome: true,
  appointment: {
    select: {
      class: {
        select: { status: true, classPlan: { select: { title: true } } },
      },
      webinar: {
        select: { status: true, webinarPlan: { select: { title: true } } },
      },
      consultation: {
        select: {
          status: true,
          consultationPlan: { select: { title: true } },
        },
      },
    },
  },
} satisfies Prisma.AppointmentOccurrenceSelect;

const planTitleOf = (s: CancelledSession) =>
  s.appointment.class?.classPlan.title ??
  s.appointment.webinar?.webinarPlan.title ??
  s.appointment.consultation?.consultationPlan.title ??
  "your booking";

// Under the appointment lock: a make-up scheduled past day 14 (the ops
// bypass) and this refund cannot both win for one session (PR #1824).
async function settleAndStamp(
  session: CancelledSession,
  result: SettleCancelledSessionsResult,
  signal: AbortSignal,
): Promise<void> {
  await withAppointmentLock(session.appointmentId, async () => {
    const settled = await settleOne(session, result, signal);
    if (!settled) return;
    // A payment captured after the seats were read is settled by the next run,
    // never stamped past: the capture and this stamp serialise on the session row.
    result.stamped += await withSerializableRetry(() =>
      prisma.$transaction(
        async (tx) => {
          if (settled !== true) {
            const paid = await tx.payment.findMany({
              where: {
                ...paidSeatPaymentWhere(session),
                id: { notIn: settled },
              },
              select: { id: true },
            });
            if (paid.length > 0) return 0;
          }
          const claimed = await tx.appointmentOccurrence.updateMany({
            where: { id: session.id, seatsSettledAt: null },
            data: { seatsSettledAt: new Date() },
          });
          return claimed.count;
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
      ),
    );
  });
}

/**
 * #1771 K-6 — the sweep for ONE session, from the ops console: the same
 * cohort predicate, the same keys and the same lock as the scheduled run, so
 * a session that is not due yet (or already settled) is scanned as zero.
 */
export async function settleCancelledSessionForOne(
  occurrenceId: string,
): Promise<SettleCancelledSessionsResult> {
  return withCronLock(
    "settle-cancelled-sessions",
    { failMode: "closed" },
    async ({ signal }) => {
      const now = new Date();
      // This run reads no plans, so it hands the scheduled run's cursor on.
      const result: SettleCancelledSessionsResult = {
        success: true,
        scanned: 0,
        plansScanned: 0,
        plansWaiting: 0,
        stamped: 0,
        refunded: 0,
        errors: 0,
        hasMore: false,
        timestamp: now.toISOString(),
        checkpoint: await readJobCheckpoint(JOB_NAME),
      };
      const session = await prisma.appointmentOccurrence.findFirst({
        where: { id: occurrenceId, ...dueWhere(now) },
        select: DUE_SELECT,
      });
      if (!session) return result;
      result.scanned = 1;
      try {
        await settleAndStamp(session, result, signal);
      } finally {
        runFailures.flush();
      }
      return result;
    },
  );
}

/** The paid seat orders a missed session's unit is owed to. */
const paidSeatPaymentWhere = (session: CancelledSession) =>
  ({
    ...PAID_SEAT_PAYMENT_WHERE,
    appointmentId: session.appointmentId,
  }) satisfies Prisma.PaymentWhereInput;

/**
 * Settled when the session is made up or its parent cancelled (true), or every
 * seat paid when it was read is refunded (those payments' ids); false to retry.
 */
async function settleOne(
  session: CancelledSession,
  result: SettleCancelledSessionsResult,
  signal: AbortSignal,
): Promise<true | string[] | false> {
  // A cancelled parent's cancel settled its seats; an outage found after it is paid by the door that names it.
  const { class: cls, webinar, consultation } = session.appointment;
  if ((cls ?? webinar ?? consultation)?.status === "CANCELLED") return true;
  const madeUp = await prisma.appointmentOccurrence.findFirst({
    where: {
      appointmentId: session.appointmentId,
      ordinal: session.ordinal,
      deletedAt: null,
      completionStatus: { in: [...LIVE_SESSION_STATUSES] },
    },
    select: { id: true },
  });
  if (madeUp) return true;

  const orders = await prisma.payment.findMany({
    where: paidSeatPaymentWhere(session),
    select: {
      id: true,
      amountPaise: true,
      userId: true,
      createdAt: true,
      paymentIntent: true,
    },
  });
  const payments = await atSessionPrice(prisma, orders);
  let pending = 0;
  for (const payment of payments) {
    // Unstamped, the session stays due for the run that took the lease over.
    if (signal.aborted) return false;
    const outcome = await settleSeat(session, payment);
    if (outcome === null) pending += 1;
    else if (outcome) result.refunded += 1;
  }
  return pending === 0 && payments.map((p) => p.id);
}

type SeatPayment = {
  id: string;
  amountPaise: number;
  userId: string;
};

type SweptPayment = SeatPayment & { createdAt: Date; paymentIntent: string };

/**
 * One payment's share of a missed session: true refunded, false nothing owed
 * or sent to ops, null to retry on the next run.
 */
async function settleSeat(
  session: CancelledSession,
  payment: SweptPayment,
): Promise<boolean | null> {
  // Read again per payment: a seat released since the payments were read is owed nothing here.
  const seat = (
    await seatsOfPayments(prisma, session.appointmentId, [payment])
  ).get(payment.id);
  if (!seat) return false;
  const joinedAt = seatJoinedAt(seat, payment);
  const claim = missedSessionClaim(
    { ...session, isClass: !!session.appointment.class },
    seat,
    payment,
  );
  if (claim === "none") return false;
  // Left unpaid and reported once per run.
  if (claim === "unknown") {
    runFailures.add(
      "settle-cancelled-sessions.seat-sessions-unknown",
      new Error("A paid class seat stores no sessions sold"),
      {
        occurrenceId: session.id,
        paymentId: payment.id,
        participantId: seat.id,
      },
      { level: "warning", expected: true },
    );
    return null;
  }
  if (claim === "credit") {
    await prisma.$transaction((tx) =>
      queueCreditSessionTx(tx, {
        appointmentId: session.appointmentId,
        occurrenceId: session.id,
        ordinal: session.ordinal,
        payment,
        seat: { joinedAt, sessionsSold: seat.sessionsSold },
        cause: `session ${session.ordinal} missed and not made up`,
      }),
    );
    return false;
  }
  if (claim === "human") {
    // A paid seat still HELD is a human's call, never
    // skipped silently nor auto-refunded; the session settles for the rest.
    await escalateHeldPaidSeat(session, payment, seat.id, {
      unitPaise: await seatSharePaise(session, payment),
    });
    return false;
  }
  return refundSeatForSession(session, payment);
}

/** A keyed refund that already moved (or is moving) money for this seat. */
async function alreadySpent(dedupeKey: string): Promise<boolean> {
  const spent = await prisma.refund.findUnique({
    where: { dedupeKey },
    select: { status: true },
  });
  return sessionRefundSpent(
    spent ? [{ dedupeKey, status: spent.status }] : [],
    dedupeKey,
  );
}

/** Never ask for more than the seat still has: an over-ask retries forever. */
async function capToBalance(payment: SeatPayment, unitPaise: number) {
  const balance = await oneAtSessionPrice(
    prisma,
    await prisma.payment.findUnique({
      where: { id: payment.id },
      select: {
        id: true,
        amountPaise: true,
        paymentIntent: true,
        ...REFUNDABLE_BALANCE_SELECT,
      },
    }),
  );
  const left = balance
    ? refundableBalancePaise(payment.amountPaise, balance)
    : 0;
  return Math.min(unitPaise, left);
}

/** A class seat gets what its session still owes; a webinar or consultation is one session. */
async function seatSharePaise(
  session: CancelledSession,
  payment: SeatPayment,
): Promise<number> {
  if (!session.appointment.class) return payment.amountPaise;
  const { outstandingPaise } = await readSessionShare(prisma, {
    appointmentId: session.appointmentId,
    paymentId: payment.id,
    ordinal: session.ordinal,
    exceptKey: occurrenceRefundKey(session.id, payment.id),
  });
  return outstandingPaise;
}

/** #1834 — one needs-human row per held paid seat and session, deduped by key. */
async function escalateHeldPaidSeat(
  session: CancelledSession,
  payment: SeatPayment,
  participantId: string,
  extra: { unitPaise: number },
): Promise<void> {
  const correlationId = `held-paid-seat:${session.id}:${payment.id}`;
  const seen = await prisma.systemEvent.findFirst({
    where: { correlationId },
    select: { id: true },
  });
  if (seen) return;
  await recordSystemEvent({
    category: "BOOKING",
    severity: "WARN",
    message: `Paid seat still held for a missed session; payment ${payment.id} needs a human refund decision`,
    context: {
      occurrenceId: session.id,
      paymentId: payment.id,
      participantId,
      unitPaise: extra.unitPaise,
    },
    correlationId,
    // A lost row would settle the session with nobody told; fail and retry.
    strict: true,
  });
}

/** One seat's unit for one missed session; null when it must be retried. */
async function refundSeatForSession(
  session: CancelledSession,
  payment: SeatPayment,
): Promise<boolean | null> {
  const dedupeKey = occurrenceRefundKey(session.id, payment.id);
  // A seat that skipped the make-up (E-3b) or a prior tick already carries it.
  if (await alreadySpent(dedupeKey)) return false;
  // A class seat's sold session is refunded once, whichever of its occurrences the refund named.
  if (
    session.appointment.class &&
    (await sessionNumberRefunded(prisma, {
      appointmentId: session.appointmentId,
      paymentId: payment.id,
      ordinal: session.ordinal,
      exceptKey: dedupeKey,
    }))
  ) {
    return false;
  }
  const unitPaise = await seatSharePaise(session, payment);
  const voided = session.completionStatus === OccurrenceCompletionStatus.VOIDED;
  const hostVoid =
    voided &&
    session.outcome !== null &&
    HOST_ATTRIBUTED_OUTCOMES.includes(session.outcome);
  // A seat holder who cancelled the session themself is refunded under a reason that stays optional.
  const ownCancel =
    !voided && (await sessionCancelledBy(session.id)) === payment.userId;
  const reason = ownCancel
    ? CLASS_SESSION_REFUND_REASON.OWN_CANCEL
    : !voided
      ? CLASS_SESSION_REFUND_REASON.HOST_CANCELLED
      : hostVoid
        ? CLASS_SESSION_REFUND_REASON.HOST_VOIDED
        : CLASS_SESSION_REFUND_REASON.VOIDED;
  // While a dispute's figure is awaited the unit waits whole on a marker the figure nets, never capped to nothing.
  if (await awaitsDisputeFigure(prisma, payment.id)) {
    try {
      await stampSessionRefundWaiting(payment, unitPaise, dedupeKey, reason);
    } catch (error) {
      // Another key returned the session between the read above and the stamp: nothing is owed.
      if ((error as { code?: string }).code !== "SESSION_ALREADY_REFUNDED")
        throw error;
    }
    return false;
  }
  const amountPaise = await capToBalance(payment, unitPaise);
  if (amountPaise <= 0) return false;
  return refundAndTell(session, payment, { amountPaise, dedupeKey, reason });
}

/** The session's unit owed on the payment, on the balance that leaves a figure-less dispute out; another door's marker holds it for a person. */
async function stampSessionRefundWaiting(
  payment: SeatPayment,
  unitPaise: number,
  dedupeKey: string,
  reason: string,
): Promise<void> {
  await withSerializableRetry(() =>
    prisma.$transaction(
      async (tx) => {
        const balance = await tx.payment.findUnique({
          where: { id: payment.id },
          select: REFUNDABLE_BALANCE_SELECT,
        });
        const amountPaise = Math.min(
          unitPaise,
          balance ? owedBalancePaise(payment.amountPaise, balance) : 0,
        );
        if (amountPaise <= 0) return;
        await stampOwedOrHeld(tx, {
          paymentId: payment.id,
          amountPaise,
          key: dedupeKey,
          reason,
        });
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    ),
  );
}

/** Who cancelled the session, from its cancel's history row; null for a void or an unattributed cancel. */
async function sessionCancelledBy(
  occurrenceId: string,
): Promise<string | null> {
  const row = await prisma.bookingStatusHistory.findFirst({
    where: {
      entity: "OCCURRENCE",
      entityId: occurrenceId,
      reason: HOST_CANCELLED_SESSION_REASON,
    },
    orderBy: { createdAt: "desc" },
    select: { actorUserId: true },
  });
  return row?.actorUserId ?? null;
}

/** The keyed refund plus its bell; null when the gateway must be retried. */
async function refundAndTell(
  session: CancelledSession,
  payment: SeatPayment,
  args: { amountPaise: number; dedupeKey: string; reason: string },
): Promise<boolean | null> {
  try {
    const refund = await refundBookingPayment({
      paymentId: payment.id,
      amountPaise: args.amountPaise,
      reason: args.reason,
      initiatedByUserId: null,
      dedupeKey: args.dedupeKey,
      keepSeat: true,
    });
    // A member who had not paid gets no money: their own notice names what they no longer owe.
    if (refund.rail === "GATEWAY" && refund.amountRefundedPaise <= 0)
      return true;
    const formattedAmount = formatNotificationMoney(
      refund.amountRefundedPaise,
      SETTLEMENT_CURRENCY,
    );
    const dashboardUrl = goHref("client", "appointments");
    // A refund still settling at the gateway has started; only a settled one is on its way.
    const returnedTo = REFUND_RETURNED_TO[refund.rail];
    const pending = refund.status === "PENDING";
    // A refund the host caused reaches the seat whatever their switches say.
    const hostCaused = refundNoticeKind(args.reason) !== null;
    const [staged, emailRows] = await Promise.all([
      stageBell(prisma, {
        workflowId: NOVU_WORKFLOWS.CLASS_SESSION_REFUNDED,
        recipients: [payment.userId],
        payload: {
          planTitle: planTitleOf(session),
          amount: formattedAmount,
          // The seat holder is always a learner.
          dashboardUrl,
          ...(pending ? { refundStarted: true } : {}),
          returnedTo,
        },
        dedupeKey: args.dedupeKey,
        ...(hostCaused ? { required: "CLASS_SESSION_REFUNDED" as const } : {}),
      }),
      stageAppointmentCancelledEmail(prisma, {
        appointmentId: session.appointmentId,
        userIds: [payment.userId],
        attendeeUserIds: [payment.userId],
        startsAt: session.startsAt,
        cancelledBy: "Familiarise",
        reason: args.reason,
        refundText: refundNoticeText(
          refund.amountRefundedPaise,
          SETTLEMENT_CURRENCY,
          pending,
          refund.rail,
        ),
        refundUserIds: [payment.userId],
        ...(hostCaused ? { requiredFor: [payment.userId] } : {}),
        dashboardUrl,
      }).catch((err) => {
        console.error(
          "[settle-cancelled-sessions] Failed to stage APPOINTMENT_CANCELLED email:",
          err,
        );
        return [];
      }),
    ]);
    await flushNotificationsAfter(
      {
        bells: [staged],
        emails: [{ rows: emailRows, emailType: "APPOINTMENT_CANCELLED" }],
      },
      "settle-cancelled-sessions.refund",
    );
    return true;
  } catch (error) {
    // Nothing left to give back, or a session another key already returned, is settled; anything else retries next tick.
    const code = (error as { code?: string }).code;
    if (
      code === "ALREADY_FULLY_REFUNDED" ||
      code === "SESSION_ALREADY_REFUNDED"
    )
      return false;
    runFailures.add("settle-cancelled-sessions-refund", error, {
      occurrenceId: session.id,
      paymentId: payment.id,
    });
    return null;
  }
}

const PLAN_END_SELECT = {
  id: true,
  planEndsAt: true,
  schedulingPeriodStartsAt: true,
  schedulingTimezone: true,
  mentorshipPlan: { select: { durationInMonths: true } },
  appointment: { select: { id: true } },
} satisfies Prisma.MentorshipSelect;

type EndedPlan = Prisma.MentorshipGetPayload<{
  select: typeof PLAN_END_SELECT;
}>;

/** What the settling commit re-reads under the lock; the cohort row is advisory. */
const PLAN_SETTLE_SELECT = {
  status: true,
  sessionsTotal: true,
  planEndsAt: true,
  schedulingPeriodStartsAt: true,
  schedulingTimezone: true,
  requestedBy: { select: { user: { select: { id: true, name: true } } } },
  mentorshipPlan: {
    select: {
      title: true,
      totalSessions: true,
      durationInMonths: true,
      expertProfile: {
        select: { user: { select: { id: true, name: true } } },
      },
    },
  },
  appointment: { select: { id: true, organizationId: true } },
} satisfies Prisma.MentorshipSelect;

/** Statuses whose own refund path already paid a void back. */
const PLAN_REFUNDED_STATUSES: AppointmentStatus[] = [
  AppointmentStatus.CANCELLED,
  AppointmentStatus.EXPIRED,
  AppointmentStatus.REJECTED,
];

/**
 * A final void on a cancelled, expired or rejected plan is settled without
 * money: that plan's cancel or expiry quote already paid it back, or the
 * verdict that made it final owed its share. One still waiting is left alone.
 */
async function settleVoidsOfEndedPlans(now: Date): Promise<number> {
  const { count } = await prisma.appointmentOccurrence.updateMany({
    where: voidOfRefundedPlanWhere(),
    data: { seatsSettledAt: now },
  });
  return count;
}

/**
 * A COMPLETED plan still holding an unsettled void was completed before plan
 * end could pay it: each settles once, refunding the undelivered share the
 * voids account for through the plan-end owed marker, then stamps them.
 */
async function settleVoidsOfCompletedPlans(
  now: Date,
  limit: number,
  result: SettleCancelledSessionsResult,
  outOfTime: () => boolean,
  signal: AbortSignal,
): Promise<void> {
  const plans = await prisma.mentorship.findMany({
    where: completedPlanWithVoidWhere(),
    orderBy: { id: "asc" },
    take: limit,
    select: { id: true, appointment: { select: { id: true } } },
  });
  const failedIds: string[] = [];
  let firstError: unknown;
  for (const plan of plans) {
    if (outOfTime()) {
      result.hasMore = true;
      break;
    }
    const appointmentId = plan.appointment?.id;
    if (!appointmentId) continue;
    try {
      await settleCompletedPlanVoids(
        plan.id,
        appointmentId,
        now,
        result,
        signal,
      );
    } catch (error) {
      result.errors += 1;
      firstError ??= error;
      failedIds.push(plan.id);
      console.error(
        `settle-cancelled-sessions: completed plan ${plan.id} failed:`,
        scrubStringValue(
          error instanceof Error ? error.message : String(error),
        ),
      );
    }
  }
  if (failedIds.length > 0) {
    reportSentryError(firstError, {
      subsystem: "bookings",
      op: "settle-cancelled-sessions.completed-plan-voids",
      fingerprint: ["settle-cancelled-sessions", "completed-plan-voids"],
      extra: { failed: failedIds.length, sample: failedIds.slice(0, 10) },
    });
  }
}

async function settleCompletedPlanVoids(
  planId: string,
  appointmentId: string,
  now: Date,
  result: SettleCancelledSessionsResult,
  signal: AbortSignal,
): Promise<void> {
  await withAppointmentLock(appointmentId, async () => {
    let committed: { markers: RefundOwedMarker[]; stamped: number };
    try {
      committed = await withSerializableRetry(() =>
        prisma.$transaction(
          async (tx) => {
            await lockBookingPayments(tx, appointmentId);
            const sub = await tx.mentorship.findUnique({
              where: { id: planId },
              select: {
                status: true,
                sessionsTotal: true,
                mentorshipPlan: { select: { totalSessions: true } },
              },
            });
            if (sub?.status !== AppointmentStatus.COMPLETED) {
              throw new PlanWaiting();
            }
            const rows = await tx.appointmentOccurrence.findMany({
              where: { appointmentId, isTentative: false, deletedAt: null },
              select: {
                completionStatus: true,
                seatsSettledAt: true,
                outcome: true,
                outcomeConfirmedAt: true,
              },
            });
            // A void whose verdict is unconfirmed waits for ops or the window-close pass.
            if (
              rows.some(
                (row) =>
                  row.completionStatus === OccurrenceCompletionStatus.VOIDED &&
                  row.seatsSettledAt === null &&
                  isNegativeMoneyOutcome(row.outcome) &&
                  row.outcomeConfirmedAt === null,
              )
            ) {
              throw new PlanWaiting();
            }
            const voids = rows.filter(
              (row) =>
                row.completionStatus === OccurrenceCompletionStatus.VOIDED &&
                row.seatsSettledAt === null,
            ).length;
            if (voids === 0) throw new PlanWaiting();
            const total = sessionsTotalOf(sub);
            const delivered = rows.filter(isCompletedOccurrence).length;
            // A void a delivered replacement already covered is owed nothing.
            const unused = Math.min(Math.max(0, total - delivered), voids);

            const { count: stamped } =
              await tx.appointmentOccurrence.updateMany({
                where: { appointmentId, ...UNSETTLED_VOID },
                data: { seatsSettledAt: now },
              });
            const markers = await settlePlanPayments(tx, {
              planId,
              appointmentId,
              unused,
              total,
              now,
            });
            return { markers, stamped };
          },
          { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
        ),
      );
    } catch (error) {
      if (error instanceof PlanWaiting || error instanceof PlanEndMarkerHeld) {
        return;
      }
      throw error;
    }
    result.stamped += committed.stamped;
    await driveMarkers(committed.markers, planId, result, signal);
  });
}

/** An unsettled void on a live row. */
const UNSETTLED_VOID = {
  completionStatus: OccurrenceCompletionStatus.VOIDED,
  seatsSettledAt: null,
  deletedAt: null,
} satisfies Prisma.AppointmentOccurrenceWhereInput;

// The run's cohort predicates, shared with the ticker's idle probe.
function voidOfRefundedPlanWhere() {
  return {
    completionStatus: OccurrenceCompletionStatus.VOIDED,
    seatsSettledAt: null,
    deletedAt: null,
    ...SETTLEABLE_VOID_VERDICT,
    appointment: {
      mentorship: { status: { in: PLAN_REFUNDED_STATUSES } },
    },
  } satisfies Prisma.AppointmentOccurrenceWhereInput;
}

function completedPlanWithVoidWhere() {
  return {
    status: AppointmentStatus.COMPLETED,
    appointment: {
      occurrences: { some: UNSETTLED_VOID, none: UNCONFIRMED_NEGATIVE_VOID },
    },
  } satisfies Prisma.MentorshipWhereInput;
}

const LIVE_PLAN = {
  deletedAt: null,
  status: { in: PLAN_LIVE_STATUSES },
  appointment: { isNot: null },
} satisfies Prisma.MentorshipWhereInput;

function storedEndPlanWhere(now: Date) {
  return {
    ...LIVE_PLAN,
    planEndsAt: { lte: now },
  } satisfies Prisma.MentorshipWhereInput;
}

/** Prefiltered by start; the run checks the derived end per plan. */
function derivedEndPlanWhere(now: Date) {
  return {
    ...LIVE_PLAN,
    planEndsAt: null,
    schedulingPeriodStartsAt: { lt: subMonths(now, 1) },
  } satisfies Prisma.MentorshipWhereInput;
}

export async function hasSettleCancelledSessionsWork(
  db: PrismaLike,
  now: Date,
  outOfTime: () => boolean,
): Promise<boolean> {
  if (outOfTime()) return true;
  const session = await db.appointmentOccurrence.findFirst({
    where: { OR: [dueWhere(now), voidOfRefundedPlanWhere()] },
    select: { id: true },
  });
  if (session) return true;
  if (outOfTime()) return true;
  const plan = await db.mentorship.findFirst({
    where: {
      OR: [
        completedPlanWithVoidWhere(),
        storedEndPlanWhere(now),
        derivedEndPlanWhere(now),
      ],
    },
    select: { id: true },
  });
  return plan !== null;
}

/** A payment already owes another door's refund; the plan waits behind it. */
class PlanEndMarkerHeld extends Error {
  constructor(paymentId: string) {
    super(`payment ${paymentId} already owes another refund`);
    this.name = "PlanEndMarkerHeld";
  }
}

const PLAN_PAGES_PER_RUN = 5;

/** A cohort's resume point: the order key and id of the last plan it handled. */
const planKeySchema = z.object({ at: z.coerce.date(), id: z.string() });
const planCursorSchema = z.object({
  stored: planKeySchema.nullable(),
  derived: planKeySchema.nullable(),
});
type PlanKey = z.infer<typeof planKeySchema>;
type PlanCursor = z.infer<typeof planCursorSchema>;

/** An unreadable checkpoint starts both cohorts over; settling is idempotent. */
export function parsePlanCursor(checkpoint: string | null): PlanCursor {
  const start = { stored: null, derived: null };
  if (!checkpoint) return start;
  try {
    const parsed = planCursorSchema.safeParse(JSON.parse(checkpoint));
    return parsed.success ? parsed.data : start;
  } catch {
    return start;
  }
}

/** Rows strictly after `key` in (`field`, id) order. */
function afterKey(
  field: "planEndsAt" | "schedulingPeriodStartsAt",
  key: PlanKey | null,
): Prisma.MentorshipWhereInput {
  if (!key) return {};
  const tie = { id: { gt: key.id } };
  return field === "planEndsAt"
    ? {
        OR: [{ planEndsAt: { gt: key.at } }, { planEndsAt: key.at, ...tie }],
      }
    : {
        OR: [
          { schedulingPeriodStartsAt: { gt: key.at } },
          { schedulingPeriodStartsAt: key.at, ...tie },
        ],
      };
}

/**
 * Live plans whose fixed end has passed, in two keyset cohorts: a stored end,
 * and no stored end (pre-reset), prefiltered by start with the derived end
 * checked here; nothing is written back to the row. Each cohort resumes after
 * the last plan the previous run handled and starts over once it reaches the
 * end, so every plan is reached however many ahead of it must wait.
 */
async function settleEndedPlans(
  now: Date,
  limit: number,
  result: SettleCancelledSessionsResult,
  outOfTime: () => boolean,
  signal: AbortSignal,
): Promise<void> {
  const failedIds: string[] = [];
  let firstError: unknown;
  const cursor = parsePlanCursor(result.checkpoint);

  /** Settles the plans in order; false when the deadline cut the page short. */
  const settlePage = async (
    plans: EndedPlan[],
    handled: (plan: EndedPlan) => void,
  ): Promise<boolean> => {
    for (const plan of plans) {
      if (outOfTime()) return false;
      result.plansScanned += 1;
      if (mentorshipIsOver(plan, now)) {
        try {
          if (!(await settleEndedPlan(plan, now, result, signal))) {
            result.plansWaiting += 1;
          }
        } catch (error) {
          result.errors += 1;
          firstError ??= error;
          failedIds.push(plan.id);
          console.error(
            `settle-cancelled-sessions: plan ${plan.id} failed:`,
            scrubStringValue(
              error instanceof Error ? error.message : String(error),
            ),
          );
        }
      }
      handled(plan);
    }
    return true;
  };

  /** One cohort's pass; returns where the next run resumes it. */
  const scanCohort = async (
    from: PlanKey | null,
    read: (after: PlanKey | null) => Promise<EndedPlan[]>,
    keyOf: (plan: EndedPlan) => PlanKey,
  ): Promise<PlanKey | null> => {
    let after = from;
    for (let page = 0; page < PLAN_PAGES_PER_RUN; page++) {
      if (outOfTime()) {
        result.hasMore = true;
        return after;
      }
      const plans = await read(after);
      // Nothing left past the cursor: start the cohort over in this run.
      if (plans.length === 0 && after && page === 0) {
        after = null;
        continue;
      }
      const whole = await settlePage(plans, (plan) => {
        after = keyOf(plan);
      });
      if (!whole) {
        result.hasMore = true;
        return after;
      }
      if (plans.length < limit) return null;
    }
    return after;
  };

  const stored = await scanCohort(
    cursor.stored,
    (after) =>
      prisma.mentorship.findMany({
        where: {
          ...storedEndPlanWhere(now),
          ...afterKey("planEndsAt", after),
        },
        orderBy: [{ planEndsAt: "asc" }, { id: "asc" }],
        take: limit,
        select: PLAN_END_SELECT,
      }),
    // The cohort's WHERE guarantees a stored end.
    (plan) => ({ at: plan.planEndsAt ?? now, id: plan.id }),
  );
  const derived = await scanCohort(
    cursor.derived,
    (after) =>
      prisma.mentorship.findMany({
        where: {
          ...derivedEndPlanWhere(now),
          ...afterKey("schedulingPeriodStartsAt", after),
        },
        orderBy: [{ schedulingPeriodStartsAt: "asc" }, { id: "asc" }],
        take: limit,
        select: PLAN_END_SELECT,
      }),
    (plan) => ({ at: plan.schedulingPeriodStartsAt, id: plan.id }),
  );
  result.checkpoint =
    stored || derived ? JSON.stringify({ stored, derived }) : null;

  if (failedIds.length > 0) {
    reportSentryError(firstError, {
      subsystem: "bookings",
      op: "settle-cancelled-sessions.plan-end",
      fingerprint: ["settle-cancelled-sessions", "plan-end"],
      extra: { failed: failedIds.length, sample: failedIds.slice(0, 10) },
    });
  }
}

/** The learner whose plan waits at its end for a session's result hears so, once per plan. */
async function tellPlanInReview(
  planId: string,
  sub: Prisma.MentorshipGetPayload<{ select: typeof PLAN_SETTLE_SELECT }>,
): Promise<void> {
  if (!sub.appointment) return;
  await tellPlanLearner({
    key: `plan-end-review:${planId}`,
    learnerUserId: sub.requestedBy.user.id,
    appointmentId: sub.appointment.id,
    organizationId: sub.appointment.organizationId,
    notice: planInReviewNotice(sub.mentorshipPlan.title),
  });
}

/**
 * Settles ONE ended plan under its appointment lock. One commit re-reads the
 * plan, completes it by CAS on the status and end it read, marks its voids
 * settled, stamps the earnings holds, the pro-rata owed refund and both
 * parties' bell; the refund is driven after. False when the plan must wait.
 */
async function settleEndedPlan(
  plan: EndedPlan,
  now: Date,
  result: SettleCancelledSessionsResult,
  signal: AbortSignal,
): Promise<boolean> {
  const appointmentId = plan.appointment?.id;
  if (!appointmentId) return false;
  return withAppointmentLock(appointmentId, async () => {
    let committed: { markers: RefundOwedMarker[]; bell: StagedTrigger | null };
    try {
      committed = await withSerializableRetry(() =>
        prisma.$transaction(
          async (tx) => {
            await lockBookingPayments(tx, appointmentId);
            const sub = await tx.mentorship.findUnique({
              where: { id: plan.id },
              select: PLAN_SETTLE_SELECT,
            });
            if (
              !sub ||
              !PLAN_LIVE_STATUSES.includes(sub.status) ||
              !mentorshipIsOver(sub, now)
            ) {
              throw new PlanWaiting();
            }
            // A session still SCHEDULED or parked for ops could yet count as
            // delivered, a void whose verdict is unconfirmed could yet be overturned,
            // and an open reschedule could still place one.
            const undecided = await tx.appointmentOccurrence.count({
              where: {
                appointmentId,
                isTentative: false,
                OR: [
                  {
                    completionStatus: OccurrenceCompletionStatus.SCHEDULED,
                    deletedAt: null,
                  },
                  AWAITING_HUMAN,
                  UNCONFIRMED_NEGATIVE_VOID,
                ],
              },
            });
            if (undecided > 0) {
              const inReview = await tx.appointmentOccurrence.count({
                where: {
                  appointmentId,
                  isTentative: false,
                  OR: [AWAITING_HUMAN, UNCONFIRMED_NEGATIVE_VOID],
                },
              });
              throw new PlanWaiting(inReview > 0 ? sub : null);
            }
            const openReschedule = await tx.rescheduleRequest.findFirst({
              where: { openForAppointmentId: appointmentId },
              select: { id: true },
            });
            if (openReschedule) throw new PlanWaiting();
            // A frozen plan does not reach its end: the dispute's verdict
            // either moves the end out or ends it here on a later run.
            if (await bookingIsFrozen(tx, { appointmentId })) {
              throw new PlanWaiting();
            }
            // An approved session-count remedy whose refund is not live yet
            // would be paid again by this share; ops retries or voids it first.
            const unsentRemedy =
              await tx.supportFinancialRecommendation.findFirst({
                where: {
                  payment: { appointmentId },
                  isApproved: true,
                  voidedAt: null,
                  sessionsRemoved: { not: null },
                  OR: [
                    { refundId: null },
                    { refund: { status: { in: ["FAILED", "CANCELLED"] } } },
                  ],
                },
                select: { id: true },
              });
            if (unsentRemedy) throw new PlanWaiting();

            const rows = await tx.appointmentOccurrence.findMany({
              where: { appointmentId, isTentative: false, deletedAt: null },
              select: { completionStatus: true },
            });
            const total = sessionsTotalOf(sub);
            const delivered = rows.filter(isCompletedOccurrence).length;
            const unused = total > 0 ? Math.max(0, total - delivered) : 0;

            await transitionMentorshipRequest(tx, {
              where: { id: plan.id, planEndsAt: sub.planEndsAt },
              to: AppointmentStatus.COMPLETED,
              fromIn: [sub.status],
              reason: PLAN_ENDED_HISTORY_REASON,
            });
            await tx.appointmentOccurrence.updateMany({
              where: {
                appointmentId,
                completionStatus: OccurrenceCompletionStatus.VOIDED,
                seatsSettledAt: null,
                deletedAt: null,
              },
              data: { seatsSettledAt: now },
            });

            const markers = await settlePlanPayments(tx, {
              planId: plan.id,
              appointmentId,
              unused,
              total,
              now,
            });
            const bell = await stagePlanEndedBell(tx, plan.id, sub);
            return { markers, bell };
          },
          { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
        ),
      );
    } catch (error) {
      if (error instanceof PlanWaiting && error.inReview) {
        await tellPlanInReview(plan.id, error.inReview);
      }
      // Another writer moved the plan, or it must wait; neither is a fault.
      if (
        error instanceof PlanWaiting ||
        error instanceof PlanEndMarkerHeld ||
        error instanceof IllegalTransitionError
      ) {
        return false;
      }
      throw error;
    }
    await flushNotificationsAfter(
      { bells: [committed.bell] },
      "settle-cancelled-sessions.plan-end",
    );
    await driveMarkers(committed.markers, plan.id, result, signal);
    return true;
  });
}

/**
 * On the settling commit: what each SUCCEEDED payment of the plan owes for
 * `unused` of `total` sessions, stamped as its owed marker, with its earnings
 * holds stamped. A credit seat that delivered some sessions goes to a human.
 * Throws `PlanEndMarkerHeld` when another door's marker owns a payment, so the
 * whole commit waits.
 */
async function settlePlanPayments(
  tx: Tx,
  args: {
    planId: string;
    appointmentId: string;
    unused: number;
    total: number;
    now: Date;
  },
): Promise<RefundOwedMarker[]> {
  // A wholly credit-funded plan (amount 0) settles too: its value is the
  // referral credit the buyer spent.
  const payments = await tx.payment.findMany({
    where: {
      appointmentId: args.appointmentId,
      paymentStatus: "SUCCEEDED",
      deletedAt: null,
    },
    select: {
      id: true,
      organizationId: true,
      amountPaise: true,
      paymentIntent: true,
      goodwillCoveredPaise: true,
      refunds: { select: { amountPaise: true, status: true, purpose: true } },
      disputes: REFUNDABLE_BALANCE_SELECT.disputes,
    },
  });
  const markers: RefundOwedMarker[] = [];
  for (const payment of payments) {
    const pricing = await planPricing(tx, payment);
    const price = {
      salePaise: pricing.salePaise,
      adjustPaise: (await pricing.atClose()).adjustPaise,
    };
    const settlement = planEndSettlement(
      args.planId,
      payment,
      args.unused,
      args.total,
      price,
    );
    // A plan with no referral credit still consumed (a 100% discount, or
    // credit already returned) has nothing for a human to return.
    const review =
      settlement?.review === true &&
      (await creditStillUsedPaise(tx, payment.id)) > 0;
    if (review) {
      // The credits rail restores whole or not at all, so a plan that
      // delivered some sessions returns the rest by hand; its tranches stay
      // unheld until ops returns the credit or closes the return, either of
      // which stamps them.
      await recordSystemEvent({
        db: tx,
        strict: true,
        category: "BOOKING",
        severity: "WARN",
        message: `Credit seat ${payment.id} needs a partial credit return`,
        context: {
          paymentId: payment.id,
          mentorshipId: args.planId,
          sessionsTotal: args.total,
          sessionsUnused: args.unused,
        },
        correlationId: `partial-credit:${payment.id}`,
      });
      continue;
    }
    const marker = settlement && !settlement.review ? settlement.marker : null;
    await coverWithGoodwill(tx, {
      paymentId: payment.id,
      owedPaise: undeliveredDuePaise(payment, args.unused, args.total, price),
      sendsPaise: marker?.amountPaise ?? 0,
      goodwillPaise: goodwillRoomPaise(payment),
      key: planEndRefundKey(args.planId, payment.id),
      reason: PLAN_END_REFUND_REASON,
    });
    await stampTranchesOnCancel(tx, { paymentId: payment.id, now: args.now });
    if (!marker) continue;
    if (!(await stampRefundOwed(tx, marker))) {
      throw new PlanEndMarkerHeld(payment.id);
    }
    markers.push(marker);
  }
  // With a refund owed, its own cascade does this after returning its share.
  if (markers.length === 0)
    await settleCloseWithoutRefund(tx, args.appointmentId);
  return markers;
}

/** Drives each committed marker; a failure, or a marker left once the lease is lost, stays for the retry sweep. */
async function driveMarkers(
  markers: RefundOwedMarker[],
  mentorshipId: string,
  result: SettleCancelledSessionsResult,
  signal: AbortSignal,
): Promise<void> {
  for (const marker of markers) {
    if (signal.aborted) return;
    const outcome = await driveRefundOwed(marker);
    if (outcome.kind === "refunded" || outcome.kind === "replayed") {
      result.refunded += 1;
    } else if (outcome.kind === "failed") {
      // The marker stays; the retry-auto-refunds sweep re-drives it.
      runFailures.add("settle-cancelled-sessions-plan-end", outcome.error, {
        mentorshipId,
        paymentId: marker.paymentId,
      });
    }
  }
}

/** Both parties hear that the plan ended, once per plan. */
async function stagePlanEndedBell(
  tx: Parameters<typeof stageBell>[0],
  mentorshipId: string,
  sub: Prisma.MentorshipGetPayload<{ select: typeof PLAN_SETTLE_SELECT }>,
): Promise<StagedTrigger | null> {
  const expert = sub.mentorshipPlan.expertProfile.user;
  const learner = sub.requestedBy.user;
  const organizationId = sub.appointment?.organizationId ?? null;
  return stageBell(tx, {
    workflowId: NOVU_WORKFLOWS.APPOINTMENT_COMPLETED,
    recipients: [learner.id, expert.id],
    payload: {
      ...notificationScope(organizationId),
      appointmentId: sub.appointment?.id,
      appointmentType: "mentorship",
      expertName: expert.name ?? "Expert",
      learnerName: learner.name ?? "Client",
      planTitle: sub.mentorshipPlan.title,
      dashboardUrl: notificationHref(organizationId, "appointments"),
    },
    dedupeKey: `plan-end:${mentorshipId}`,
  });
}

class PlanWaiting extends Error {
  /** `inReview` is the plan as read, when a session's result is what it waits for. */
  constructor(
    readonly inReview: Prisma.MentorshipGetPayload<{
      select: typeof PLAN_SETTLE_SELECT;
    }> | null = null,
  ) {
    super("plan has an undecided session");
    this.name = "PlanWaiting";
  }
}

/**
 * What an ended plan owes one payment. A wholly credit-funded payment restores
 * its credit in full (no amount: the credits rail's only shape) when nothing
 * was delivered, and goes to a human when some was; money is pro-rata.
 */
export function planEndSettlement(
  mentorshipId: string,
  payment: Parameters<typeof planEndMarker>[1] & { paymentIntent: string },
  unused: number,
  total: number,
  price?: Parameters<typeof undeliveredDuePaise>[3],
): { marker: RefundOwedMarker; review?: never } | { review: true } | null {
  if (unused <= 0 || total <= 0) return null;
  if (payment.amountPaise === 0 && isFreeCreditIntent(payment.paymentIntent)) {
    if (unused < total) return { review: true };
    return {
      marker: {
        paymentId: payment.id,
        amountPaise: null,
        key: planEndRefundKey(mentorshipId, payment.id),
        reason: PLAN_END_REFUND_REASON,
      },
    };
  }
  const marker = planEndMarker(mentorshipId, payment, unused, total, price);
  return marker ? { marker } : null;
}

type PlanEndPayment = {
  id: string;
  amountPaise: number;
  goodwillCoveredPaise: number;
  refunds: {
    amountPaise: number;
    status: string;
    purpose: RefundPurpose | null;
  }[];
  disputes: {
    amountPaise: number;
    status: string;
    deductedAmountPaise: number | null;
  }[];
};

/** The refund an ended plan stamps: what it owes, up to the balance. */
export function planEndMarker(
  mentorshipId: string,
  payment: PlanEndPayment,
  unused: number,
  total: number,
  price?: Parameters<typeof undeliveredDuePaise>[3],
): RefundOwedMarker | null {
  const amountPaise = Math.min(
    undeliveredDuePaise(payment, unused, total, price),
    owedBalancePaise(payment.amountPaise, payment),
  );
  if (amountPaise <= 0) return null;
  return {
    paymentId: payment.id,
    amountPaise,
    key: planEndRefundKey(mentorshipId, payment.id),
    reason: PLAN_END_REFUND_REASON,
  };
}
