/**
 * #830 — orphaned-confirmation re-drive.
 *
 * A crash (or a blocked #827 conflict) between payment capture and slot
 * confirmation leaves a SUCCEEDED payment whose slots are still
 * isTentative=true: the buyer paid, holds no confirmed booking, and the
 * tentative rows block rebooking of those times. Nothing re-drove these —
 * reconcile-payment-status only logged "may need manual appointment
 * creation".
 *
 * This sweep finds that orphan class and re-runs confirmExistingAppointment
 * under the same Serializable + retry discipline as the webhook path. The
 * #827 first-confirmed-wins recheck inside it stays in force and its refusal is
 * final, as at capture: a booking never confirmed or sold is released (a trial
 * CANCELLED) and its payment marked for retry-auto-refunds in the same commit.
 */
import prisma, { type PrismaLike, type Tx } from "@/lib/prisma";
import {
  PaymentStatus,
  Prisma,
  RefundStatus,
  TrialStatus,
} from "@prisma/client";
import {
  cleanupFailedPaymentAppointment,
  confirmExistingAppointment,
  scheduleTrialAtCapture,
} from "@/lib/payments/webhooks/handlers";
import { liveOccurrenceWhere } from "@/lib/appointments/occurrences";
import { withSerializableRetry } from "@/lib/db/serializable-retry";
import { withCronLock } from "@/lib/cron/with-cron-lock";
import { refundBookingPayment } from "@/lib/payments/operations/booking-refund";
import {
  isFreeCreditIntent,
  isInternalFundedIntent,
} from "@/lib/payments/funding-rail";
import { RefundValidationError } from "@/lib/payments/operations/refund";
import {
  autoRefundPendingDescription,
  DOUBLE_BOOKING_BLOCKED_NOTE,
  notSettledElsewhereWhere,
  unreturnedCaptureWhere,
} from "@/lib/payments/webhooks/auto-refund-marker";
import { agreedTrialPricePaise } from "@/lib/booking/sold-terms";
import { postUnappliedReceipt } from "@/lib/payments/ledger/unapplied-receipts";
import { flushNotificationsAfter } from "@/lib/novu/stage-then-attempt";
import { DISPUTE_INACTIVE_FOR_GATING } from "@/lib/payments/dispute-status";
import { claimAndNotifyOnce } from "@/lib/cron/cas-notice";
import { recordSystemEvent } from "@/lib/enterprise/system-events";
import { reportSentryMessage } from "@/lib/observability/report";
import { reportStandingFinding } from "@/lib/observability/standing-finding";

export interface OrphanedConfirmationResult {
  success: boolean;
  scanned: number;
  confirmed: number;
  stillBlocked: number;
}

const DEFAULT_CONFIRMATION_GRACE_MINUTES = 15;

/** A SUCCEEDED payment whose appointment still holds a live tentative slot. */
function orphanedConfirmationWhere(
  updatedBefore: Date,
): Prisma.PaymentWhereInput {
  return {
    paymentStatus: "SUCCEEDED",
    updatedAt: { lt: updatedBefore },
    appointmentId: { not: null },
    // A capture on its way back to the payer is never turned into a booking.
    AND: [notSettledElsewhereWhere],
    // A rescheduled-away row keeps isTentative and would be re-driven every
    // tick; only a live hold is an orphan.
    appointment: {
      occurrences: { some: { isTentative: true, ...liveOccurrenceWhere } },
    },
  };
}

async function hasBookingSale(tx: Tx, paymentId: string): Promise<boolean> {
  const sale = await tx.ledgerTransaction.findFirst({
    where: { paymentId, kind: "BOOKING" },
    select: { id: true },
  });
  return sale !== null;
}

/** True when no session of this booking was ever confirmed and no sale journalled. */
async function neverBooked(
  tx: Tx,
  paymentId: string,
  appointmentId: string,
): Promise<boolean> {
  const confirmed = await tx.appointmentOccurrence.findFirst({
    where: { appointmentId, isTentative: false },
    select: { id: true },
  });
  return confirmed === null && !(await hasBookingSale(tx, paymentId));
}

/**
 * Parks the cash of a capture that never became a sale, so its refund returns
 * that cash and reverses no revenue. A payment already journalled as a booking,
 * or funded without the gateway, has nothing to park.
 */
async function parkUnbookedCapture(tx: Tx, paymentId: string): Promise<void> {
  const payment = await tx.payment.findUniqueOrThrow({
    where: { id: paymentId },
    select: { amountPaise: true, paymentIntent: true },
  });
  if (
    isInternalFundedIntent(payment.paymentIntent) ||
    isFreeCreditIntent(payment.paymentIntent)
  ) {
    return;
  }
  if (await hasBookingSale(tx, paymentId)) return;
  await postUnappliedReceipt(tx, {
    paymentId,
    capturedPaise: payment.amountPaise,
  });
}

/**
 * Re-runs one confirmation, moving an unpaid trial to SCHEDULED with it. True
 * when it refused the booking: the same commit released it and marked its
 * payment for the auto-refund sweep.
 */
async function redriveConfirmation(
  payment: { id: string; userId: string },
  appointmentId: string,
  opts?: { holdExpired: boolean },
): Promise<boolean> {
  const { trialClosed, released } = await withSerializableRetry(() =>
    prisma.$transaction(
      async (tx) => {
        const now = new Date();
        const trial = await tx.trial.findUnique({
          where: { appointmentId },
          select: { id: true, status: true, paymentDueAt: true },
        });
        const unpaidTrial =
          trial?.status === TrialStatus.AWAITING_PAYMENT ? trial : null;
        const result = await confirmExistingAppointment(
          tx,
          appointmentId,
          payment.userId,
          {
            now,
            // A lapsed trial's time is on sale again, so it yields to a live hold.
            holdExpired:
              opts?.holdExpired === true ||
              (!!unpaidTrial?.paymentDueAt && unpaidTrial.paymentDueAt < now),
          },
        );
        const booked =
          !result.capturedAfterTerminal && !result.doubleBookingBlocked;
        if (unpaidTrial && booked) {
          await scheduleTrialAtCapture(tx, {
            trialId: unpaidTrial.id,
            appointmentId,
            paymentId: payment.id,
          });
        }
        const refused =
          result.trialClosed !== undefined ||
          (result.doubleBookingBlocked === true &&
            (await neverBooked(tx, payment.id, appointmentId)));
        let released = false;
        if (refused) {
          const marked = await tx.payment.updateMany({
            where: {
              id: payment.id,
              paymentStatus: PaymentStatus.SUCCEEDED,
              AND: [notSettledElsewhereWhere, unreturnedCaptureWhere],
            },
            data: {
              description: autoRefundPendingDescription(
                result.sessionStarted
                  ? "capture landed after the session started"
                  : DOUBLE_BOOKING_BLOCKED_NOTE,
              ),
            },
          });
          if (marked.count === 1) {
            await parkUnbookedCapture(tx, payment.id);
            // The hold dies with the marker, so no later run confirms it mid-refund.
            if (!result.trialClosed) {
              await cleanupFailedPaymentAppointment(tx, appointmentId);
              released = true;
            }
          }
        }
        return { trialClosed: result.trialClosed, released };
      },
      {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        maxWait: 10_000,
        timeout: 15_000,
      },
    ),
  );
  if (trialClosed?.notice) {
    await flushNotificationsAfter(
      trialClosed.notice,
      "orphaned-confirmations.trial-cancelled",
    );
  }
  return trialClosed !== undefined || released;
}

/** True when a captured payment still waits for its confirmation. */
export async function hasOrphanedConfirmationWork(
  db: PrismaLike,
  now: Date,
  outOfTime: () => boolean,
): Promise<boolean> {
  const t = now.getTime();
  if (outOfTime()) return true;
  const payment = await db.payment.findFirst({
    where: orphanedConfirmationWhere(
      new Date(t - DEFAULT_CONFIRMATION_GRACE_MINUTES * 60_000),
    ),
    select: { id: true },
  });
  return payment !== null;
}

// #476 — fail-closed: re-driving a confirmation twice is guarded by the
// idempotent slot flip, but the entry must not run unlocked regardless.
export async function reconcileOrphanedConfirmations(
  opts: { graceMinutes?: number; limit?: number } = {},
): Promise<OrphanedConfirmationResult> {
  return withCronLock(
    "reconcile-orphaned-confirmations",
    { failMode: "closed" },
    ({ signal }) => reconcileOrphanedConfirmationsUnlocked(opts, signal),
  );
}

async function reconcileOrphanedConfirmationsUnlocked(
  opts: { graceMinutes?: number; limit?: number },
  signal: AbortSignal,
): Promise<OrphanedConfirmationResult> {
  const graceMinutes = opts.graceMinutes ?? DEFAULT_CONFIRMATION_GRACE_MINUTES;
  const limit = opts.limit ?? 200;
  const cutoff = new Date(Date.now() - graceMinutes * 60_000);

  const orphans = await prisma.payment.findMany({
    where: orphanedConfirmationWhere(cutoff),
    select: {
      id: true,
      appointmentId: true,
      userId: true,
      expiresAt: true,
      capturedAt: true,
    },
    take: limit,
  });

  let confirmed = 0;
  let stillBlocked = 0;
  for (const orphan of orphans) {
    if (signal.aborted) break;
    try {
      const refused = await redriveConfirmation(orphan, orphan.appointmentId!, {
        // A capture that landed after its hold lapsed yields to a live foreign
        // hold on re-drive too.
        holdExpired:
          orphan.expiresAt !== null &&
          orphan.capturedAt !== null &&
          orphan.capturedAt > orphan.expiresAt,
      });
      if (refused) {
        stillBlocked += 1;
        continue;
      }
      // Live holds only: the tentative sweeps release by status now, so a
      // released row keeps isTentative and an unfiltered count would report a
      // successful re-drive as still blocked.
      const remaining = await prisma.appointmentOccurrence.count({
        where: {
          appointmentId: orphan.appointmentId!,
          isTentative: true,
          ...liveOccurrenceWhere,
        },
      });
      if (remaining === 0) {
        confirmed += 1;
        console.log(
          `✅ Re-drove confirmation for appointment ${orphan.appointmentId} (payment ${orphan.id})`,
        );
      } else {
        // Refused, but already sold, returned or disputed: left to an operator.
        stillBlocked += 1;
        console.log(
          `⛔ Appointment ${orphan.appointmentId} still blocked by the double-booking guard — left to an operator`,
        );
      }
    } catch (err) {
      stillBlocked += 1;
      console.error(
        `❌ Re-drive failed for appointment ${orphan.appointmentId}:`,
        err,
      );
    }
  }

  console.log(
    `🩹 Orphaned confirmations: scanned=${orphans.length} confirmed=${confirmed} stillBlocked=${stillBlocked}`,
  );
  return {
    success: true,
    scanned: orphans.length,
    confirmed,
    stillBlocked,
  };
}

export interface OrphanedPaymentHealResult {
  success: boolean;
  scanned: number;
  linked: number;
  /** Bookings the re-check refused: released, their payments marked for refund. */
  refused: number;
  refunded: number;
  escrowed: number;
  nonGatewaySkipped: number;
  topupSkipped: number;
  stillFailing: number;
  timestamp: string;
}

const ORPHAN_PAYMENT_GRACE_MINUTES = 60;
const ORPHAN_PAYMENT_WINDOW_DAYS = 7;

type OrphanPaymentRow = {
  id: string;
  /** The list price, before GST. */
  originalAmountPaise: number;
  paymentIntent: string;
  userId: string;
  createdAt: Date;
};

function hasUnrefundedBalance(payment: {
  amountPaise?: number;
  refunds?: ReadonlyArray<{ amountPaise?: number; amount?: number }>;
}): boolean {
  if (!Array.isArray(payment.refunds) || payment.refunds.length === 0) {
    return true;
  }
  if (typeof payment.amountPaise !== "number") {
    return false;
  }
  const refundedSum = payment.refunds.reduce(
    (sum: number, r) => sum + Number(r.amountPaise ?? r.amount ?? 0),
    0,
  );
  return refundedSum < payment.amountPaise;
}

function orphanPaymentWhere(graceCutoff: Date, windowCutoff: Date) {
  return {
    paymentStatus: PaymentStatus.SUCCEEDED,
    appointmentId: null,
    deletedAt: null,
    parentPaymentId: null,
    NOT: { paymentIntent: { startsWith: "overage:" } },
    AND: [notSettledElsewhereWhere],
    createdAt: { gte: windowCutoff, lt: graceCutoff },
    refunds: {
      none: { status: RefundStatus.PENDING },
    },
    disputes: {
      none: { status: { notIn: DISPUTE_INACTIVE_FOR_GATING } },
    },
  } satisfies Prisma.PaymentWhereInput;
}

/** An orphan past the heal window, escrowed for an operator. */
function staleOrphanPaymentWhere(windowCutoff: Date) {
  return {
    paymentStatus: PaymentStatus.SUCCEEDED,
    appointmentId: null,
    deletedAt: null,
    parentPaymentId: null,
    NOT: { paymentIntent: { startsWith: "overage:" } },
    AND: [notSettledElsewhereWhere],
    createdAt: { lt: windowCutoff },
    refunds: {
      none: {
        status: RefundStatus.PENDING,
      },
    },
    disputes: {
      none: { status: { notIn: DISPUTE_INACTIVE_FOR_GATING } },
    },
  } satisfies Prisma.PaymentWhereInput;
}

/**
 * True when the heal arm or the escrow arm has a candidate. An already-escrowed
 * row stays in the escrow arm, so this is a superset of the run's writes.
 */
export async function hasOrphanedPaymentWork(
  db: PrismaLike,
  now: Date,
  outOfTime: () => boolean,
): Promise<boolean> {
  const t = now.getTime();
  const windowCutoff = new Date(
    t - ORPHAN_PAYMENT_WINDOW_DAYS * 24 * 3_600_000,
  );
  if (outOfTime()) return true;
  const row = await db.payment.findFirst({
    where: {
      OR: [
        orphanPaymentWhere(
          new Date(t - ORPHAN_PAYMENT_GRACE_MINUTES * 60_000),
          windowCutoff,
        ),
        staleOrphanPaymentWhere(windowCutoff),
      ],
    },
    select: { id: true },
  });
  return row !== null;
}

// Fail-closed: this sweep refunds, so concurrent runs must collapse to one.
export async function reconcileOrphanedPayments(
  opts: { graceMinutes?: number; limit?: number } = {},
): Promise<OrphanedPaymentHealResult> {
  return withCronLock(
    "reconcile-orphaned-payments",
    { failMode: "closed" },
    ({ signal }) => reconcileOrphanedPaymentsUnlocked(opts, signal),
  );
}

async function reconcileOrphanedPaymentsUnlocked(
  opts: { graceMinutes?: number; limit?: number },
  signal: AbortSignal,
): Promise<OrphanedPaymentHealResult> {
  const graceMinutes = opts.graceMinutes ?? ORPHAN_PAYMENT_GRACE_MINUTES;
  const limit = opts.limit ?? 200;
  const now = Date.now();
  const graceCutoff = new Date(now - graceMinutes * 60_000);
  const windowCutoff = new Date(
    now - ORPHAN_PAYMENT_WINDOW_DAYS * 24 * 3_600_000,
  );
  const result: OrphanedPaymentHealResult = {
    success: true,
    scanned: 0,
    linked: 0,
    refused: 0,
    refunded: 0,
    escrowed: 0,
    nonGatewaySkipped: 0,
    topupSkipped: 0,
    stillFailing: 0,
    timestamp: new Date(now).toISOString(),
  };

  const rawOrphans = await prisma.payment.findMany({
    where: orphanPaymentWhere(graceCutoff, windowCutoff),
    orderBy: { createdAt: "asc" },
    take: limit,
    select: {
      id: true,
      amountPaise: true,
      originalAmountPaise: true,
      paymentIntent: true,
      userId: true,
      createdAt: true,
      refunds: {
        where: { status: RefundStatus.SUCCEEDED },
        select: { amountPaise: true },
      },
    },
  });
  const orphans = rawOrphans.filter(hasUnrefundedBalance);
  result.scanned = orphans.length;

  const failedIds: string[] = [];
  for (const payment of orphans) {
    if (signal.aborted) break;
    try {
      await healOneOrphan(payment, result);
    } catch (err) {
      result.stillFailing += 1;
      failedIds.push(payment.id);
      console.error(`orphan heal failed for payment ${payment.id}:`, err);
    }
  }

  const rawStale = await prisma.payment.findMany({
    where: staleOrphanPaymentWhere(windowCutoff),
    orderBy: { createdAt: "asc" },
    take: limit,
    select: {
      id: true,
      amountPaise: true,
      originalAmountPaise: true,
      paymentIntent: true,
      userId: true,
      createdAt: true,
      refunds: {
        where: { status: RefundStatus.SUCCEEDED },
        select: { amountPaise: true },
      },
    },
  });
  const stale = rawStale.filter(hasUnrefundedBalance);
  for (const payment of stale) {
    if (signal.aborted) break;
    try {
      if (await escrowOneOrphan(payment)) result.escrowed += 1;
    } catch (err) {
      result.stillFailing += 1;
      failedIds.push(payment.id);
      console.error(`orphan escrow failed for payment ${payment.id}:`, err);
    }
  }

  // One event per run, never per row. Heal counts are one-off facts; only the
  // still-failing ids are a standing finding, reported once per new id set.
  const healed = result.linked + result.refunded + result.escrowed;
  const orphanExtra = {
    scanned: result.scanned,
    linked: result.linked,
    refused: result.refused,
    refunded: result.refunded,
    escrowed: result.escrowed,
    nonGatewaySkipped: result.nonGatewaySkipped,
    topupSkipped: result.topupSkipped,
    stillFailing: result.stillFailing,
    sample: failedIds.slice(0, 10),
  };
  if (healed > 0) {
    reportSentryMessage(
      `orphaned-payments: healed ${result.linked} linked, ${result.refunded} refunded, ${result.escrowed} escrowed`,
      {
        subsystem: "payments",
        op: "reconcile-orphaned-payments",
        fingerprint: ["orphaned-payments-healed"],
        extra: orphanExtra,
      },
    );
  }
  if (result.stillFailing > 0) {
    const message = `orphaned-payments: ${result.stillFailing} still failing to heal`;
    await reportStandingFinding(
      {
        key: "reconcile-orphaned-confirmations:still-failing",
        ids: failedIds,
        message,
      },
      () =>
        reportSentryMessage(message, {
          subsystem: "payments",
          op: "reconcile-orphaned-payments",
          fingerprint: ["orphaned-payments-still-failing"],
          extra: orphanExtra,
        }),
    );
  }

  result.success = result.stillFailing === 0;
  console.log(
    `orphan payments: scanned=${result.scanned} linked=${result.linked} ` +
      `refused=${result.refused} ` +
      `refunded=${result.refunded} escrowed=${result.escrowed} ` +
      `nonGateway=${result.nonGatewaySkipped} topup=${result.topupSkipped} ` +
      `failing=${result.stillFailing}`,
  );
  return result;
}

async function healOneOrphan(
  payment: OrphanPaymentRow,
  result: OrphanedPaymentHealResult,
): Promise<void> {
  // Wallet top-ups live in their own table; a matching order id means this
  // row belongs to that reconciler, not this one.
  const topup = await prisma.walletTopUp.findUnique({
    where: { gatewayOrderId: payment.paymentIntent },
    select: { id: true },
  });
  if (topup) {
    result.topupSkipped += 1;
    return;
  }

  const candidates = await prisma.appointment.findMany({
    where: {
      deletedAt: null,
      participants: { some: { userId: payment.userId } },
      occurrences: { some: { isTentative: true, ...liveOccurrenceWhere } },
      payments: { none: { paymentStatus: PaymentStatus.SUCCEEDED } },
    },
    select: {
      id: true,
      trial: {
        select: {
          agreedPricePaise: true,
          mentorshipPlan: { select: { trialPricePaise: true } },
          learnerProfile: { select: { userId: true } },
        },
      },
    },
    take: 2,
  });
  if (candidates.length === 1) {
    const { id: appointmentId, trial } = candidates[0];
    // Linking marks a trial paid, so only its learner's payment at its own price
    // may. Any other stays unlinked until the escrow arm hands it to an operator.
    if (
      trial &&
      (trial.learnerProfile.userId !== payment.userId ||
        agreedTrialPricePaise(trial) !== payment.originalAmountPaise)
    ) {
      return;
    }
    let refused = false;
    const won = await claimAndNotifyOnce({
      claim: () =>
        prisma.payment.updateMany({
          where: {
            id: payment.id,
            paymentStatus: PaymentStatus.SUCCEEDED,
            appointmentId: null,
          },
          data: { appointmentId },
        }),
      notify: async () => {
        refused = await redriveConfirmation(payment, appointmentId);
      },
    });
    // A lost claim means another runner linked it; never fall through to a
    // refund on a row we did not win.
    if (won && refused) result.refused += 1;
    else if (won) result.linked += 1;
    return;
  }
  if (candidates.length > 1) return;

  // Synthetic intents carry no gateway money; count and leave for the
  // owning rail instead of calling the gateway.
  if (
    isInternalFundedIntent(payment.paymentIntent) ||
    isFreeCreditIntent(payment.paymentIntent)
  ) {
    result.nonGatewaySkipped += 1;
    return;
  }

  const dedupeKey = `orphan-auto:${payment.id}`;
  const won = await claimAndNotifyOnce({
    claim: () =>
      prisma.payment.updateMany({
        where: {
          id: payment.id,
          paymentStatus: PaymentStatus.SUCCEEDED,
          appointmentId: null,
        },
        data: { updatedAt: new Date() },
      }),
    notify: async () => {
      try {
        await refundBookingPayment({
          paymentId: payment.id,
          reason: "orphan auto-refund: SUCCEEDED payment with no appointment",
          initiatedByUserId: null,
          dedupeKey,
        });
      } catch (err) {
        // A concurrent win already refunded under the same key; that is the
        // single-refund outcome, not a failure.
        if (
          err instanceof RefundValidationError &&
          err.code === "ALREADY_FULLY_REFUNDED"
        ) {
          return;
        }
        throw err;
      }
    },
  });
  if (won) result.refunded += 1;
}

// Rows past the window are never dropped: one SystemEvent per payment guards
// the once-only page, and the money waits for an operator.
async function escrowOneOrphan(payment: OrphanPaymentRow): Promise<boolean> {
  const correlationId = `orphan-escrow:${payment.id}`;
  const existing = await prisma.systemEvent.findFirst({
    where: { correlationId },
    select: { id: true },
  });
  if (existing) return false;
  await recordSystemEvent({
    organizationId: null,
    category: "PAYMENT",
    severity: "WARN",
    message: `Orphaned payment ${payment.id} past escrow age needs manual recovery`,
    context: {
      paymentId: payment.id,
      paymentIntent: payment.paymentIntent,
      userId: payment.userId,
      createdAt: payment.createdAt.toISOString(),
    },
    correlationId,
  });
  reportSentryMessage(
    `orphan-escrow: payment ${payment.id} past 7d needs manual recovery`,
    {
      subsystem: "payments",
      op: "reconcile-orphaned-payments",
      fingerprint: ["orphan-escrow"],
      extra: { paymentId: payment.id },
    },
  );
  return true;
}
