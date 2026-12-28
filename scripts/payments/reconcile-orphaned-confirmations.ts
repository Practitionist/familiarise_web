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
 * #827 first-confirmed-wins recheck inside it stays in force. Every refusal is
 * final, as at capture: a payment that has bought nothing is marked for
 * retry-auto-refunds and its hold released (a trial CANCELLED). A payment that
 * is refunded, being refunded or disputed is never confirmed.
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
  closeTrialAtCapture,
  confirmExistingAppointment,
  scheduleTrialAtCapture,
  TRIAL_TIME_TAKEN_REASON,
  type TrialClosedAtCapture,
} from "@/lib/payments/webhooks/handlers";
import { captureInstant } from "@/lib/payments/webhooks/capture-time";
import { oweStartedSessions } from "@/lib/payments/webhooks/late-class-sessions";
import { isExclusionViolation } from "@/lib/db/pg-errors";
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
  MANUAL_RECOVERY_PREFIX,
  autoRefundPendingDescription,
  notSettledElsewhereWhere,
  refusedConfirmationNote,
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
    // A capture returned, on its way back or disputed is never turned into a booking.
    AND: [notSettledElsewhereWhere, unreturnedCaptureWhere],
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

/**
 * Whether the payment has bought nothing: no sale journalled and, for a one-to-one
 * booking, no confirmed session (an event's sessions are shared by every seat).
 */
async function readBooking(tx: Tx, paymentId: string, appointmentId: string) {
  const booking = await tx.appointment.findUniqueOrThrow({
    where: { id: appointmentId },
    select: {
      webinarId: true,
      classId: true,
      occurrences: {
        where: { isTentative: false },
        select: { id: true },
        take: 1,
      },
    },
  });
  const isEvent = booking.webinarId !== null || booking.classId !== null;
  const unsold =
    (isEvent || booking.occurrences.length === 0) &&
    !(await hasBookingSale(tx, paymentId));
  return { isEvent, unsold };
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

/** A payment the re-drive may still book or give back. */
const unreturnedSucceededWhere = (paymentId: string) =>
  ({
    id: paymentId,
    paymentStatus: PaymentStatus.SUCCEEDED,
    AND: [notSettledElsewhereWhere, unreturnedCaptureWhere],
  }) satisfies Prisma.PaymentWhereInput;

/**
 * Marks the payment for the auto-refund sweep, parks its cash and releases a
 * one-to-one hold, so no later run confirms it mid-refund. False when the
 * payment is no longer the sweep's to return.
 */
async function giveBack(
  tx: Tx,
  args: {
    paymentId: string;
    appointmentId: string;
    note: string;
    releaseHold: boolean;
  },
): Promise<boolean> {
  const marked = await tx.payment.updateMany({
    where: unreturnedSucceededWhere(args.paymentId),
    data: { description: autoRefundPendingDescription(args.note) },
  });
  if (marked.count === 0) return false;
  await parkUnbookedCapture(tx, args.paymentId);
  if (args.releaseHold) {
    await cleanupFailedPaymentAppointment(tx, args.appointmentId);
  }
  return true;
}

/** When the gateway took the money and whether the hold was then live, as the capture path reads them. */
async function captureFacts(
  tx: Tx,
  row: {
    paymentIntent: string;
    gatewayPaymentId: string | null;
    createdAt: Date;
    capturedAt: Date | null;
    expiresAt: Date | null;
  },
  now: Date,
) {
  const signedAt = row.gatewayPaymentId
    ? await captureInstant(tx, {
        evidence: { kind: "payment_started" },
        orderId: row.paymentIntent,
        gatewayPaymentId: row.gatewayPaymentId,
        payableSince: row.createdAt,
      })
    : undefined;
  const paidAt = signedAt ?? row.capturedAt;
  const { capturedAt, expiresAt } = row;
  return {
    holdExpired:
      expiresAt !== null && capturedAt !== null && capturedAt > expiresAt,
    paidInsideHold:
      expiresAt !== null && paidAt !== null && paidAt <= expiresAt,
    paidAt: () => paidAt ?? now,
  };
}

/** `refunding`: given back in this commit. `refused`: not bookable and left as it is. */
type Redrive = {
  outcome: "booked" | "refunding" | "refused";
  trialClosed?: TrialClosedAtCapture;
};

const redriveTransaction = <T>(run: (tx: Tx) => Promise<T>) =>
  withSerializableRetry(() =>
    prisma.$transaction(run, {
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      maxWait: 10_000,
      timeout: 15_000,
    }),
  );

/** Re-runs one confirmation, moving an unpaid trial to SCHEDULED with it. */
async function confirmAgain(
  tx: Tx,
  payment: { id: string; userId: string },
  appointmentId: string,
): Promise<Redrive> {
  const now = new Date();
  // A capture returned or disputed since the scan is not booked.
  const row = await tx.payment.findFirst({
    where: unreturnedSucceededWhere(payment.id),
    select: {
      amountPaise: true,
      paymentIntent: true,
      gatewayPaymentId: true,
      createdAt: true,
      capturedAt: true,
      expiresAt: true,
    },
  });
  if (!row) return { outcome: "refused" };
  const { isEvent, unsold } = await readBooking(tx, payment.id, appointmentId);
  const trial = await tx.trial.findUnique({
    where: { appointmentId },
    select: { id: true, status: true, paymentDueAt: true, paymentId: true },
  });
  const unpaidTrial =
    trial?.status === TrialStatus.AWAITING_PAYMENT ? trial : null;
  const endedTrial =
    trial &&
    !unpaidTrial &&
    !(
      trial.status === TrialStatus.SCHEDULED &&
      (trial.paymentId === null || trial.paymentId === payment.id)
    )
      ? trial
      : null;
  const facts = await captureFacts(tx, row, now);

  await tx.$executeRaw`SAVEPOINT sp_redrive`;
  const result: Awaited<ReturnType<typeof confirmExistingAppointment>> =
    endedTrial
      ? { capturedAfterTerminal: true }
      : await confirmExistingAppointment(tx, appointmentId, payment.userId, {
          ...facts,
          now,
          // A lapsed trial's time is on sale again, so it yields to a live hold.
          holdExpired:
            facts.holdExpired ||
            (!!unpaidTrial?.paymentDueAt && unpaidTrial.paymentDueAt < now),
        });

  if (!result.capturedAfterTerminal && !result.doubleBookingBlocked) {
    if (unpaidTrial) {
      await scheduleTrialAtCapture(tx, {
        trialId: unpaidTrial.id,
        appointmentId,
        paymentId: payment.id,
      });
    }
    if (result.startedBeforePayment) {
      await oweStartedSessions(
        tx,
        { id: payment.id, ...row },
        result.startedBeforePayment,
      );
    }
    return { outcome: "booked" };
  }
  const { trialClosed } = result;
  if (!unsold && !trialClosed) return { outcome: "refused" };
  // A terminal one-to-one request is only found after its hold was confirmed.
  if (result.capturedAfterTerminal && !result.sessionStarted && !isEvent) {
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT sp_redrive`;
  }
  const marked = await giveBack(tx, {
    paymentId: payment.id,
    appointmentId,
    note: endedTrial
      ? `capture landed on a ${endedTrial.status} trial`
      : refusedConfirmationNote(result),
    releaseHold: !isEvent && !trialClosed,
  });
  return {
    outcome: marked || trialClosed ? "refunding" : "refused",
    trialClosed,
  };
}

/** The database refused the overlap and aborted that transaction, so the give-back runs in its own. */
async function giveBackOverlap(
  tx: Tx,
  paymentId: string,
  appointmentId: string,
): Promise<Redrive> {
  const trial = await tx.trial.findUnique({
    where: { appointmentId },
    select: { id: true },
  });
  const { unsold } = await readBooking(tx, paymentId, appointmentId);
  const marked =
    unsold &&
    (await giveBack(tx, {
      paymentId,
      appointmentId,
      note: "confirmation overlapped a confirmed booking (occurrence_no_confirmed_overlap)",
      releaseHold: !trial,
    }));
  if (!marked) return { outcome: "refused" };
  const trialClosed = trial
    ? await closeTrialAtCapture(tx, {
        trialId: trial.id,
        appointmentId,
        reason: TRIAL_TIME_TAKEN_REASON,
      })
    : undefined;
  return { outcome: "refunding", trialClosed };
}

async function redriveConfirmation(
  payment: { id: string; userId: string },
  appointmentId: string,
): Promise<Redrive["outcome"]> {
  let redrive: Redrive;
  try {
    redrive = await redriveTransaction((tx) =>
      confirmAgain(tx, payment, appointmentId),
    );
  } catch (error) {
    if (!isExclusionViolation(error)) throw error;
    redrive = await redriveTransaction((tx) =>
      giveBackOverlap(tx, payment.id, appointmentId),
    );
  }
  if (redrive.trialClosed?.notice) {
    await flushNotificationsAfter(
      redrive.trialClosed.notice,
      "orphaned-confirmations.trial-cancelled",
    );
  }
  return redrive.outcome;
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
    select: { id: true, appointmentId: true, userId: true },
    take: limit,
  });

  let confirmed = 0;
  let stillBlocked = 0;
  for (const orphan of orphans) {
    if (signal.aborted) break;
    try {
      const outcome = await redriveConfirmation(orphan, orphan.appointmentId!);
      if (outcome !== "booked") {
        stillBlocked += 1;
        console.log(
          `⛔ Appointment ${orphan.appointmentId} not confirmed (payment ${orphan.id}): ${
            outcome === "refunding"
              ? "marked for refund"
              : "left to an operator"
          }`,
        );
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
        stillBlocked += 1;
        console.log(
          `⛔ Appointment ${orphan.appointmentId} still holds a tentative session`,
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
const ORPHAN_ESCROW_MARKER = `${MANUAL_RECOVERY_PREFIX} paid ${ORPHAN_PAYMENT_WINDOW_DAYS} days ago or more and no booking was found for it.`;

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

/** Wallet top-ups live in their own table; a matching order id belongs to that reconciler. */
async function isWalletTopUp(payment: OrphanPaymentRow): Promise<boolean> {
  const topup = await prisma.walletTopUp.findUnique({
    where: { gatewayOrderId: payment.paymentIntent },
    select: { id: true },
  });
  return topup !== null;
}

async function healOneOrphan(
  payment: OrphanPaymentRow,
  result: OrphanedPaymentHealResult,
): Promise<void> {
  if (await isWalletTopUp(payment)) {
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
    let refunding = false;
    const won = await claimAndNotifyOnce({
      claim: () =>
        prisma.payment.updateMany({
          where: {
            id: payment.id,
            paymentStatus: PaymentStatus.SUCCEEDED,
            appointmentId: null,
            AND: [unreturnedCaptureWhere],
          },
          data: { appointmentId },
        }),
      notify: async () => {
        refunding =
          (await redriveConfirmation(payment, appointmentId)) === "refunding";
      },
    });
    // A lost claim means another runner linked it; never fall through to a
    // refund on a row we did not win.
    if (won && refunding) result.refused += 1;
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
// the once-only page, and the marker lists the money on the Stuck tab.
async function escrowOneOrphan(payment: OrphanPaymentRow): Promise<boolean> {
  const recorded = await recordEscrow(payment);
  if (!(await isWalletTopUp(payment))) {
    await prisma.payment.updateMany({
      where: {
        id: payment.id,
        paymentStatus: PaymentStatus.SUCCEEDED,
        appointmentId: null,
        AND: [notSettledElsewhereWhere],
      },
      data: { description: ORPHAN_ESCROW_MARKER },
    });
  }
  return recorded;
}

/** False when an earlier run already recorded and reported this payment. */
async function recordEscrow(payment: OrphanPaymentRow): Promise<boolean> {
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
