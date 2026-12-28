/**
 * Payment Webhook Handlers
 * Core business logic for processing payment capture and failure events.
 */

import { convertCompletedTrial } from "@/lib/trials/conversion";
import { softCancelTrialAppointmentInTx } from "@/lib/trials/cancellation";
import { casMiss } from "@/lib/cron/run-counters";
import { addBreadcrumb } from "@sentry/core";
import {
  reportSentryError,
  reportSentryMessage,
} from "@/lib/observability/report";
import {
  linkParticipantsToPayment,
  transitionParticipant,
  RELEASED_PARTICIPANT_STATUSES,
} from "@/lib/booking/participants";
import { syncExtraSeats } from "@/lib/booking/extra-session-seats";
import {
  flushBackupInterestNotices,
  markAppointmentWindowsBooked,
  stageNoticesForAppointmentHolds,
} from "@/lib/booking/backup-interest";
import {
  finishSeatOpenedNotices,
  markEventWaitlistBooked,
  stageSeatOpenedNotices,
} from "@/lib/booking/event-waitlist";
import prisma, { type Tx } from "@/lib/prisma";
import { isPreMintIntent } from "@/lib/payments/pre-mint-intent";
import { orderNotesPaymentIdSchema } from "@/schemas/webhooks/razorpay";
import {
  AppointmentsType,
  PaymentStatus,
  Prisma,
  AppointmentStatus,
  OccurrenceCompletionStatus,
  TrialStatus,
} from "@prisma/client";
import { capturedInstrument } from "@/lib/payments/webhooks/gateway-instrument";
import {
  buildCohostCommitmentFilter,
  buildDeadHoldFilter,
  buildOccupiedAppointmentFilter,
  OCCUPYING_OCCURRENCE_WHERE,
  seatHoldingParticipant,
  timeHoldingParticipant,
} from "@/utils/scheduling-engine/occupancyPolicy";
import { holdsTimeDuring } from "@/utils/scheduling-engine/extendedTime";
import { effectiveMaxParticipants } from "@/lib/events/capacity";
import {
  REQUEST_ALLOWED_FROM,
  transitionClassEvent,
  transitionConsultationRequest,
  transitionOccurrenceCompletion,
  transitionMentorshipRequest,
  transitionTrial,
  transitionWebinarEvent,
} from "@/lib/booking/transitions";
import { IllegalTransitionError } from "@/lib/enterprise/transitions";
import {
  isExclusionViolation,
  isLockTimeout,
  isWriteConflict,
} from "@/lib/db/pg-errors";
import { withSerializableRetry } from "@/lib/db/serializable-retry";
import {
  CaptureLockBusyError,
  takeCaptureLock,
} from "@/lib/payments/webhooks/capture-lock";
import { lockHostTimeInTx } from "@/lib/booking/allocation/host-time-locks";
import {
  coversSessions,
  readHeldTimes,
  type HeldTimes,
} from "@/lib/booking/held-times";
import { isUserErasedForShare } from "@/lib/compliance/erasure/erased-user";
import { webinarSaleClosed } from "@/lib/booking/webinar-sale";
import {
  captureClock,
  type CaptureTimeEvidence,
} from "@/lib/payments/webhooks/capture-time";
import {
  oweStartedSessions,
  seatSessionsStartedBeforePayment,
  sessionsAtCapture,
  startedBeforePayment,
  type StartedBeforePayment,
} from "@/lib/payments/webhooks/late-class-sessions";
import {
  driveRefundOwed,
  type RefundOwedMarker,
} from "@/lib/payments/operations/refund-owed";
import {
  isDeadOccurrence,
  liveOccurrenceWhere,
} from "@/lib/appointments/occurrences";
import {
  classEnrolmentClosesAt,
  classEnrolmentFrom,
} from "@/lib/booking/class-enrolment";
import { isLiveSession, missedAt } from "@/lib/booking/misses";
import { findLearnerOverlaps } from "@/lib/payments/checkout/occupancy-validate";
import {
  ownSeatWhere,
  SEAT_CLASH_CONFIRMED_REASON,
} from "@/lib/booking/seat-clash";
import {
  recordSystemError,
  recordSystemErrorSafe,
} from "@/lib/enterprise/system-events";
import { refundPayment } from "@/lib/payments/operations/refund";
import { refundBookingPayment } from "@/lib/payments/operations/booking-refund";
import {
  AUTO_REFUND_PENDING_PREFIX,
  HOLD_RELEASED_NOTE,
  DOUBLE_BOOKING_BLOCKED_NOTE,
  autoRefundPendingDescription,
  refusedConfirmationNote,
  notSettledElsewhereWhere,
  settledAutoRefundDescription,
  unreturnedCaptureWhere,
} from "@/lib/payments/webhooks/auto-refund-marker";
import { mintConsumerInvoiceBestEffort } from "@/lib/payments/billing/consumer-invoice";
import {
  postUnappliedReceipt,
  releaseUnappliedReceipt,
} from "@/lib/payments/ledger/unapplied-receipts";
import { BOOKING_CAPTURE_CURRENCY } from "@/lib/payments/captured-amount";
import {
  isCaptureParked,
  isParkedNotInrCapture,
  materialiseParkedCaptures,
  notInrMarkerPayment,
  parkUnappliedCapture,
} from "@/lib/payments/webhooks/unapplied-capture";
import {
  normalizeLegacySlotKeys,
  validateWebhookMetadata,
} from "@/schemas/webhooks/metadata";
import { ZodError } from "zod";
import {
  attempt as attemptEmail,
  attemptStaged,
  EMAIL_BUDGET_MS,
  type RenderedEmail,
  type StagedRecipientEmail,
} from "@/lib/email";
import type { PreparedSpecEmails } from "@/lib/email/senders/shared";
import {
  createEarningsFromPayment,
  planEarningsForPayment,
  resolvePaymentForEarnings,
  type PreplannedEarningsContext,
} from "@/lib/payments/payouts";
import {
  attemptTrigger,
  notifyPaymentSuccess,
  notifyPaymentFailed,
  notifyAppointmentBooked,
  notifyTrialCancelled,
  type StagedTrigger,
} from "@/lib/novu";
import { stageTrialLifecycleEmail } from "@/lib/email/senders/booking";
import { notificationScope } from "@/lib/novu/workflows";
import { notificationHref } from "@/lib/novu/resolve-href";
import { goHref } from "@/lib/dashboard/go";
import { planTitleOrSessionLabel } from "@/lib/novu/humanize";
import { reverseCreditsForPayment } from "@/lib/referrals/service";
import { returnDiscountUse } from "@/lib/payments/checkout/discount-use";
import { reverseBookingUtilization } from "@/lib/api/organizations/program-helpers";
import { recordReferralCaptureInSavepoint } from "@/lib/referrals/capture";
import {
  prepareCreditsAppliedEmail,
  readCreditsApplied,
  stageCreditsApplied,
  type CreditsApplied,
} from "@/lib/referrals/referral-notify";
import {
  flushNotificationsAfter,
  type StagedNotificationBundle,
} from "@/lib/novu/stage-then-attempt";
import { isMockPaymentId } from "@/lib/payments/operations/mock";
import {
  isFreeCreditIntent,
  isInternalFundedIntent,
} from "@/lib/payments/funding-rail";
import { markChatDirty } from "@/lib/stream/chat-channel/dirty-mark";
import { isStreamConfigured } from "@/lib/stream-client";
import { getAppUrl } from "@/lib/url";
import {
  createAppointmentFromWebhook,
  LegacyHostTimeHeldError,
  RecoveryAlreadyDoneError,
  RecoveryRefusedError,
} from "./legacy-appointment-creation";
import {
  loadAppointmentForEmails,
  prepareBookedEmails,
  preparePaymentFailedEmail,
  preparePaymentSuccessEmail,
  resolveAppointmentNotificationContext,
  stageBookedEmails,
  stagePaymentFailedEmail,
  stagePaymentSuccessBells,
  stagePaymentSuccessEmail,
  type AppointmentForEmails,
  type StagedOutboxEmail,
} from "./staged-emails";
import {
  attemptStagedRequestExpired,
  notifyLearnerRequestExpired,
  stageLearnerRequestExpired,
  type RequestExpiredNotice,
  type StagedRequestExpiredNotice,
} from "@/lib/booking/expiry-notices";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";
import { gatewayCurrencyCode } from "@/lib/payments/validation/currency-guards";

export {
  createAppointmentFromWebhook,
  LegacyHostTimeHeldError,
  RecoveryAlreadyDoneError,
  RecoveryRefusedError,
};

type PaymentSuccessTxResult =
  | { outcome: "parked_unapplied" }
  | { outcome: "parked_not_inr" }
  | {
      outcome: "amount_mismatch";
      paymentId: string;
      gatewayAmountPaise: number;
      expectedAmount: number;
      /** Both parties' cancelled notice when the refused booking was a trial. */
      trialNotice: StagedNotificationBundle | null;
    }
  | {
      outcome: "captured_after_release";
      paymentId: string;
      releasedBy: string;
      /** Both parties' cancelled notice, staged with the release. */
      trialNotice?: StagedNotificationBundle | null;
    }
  | {
      outcome: "confirmed";
      paymentId: string;
      appointmentId: string;
      appointmentType: string;
      userId: string;
      userName: string | null;
      amount: number;
      currency: string;
      capturedAfterTerminal: boolean;
      doubleBookingBlocked: boolean;
      // The capture's webinar/class seat was released before the money landed.
      seatReleased: boolean;
      // The money landed after the first session had started; refunded in full.
      sessionStarted: boolean;
      // That learner notice, staged in this transaction; null if staging failed.
      startedNotice: StagedRequestExpiredNotice | null;
      /** Both parties' cancelled notice for a blocked trial, staged with its cancel. */
      trialNotice: StagedNotificationBundle | null;
      earningsCreatedInPhase1: boolean;
      appointmentForEmails: AppointmentForEmails | null;
      successEmail: StagedOutboxEmail | null;
      bookedEmails: StagedRecipientEmail[];
      stagedBells: StagedTrigger[];
      stageBellsRan: boolean;
      creditNotices: StagedNotificationBundle;
      // The refund a late class payment owes for a session that had started, driven after commit.
      startedSessionOwed: RefundOwedMarker | null;
    };

const PHASE_2_DEADLINE_MS = 5_000;

/** Bookings whose every participant row is funded by the one payment on the appointment. */
const ONE_TO_ONE_TYPES: ReadonlySet<AppointmentsType> = new Set([
  AppointmentsType.CONSULTATION,
  AppointmentsType.MENTORSHIP,
  AppointmentsType.TRIAL,
]);

/** Takes the time a paid hold confirms; false when another transaction is writing any of it. */
async function lockHeldTimes(
  tx: Tx,
  held: HeldTimes,
  orderId: string,
): Promise<boolean> {
  try {
    await lockHostTimeInTx(
      tx,
      held.experts,
      () => new CaptureLockBusyError(orderId),
      held.learners,
    );
    return true;
  } catch (error) {
    if (error instanceof CaptureLockBusyError) return false;
    throw error;
  }
}

/** Resolves to `undefined` when `work` exceeds the Phase 2 deadline so a slow external call cannot hold the DB pool. */
async function withPhase2Deadline<T>(
  work: Promise<T>,
  label: string,
  ms: number = PHASE_2_DEADLINE_MS,
): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => {
      console.warn(
        `⚠️ Phase 2 step exceeded its ${ms}ms deadline and was abandoned: ${label}`,
      );
      resolve(undefined);
    }, ms);
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Reports a capture that arrived after a payment row already left `PENDING`. */
async function reportTerminalCaptureRace(params: {
  db: Tx | typeof prisma;
  paymentId: string;
  orderId: string;
  observedStatus: PaymentStatus;
  reason: string;
}): Promise<void> {
  const fresh = await params.db.payment.findUnique({
    where: { id: params.paymentId },
    select: { paymentStatus: true },
  });
  const currentStatus = fresh?.paymentStatus ?? params.observedStatus;
  await recordSystemErrorSafe({
    organizationId: null,
    category: "PAYMENT",
    summary: `Capture for order ${params.orderId} landed on a ${currentStatus} payment — status left alone, refund by hand`,
    err: new Error("CAPTURE_AFTER_TERMINAL_PAYMENT"),
    context: {
      paymentId: params.paymentId,
      orderId: params.orderId,
      currentStatus,
      reason: params.reason,
    },
    db: params.db,
  });
  reportSentryMessage(
    "Capture landed on a terminal payment — status not restamped",
    {
      subsystem: "payments",
      level: "warning",
      extra: {
        paymentId: params.paymentId,
        orderId: params.orderId,
        currentStatus,
        reason: params.reason,
      },
    },
  );
}

/** A pre-mint row a capture may adopt, named by the order Razorpay holds, never by client notes. */
type PreMintAdoption = {
  orderId: string;
  paymentId: string;
  amount: number;
  currency: string;
};

/**
 * Reads the order server-side before the confirmation tx; a gateway failure throws so the
 * capture is retried, and an order whose notes name no row yields null.
 */
async function verifiedPreMintAdoption(
  orderId: string,
): Promise<PreMintAdoption | null> {
  if (!orderId.startsWith("order_") || isMockPaymentId(orderId)) return null;
  const { fetchRazorpayOrder } = await import("@/lib/payments/core/razorpay");
  const order = await fetchRazorpayOrder(orderId);
  if (order?.id !== orderId) return null;
  const notes = orderNotesPaymentIdSchema.safeParse(order.notes);
  const paymentId = notes.success ? notes.data.familiarisePaymentId : undefined;
  if (!paymentId) return null;
  return { orderId, paymentId, amount: order.amount, currency: order.currency };
}

/** Adopts by CAS only a row still carrying its pre-mint marker, at the order's amount and currency. */
async function adoptPreMintRow(
  tx: Tx,
  adoption: PreMintAdoption,
): Promise<boolean> {
  const row = await tx.payment.findUnique({
    where: { id: adoption.paymentId },
    select: { paymentIntent: true, amountPaise: true },
  });
  if (
    !row ||
    !isPreMintIntent(row.paymentIntent) ||
    row.amountPaise !== adoption.amount ||
    SETTLEMENT_CURRENCY !== adoption.currency.toUpperCase()
  ) {
    return false;
  }
  const adopted = await tx.payment.updateMany({
    where: {
      id: adoption.paymentId,
      paymentIntent: row.paymentIntent,
      amountPaise: adoption.amount,
    },
    data: { paymentIntent: adoption.orderId },
  });
  if (adopted.count !== 1) return false;
  await tx.paymentLeg.updateMany({
    where: {
      paymentId: adoption.paymentId,
      source: "CARD",
      sourceRef: row.paymentIntent,
    },
    data: { sourceRef: adoption.orderId },
  });
  return true;
}

/**
 * One refund per late capture, keyed on the gateway payment: on our Refund row (`dedupeKey`) and at
 * Razorpay (`receipt`, at most 40 chars, refused as a duplicate on the same payment).
 */
export function lateCaptureRefundKeys(gatewayPaymentId: string): {
  dedupeKey: string;
  gatewayReceipt?: string;
} {
  const receipt = `late_capture_${gatewayPaymentId}`;
  return {
    dedupeKey: `late-capture:${gatewayPaymentId}`,
    ...(receipt.length <= 40 ? { gatewayReceipt: receipt } : {}),
  };
}

/**
 * Refunds a capture that landed after its hold was released, keyed on the gateway payment, and settles the
 * marker to Auto-refunded, keeping its reason, unless the gateway still holds the refund. Throws when the
 * refund fails; the `Auto-refund pending:` marker then stays for `retry-auto-refunds`.
 */
export async function refundLateCapture(input: {
  paymentId: string;
  /** What the gateway still holds of the capture; omitted, the payment's whole refundable balance. */
  amountPaise?: number;
  releasedBy: string;
  gatewayPaymentId?: string;
  /** The caller reports a failure itself; see `RefundInput.failureReportedByCaller`. */
  failureReportedByCaller?: boolean;
}): Promise<void> {
  const outcome = await refundBookingPayment({
    paymentId: input.paymentId,
    ...(input.failureReportedByCaller ? { failureReportedByCaller: true } : {}),
    ...(input.amountPaise === undefined
      ? {}
      : { amountPaise: input.amountPaise }),
    reason: `capture after hold release (${input.releasedBy})`,
    initiatedByUserId: null,
    ...(input.gatewayPaymentId
      ? lateCaptureRefundKeys(input.gatewayPaymentId)
      : {}),
  });
  if (outcome?.status !== "PENDING") {
    await settleAutoRefundMarker(input.paymentId);
  }
}

export async function handlePaymentSuccess(
  paymentIntentId: string,
  rawMetadata: Record<string, string>,
  gatewayAmountPaise?: number,
  gatewayPaymentId?: string,
  options?: {
    recover?: boolean;
    deferLateCaptureRefund?: boolean;
    /** What the door knows of when the gateway took the money; absent, the processing time decides. */
    captureTime?: CaptureTimeEvidence;
    /** The captured payment's currency as the gateway reported it; anything but INR is parked, never booked. */
    currency?: string;
    /** Razorpay's `method` for the capture; absent, the row keeps the instrument checkout wrote. */
    method?: string;
  },
): Promise<PaymentSuccessTxResult["outcome"] | null> {
  const recovering = options?.recover === true;
  const captureCurrency = gatewayCurrencyCode(options?.currency);
  const notInr = captureCurrency !== BOOKING_CAPTURE_CURRENCY;
  const metadata = { ...normalizeLegacySlotKeys(rawMetadata) };
  // Every capture write stamps what the gateway named: its payment id and the instrument.
  const capturedGatewayId = {
    ...(gatewayPaymentId ? { gatewayPaymentId } : {}),
    ...capturedInstrument(options?.method),
  };

  let preMintAdoption: PreMintAdoption | null = null;
  if (!recovering && prisma.payment?.findUnique) {
    const existing = await prisma.payment.findUnique({
      where: { paymentIntent: paymentIntentId },
      select: {
        id: true,
        paymentStatus: true,
        amountPaise: true,
        gatewayPaymentId: true,
        appointment: { select: { appointmentType: true } },
      },
    });
    if (existing === null) {
      preMintAdoption = await verifiedPreMintAdoption(paymentIntentId);
    }
    // A booking that exists names its own type; the notes name it only for one the capture creates.
    if (existing?.appointment) {
      metadata.appointmentType = existing.appointment.appointmentType;
    }
    if (
      existing?.paymentStatus === PaymentStatus.SUCCEEDED &&
      !notInr &&
      (gatewayAmountPaise === undefined ||
        gatewayAmountPaise === existing.amountPaise) &&
      (!gatewayPaymentId ||
        !existing.gatewayPaymentId ||
        existing.gatewayPaymentId === gatewayPaymentId)
    ) {
      if (gatewayPaymentId && !existing.gatewayPaymentId) {
        await prisma.payment.updateMany({
          where: { id: existing.id, gatewayPaymentId: null },
          data: capturedGatewayId,
        });
      }
      return "confirmed";
    }
  }

  let preplannedEarnings: PreplannedEarningsContext | null = null;
  const plannedForType = metadata.appointmentType;
  try {
    preplannedEarnings = await planEarningsForPayment(
      { paymentIntent: paymentIntentId },
      new Date(),
      metadata.appointmentType,
    );
  } catch {
    preplannedEarnings = null;
  }

  let preRenderedSuccessEmail: RenderedEmail | null | undefined;
  let preRenderedBookedEmails: PreparedSpecEmails | null = null;
  // Checkout already noticed mock, free_ and org_ credits; a recovery's first confirmation did too.
  const noticeCredits =
    !recovering &&
    !isMockPaymentId(paymentIntentId) &&
    !isFreeCreditIntent(paymentIntentId) &&
    !isInternalFundedIntent(paymentIntentId);
  // Read before the transaction; the transaction reads it again only for another payment row.
  let preCredits:
    { paymentId: string; applied: CreditsApplied | null } | undefined;
  let preCreditsEmail: PreparedSpecEmails | null = null;
  try {
    const prePayment = await prisma.payment.findUnique({
      where: { paymentIntent: paymentIntentId },
      include: { user: { include: { learnerProfile: true } } },
    });
    if (
      noticeCredits &&
      prePayment &&
      prePayment.paymentStatus !== PaymentStatus.SUCCEEDED
    ) {
      try {
        const applied = await readCreditsApplied(prisma, {
          userId: prePayment.userId,
          paymentId: prePayment.id,
          appointmentType: metadata.appointmentType,
        });
        preCreditsEmail = applied
          ? await prepareCreditsAppliedEmail(applied)
          : null;
        preCredits = { paymentId: prePayment.id, applied };
      } catch {
        preCredits = undefined;
        preCreditsEmail = null;
      }
    }
    if (
      prePayment?.appointmentId &&
      prePayment.paymentStatus !== PaymentStatus.SUCCEEDED
    ) {
      const preApptType =
        metadata.appointmentType ||
        (
          await prisma.appointment.findUnique({
            where: { id: prePayment.appointmentId },
            select: { appointmentType: true },
          })
        )?.appointmentType;
      if (preApptType) {
        const preApptForEmails = await loadAppointmentForEmails(
          prisma,
          prePayment.appointmentId,
        );
        if (preApptForEmails) {
          preRenderedSuccessEmail = await preparePaymentSuccessEmail(
            prePayment,
            preApptForEmails,
            preApptType,
          );
          preRenderedBookedEmails = await prepareBookedEmails(
            prePayment,
            preApptForEmails,
            preApptType,
          );
        }
      }
    }
  } catch {
    preRenderedSuccessEmail = undefined;
    preRenderedBookedEmails = null;
  }

  // Phase 1: Serializable transaction for payment confirmation and appointment state transitions.
  let txResult: PaymentSuccessTxResult | null;
  try {
    txResult = await withSerializableRetry(async () => {
      const held = await readHeldTimes({
        payments: {
          some: preMintAdoption
            ? { id: preMintAdoption.paymentId }
            : { paymentIntent: paymentIntentId },
        },
      });
      return prisma.$transaction(
        async (tx): Promise<PaymentSuccessTxResult | null> => {
          // First, so the snapshot the re-check reads is no older than the locks. A held atom decides nothing
          // here: a sibling door of this order is waited out below, and only a confirmation needs the time.
          const timeLocked = await lockHeldTimes(tx, held, paymentIntentId);
          // Doors confirming one order take turns; a wait past the timeout throws CaptureLockBusyError.
          await takeCaptureLock(tx, paymentIntentId);
          const readPayment = () =>
            tx.payment.findUnique({
              where: { paymentIntent: paymentIntentId },
              include: { user: { include: { learnerProfile: true } } },
            });
          const payment =
            (await readPayment()) ??
            (preMintAdoption && (await adoptPreMintRow(tx, preMintAdoption))
              ? await readPayment()
              : null);

          // A row parked for a capture not in INR stays parked, whatever currency a later delivery of it names.
          if (
            payment &&
            !recovering &&
            isParkedNotInrCapture(payment.description)
          ) {
            if (!gatewayPaymentId) return { outcome: "parked_not_inr" };
            const named = notInrMarkerPayment(payment.description);
            // A capture parked before its table existed has only its finding: its row is written before deciding.
            await materialiseParkedCaptures(tx, [
              gatewayPaymentId,
              ...(named ? [named] : []),
            ]);
            if (
              named === gatewayPaymentId ||
              (await isCaptureParked(tx, gatewayPaymentId))
            ) {
              return { outcome: "parked_not_inr" };
            }
          }
          // A capture on an order no row names, or not in INR, is parked once and left; it never books.
          if ((!payment || notInr) && !recovering) {
            if (gatewayPaymentId && gatewayAmountPaise !== undefined) {
              return {
                outcome: await parkUnappliedCapture(tx, {
                  gatewayPaymentId,
                  orderId: paymentIntentId,
                  amount: gatewayAmountPaise,
                  currency: captureCurrency,
                  order: payment
                    ? { id: payment.id, description: payment.description }
                    : null,
                }),
              };
            }
            // Not keyed yet: the delivery that names the gateway payment parks it.
            if (notInr) return null;
          }
          if (!payment) {
            // Thrown unreported: the door pages it, once per event and failure kind.
            throw new Error(
              `Payment record not found for intent: ${paymentIntentId}`,
            );
          }

          // Settle only on gateway truth; without a captured amount stay PENDING.
          if (!recovering && gatewayAmountPaise === undefined) {
            reportSentryMessage(
              "capture without gateway amount - staying PENDING",
              {
                subsystem: "payments",
                expected: true,
                extra: { paymentIntentId },
              },
            );
            return null;
          }
          const parkCapture = () =>
            postUnappliedReceipt(tx, {
              paymentId: payment.id,
              capturedPaise: gatewayAmountPaise ?? payment.amountPaise,
            });

          const recoverable =
            recovering &&
            payment.paymentStatus === PaymentStatus.SUCCEEDED &&
            payment.appointmentId === null;
          // Read in this Serializable transaction so a concurrent refund or dispute aborts the booking.
          if (
            recoverable &&
            (await tx.payment.count({
              where: { id: payment.id, ...unreturnedCaptureWhere },
            })) === 0
          ) {
            throw new RecoveryRefusedError(payment.id);
          }
          // The SUCCEEDED short-circuit's own predicate; `recoverable` excluded so
          // a wrong-amount capture on an unconfirmed recovery still blocks.
          const alreadyProcessed =
            payment.paymentStatus === PaymentStatus.SUCCEEDED && !recoverable;

          // Late capture on an EXPIRED or FAILED payment: record SUCCEEDED gateway truth and refund in Phase 2.
          if (
            payment.paymentStatus === PaymentStatus.EXPIRED ||
            payment.paymentStatus === PaymentStatus.FAILED
          ) {
            const claimed = await tx.payment.updateMany({
              where: { id: payment.id, paymentStatus: payment.paymentStatus },
              data: {
                paymentStatus: PaymentStatus.SUCCEEDED,
                ...capturedGatewayId,
                capturedAt: new Date(),
                description: `Auto-refund pending: capture landed on a ${payment.paymentStatus} payment ${HOLD_RELEASED_NOTE}. Booking NOT confirmed.`,
              },
            });
            if (claimed.count === 0) {
              casMiss();
              await reportTerminalCaptureRace({
                db: tx,
                paymentId: payment.id,
                orderId: paymentIntentId,
                observedStatus: payment.paymentStatus,
                reason:
                  "capture arrived after the payment reached a terminal state",
              });
              return null;
            }
            await parkCapture();
            return {
              outcome: "captured_after_release",
              paymentId: payment.id,
              releasedBy: `payment ${payment.paymentStatus}`,
              trialNotice: await closeLapsedTrial(tx, payment.appointmentId),
            };
          }

          // Amount parity guard: never confirm a booking when captured amount differs from ordered amount.
          // Runs above the SUCCEEDED short-circuit so a redelivered mismatch is
          // still caught; remediation stays behind `!alreadyProcessed` so it never refunds twice.
          if (
            gatewayAmountPaise !== undefined &&
            gatewayAmountPaise !== payment.amountPaise
          ) {
            reportSentryError(
              new Error(
                `Capture amount mismatch for ${paymentIntentId}: gateway=${gatewayAmountPaise} expected=${payment.amountPaise}`,
              ),
              {
                subsystem: "payments",
                level: "fatal",
                contexts: {
                  payment: {
                    paymentIntentId,
                    paymentId: payment.id,
                    userId: payment.userId,
                    redelivery: alreadyProcessed,
                  },
                },
              },
            );
            if (alreadyProcessed) {
              // The first delivery already stamped and auto-refunded; acknowledge
              // the webhook without re-opening the terminal row.
              console.error(
                JSON.stringify({
                  event: "CRITICAL_PAYMENT_AMOUNT_MISMATCH_REDELIVERY",
                  alert_priority: "P1",
                  payment_id: payment.id,
                  payment_intent: paymentIntentId,
                  user_id: payment.userId,
                  gateway_amount_paise: gatewayAmountPaise,
                  expected_amount_paise: payment.amountPaise,
                  action_required:
                    "already auto-refunded by the first delivery; re-verify no second refund is owed",
                  timestamp: new Date().toISOString(),
                }),
              );
              reportSentryMessage(
                "capture amount mismatch on an already-processed payment",
                {
                  subsystem: "payments",
                  expected: true,
                  extra: { paymentIntentId, gatewayAmountPaise },
                },
              );
              return null; // Signal: nothing to do, skip Phase 2
            }
            let trialNotice: StagedNotificationBundle | null = null;
            const stamped = await tx.payment.updateMany({
              where: { id: payment.id, paymentStatus: PaymentStatus.PENDING },
              data: {
                paymentStatus: PaymentStatus.SUCCEEDED,
                ...capturedGatewayId,
                description: autoRefundPendingDescription(
                  gatewayAmountPaise > payment.amountPaise
                    ? `Over-capture surplus of ${gatewayAmountPaise - payment.amountPaise}p on ${paymentIntentId} (capture amount ${gatewayAmountPaise}p ≠ expected ${payment.amountPaise}p)`
                    : `capture amount ${gatewayAmountPaise}p ≠ expected ${payment.amountPaise}p`,
                ),
              },
            });
            if (stamped.count === 0) {
              await reportTerminalCaptureRace({
                db: tx,
                paymentId: payment.id,
                orderId: paymentIntentId,
                observedStatus: payment.paymentStatus,
                reason: `capture amount ${gatewayAmountPaise}p ≠ expected ${payment.amountPaise}p`,
              });
            } else {
              await parkCapture();
              trialNotice = await releaseRefusedHold(tx, payment);
            }
            console.error(
              JSON.stringify({
                event: "CRITICAL_PAYMENT_AMOUNT_MISMATCH",
                alert_priority: "P1",
                payment_id: payment.id,
                payment_intent: paymentIntentId,
                user_id: payment.userId,
                gateway_amount_paise: gatewayAmountPaise,
                expected_amount_paise: payment.amountPaise,
                action_required:
                  "auto-refund attempted; reconcile only if it failed",
                timestamp: new Date().toISOString(),
              }),
            );
            return {
              outcome: "amount_mismatch",
              paymentId: payment.id,
              gatewayAmountPaise,
              expectedAmount: payment.amountPaise,
              trialNotice,
            };
          }

          // Redelivered webhook whose amount agrees with what was booked (parity ran above).
          if (alreadyProcessed) {
            console.log(
              `Payment ${paymentIntentId} has already been processed.`,
            );
            reportSentryMessage("Payment webhook idempotency short-circuit", {
              subsystem: "payments",
              expected: true,
              extra: { paymentIntentId },
            });
            return null; // Signal: already processed, skip Phase 2
          }

          let refusal: {
            error: unknown;
            reason: string;
            outcome: string;
          } | null = null;
          if (payment.appointmentId) {
            // A booking that exists is confirmed from its own rows, never from the notes.
            const booked = await tx.appointment.findUnique({
              where: { id: payment.appointmentId },
              select: {
                appointmentType: true,
                trial: { select: { id: true } },
              },
            });
            if (booked) {
              metadata.appointmentType = booked.appointmentType;
              delete metadata.trialId;
              if (booked.appointmentType === AppointmentsType.TRIAL) {
                if (booked.trial) {
                  metadata.trialId = booked.trial.id;
                } else {
                  const reason = `Trial booking ${payment.appointmentId} has no trial`;
                  refusal = {
                    error: new Error(reason),
                    reason,
                    outcome: "booking NOT confirmed",
                  };
                }
              }
            }
          } else {
            try {
              validateWebhookMetadata(metadata);
            } catch (validationError) {
              if (recoverable) throw validationError;
              const errorMessage =
                validationError instanceof ZodError
                  ? validationError.issues
                      .map((e) => `${e.path.join(".")}: ${e.message}`)
                      .join("; ")
                  : validationError instanceof Error
                    ? validationError.message
                    : String(validationError);
              refusal = {
                error: validationError,
                reason: `Metadata validation failed: ${errorMessage}`,
                outcome: "appointment NOT created",
              };
            }
          }

          if (refusal) {
            reportSentryError(refusal.error, {
              subsystem: "payments",
              level: "fatal",
              contexts: {
                payment: {
                  paymentIntentId,
                  paymentId: payment.id,
                  userId: payment.userId,
                },
              },
            });
            console.error(
              `❌ Capture parked for payment ${paymentIntentId}:`,
              refusal.reason,
            );

            // The parked row keeps its capture time: its recovery splits the seat by the team at this instant.
            const recoveryStamped = await tx.payment.updateMany({
              where: { id: payment.id, paymentStatus: PaymentStatus.PENDING },
              data: {
                paymentStatus: PaymentStatus.SUCCEEDED,
                ...capturedGatewayId,
                capturedAt: new Date(),
                description: `REQUIRES_MANUAL_RECOVERY: ${refusal.reason}. Customer charged but ${refusal.outcome}.`,
              },
            });
            if (recoveryStamped.count === 0) {
              await reportTerminalCaptureRace({
                db: tx,
                paymentId: payment.id,
                orderId: paymentIntentId,
                observedStatus: payment.paymentStatus,
                reason: refusal.reason,
              });
            } else {
              await parkCapture();
              // One operator event per parked payment: only the delivery whose stamp won writes it.
              await recordSystemErrorSafe({
                organizationId: null,
                category: "PAYMENT",
                summary: payment.appointmentId
                  ? `Capture for payment ${payment.id} parked; booking ${payment.appointmentId} is unconfirmed`
                  : `Capture for payment ${payment.id} parked; no booking was created`,
                err: new Error(refusal.reason),
                context: {
                  paymentId: payment.id,
                  appointmentId: payment.appointmentId,
                  paymentIntent: paymentIntentId,
                  gatewayPaymentId: gatewayPaymentId ?? null,
                  amountPaise: gatewayAmountPaise ?? payment.amountPaise,
                  reason: refusal.reason,
                },
                correlationId: `parked-capture:${payment.id}`,
                db: tx,
                // Reported to Sentry above, once.
                skipSentry: true,
              });
            }

            console.error(
              JSON.stringify({
                event: payment.appointmentId
                  ? "CRITICAL_PAYMENT_BOOKING_UNCONFIRMED"
                  : "CRITICAL_PAYMENT_WITHOUT_APPOINTMENT",
                alert_priority: "P1",
                payment_id: payment.id,
                appointment_id: payment.appointmentId,
                payment_intent: paymentIntentId,
                user_id: payment.userId,
                user_email: payment.user.email,
                amount: payment.amountPaise,
                currency: SETTLEMENT_CURRENCY,
                error: refusal.reason,
                action_required: payment.appointmentId
                  ? "IMMEDIATE: confirm the existing booking by hand or refund in full"
                  : "IMMEDIATE: Manual appointment creation or full refund required",
                dashboard_url: `${getAppUrl()}/dashboard/admin/payments/${payment.id}`,
                timestamp: new Date().toISOString(),
              }),
            );

            return null;
          }
          // A forecast made for another type than the booking's is not used.
          const preplanned =
            plannedForType === metadata.appointmentType
              ? preplannedEarnings
              : null;

          // The capture instant: stamped on the payment, and the time its
          // split reads the team at. A recovered capture keeps its own.
          const capturedAt = recoverable
            ? (payment.capturedAt ?? payment.createdAt)
            : new Date();
          const confirmed = recoverable
            ? { count: 1 }
            : await tx.payment.updateMany({
                where: { id: payment.id, paymentStatus: PaymentStatus.PENDING },
                data: {
                  paymentStatus: PaymentStatus.SUCCEEDED,
                  ...capturedGatewayId,
                  capturedAt,
                },
              });
          if (confirmed.count === 0) {
            casMiss();
            await reportTerminalCaptureRace({
              db: tx,
              paymentId: payment.id,
              orderId: paymentIntentId,
              observedStatus: payment.paymentStatus,
              reason:
                "capture arrived after the payment reached a terminal state",
            });
            return null;
          }

          let appointment;
          if (payment.appointmentId) {
            appointment = await tx.appointment.findUnique({
              where: { id: payment.appointmentId },
            });

            console.log(
              JSON.stringify({
                event: "webhook_confirming_existing_appointment",
                paymentIntent: paymentIntentId,
                appointmentId: payment.appointmentId,
                timestamp: new Date().toISOString(),
              }),
            );
          } else {
            appointment = await createAppointmentFromWebhook(
              tx,
              metadata,
              payment,
            );

            // A full event refuses the seat (null) rather than oversell. That
            // is a release Phase 2 refunds, not a throw: a throw would roll the
            // SUCCEEDED stamp back and the gateway would re-drive forever.
            if (!appointment) {
              // The pending-refund marker rides this transaction, so a Phase 2
              // refund that dies at the gateway is still re-driven.
              await tx.payment.update({
                where: { id: payment.id },
                data: {
                  description: autoRefundPendingDescription(
                    `capture could not be seated — ${metadata.appointmentType.toLowerCase()} ${metadata.eventId} is full`,
                  ),
                },
              });
              await parkCapture();
              return {
                outcome: "captured_after_release",
                paymentId: payment.id,
                releasedBy: `event full (${metadata.appointmentType.toLowerCase()} ${metadata.eventId})`,
              };
            }

            console.log(
              JSON.stringify({
                event: "webhook_creating_new_appointment",
                paymentIntent: paymentIntentId,
                appointmentId: appointment.id,
                appointmentType: metadata.appointmentType,
                timestamp: new Date().toISOString(),
              }),
            );
          }

          if (!appointment) {
            throw new Error("Failed to create or find appointment");
          }

          // One instant for the started check, the hold deadline and the overlap re-check.
          const confirmNow = new Date();
          let trialAwaitsPayment = false;
          if (metadata.trialId) {
            // Nobody pays for a trial whose held session already started: the
            // hold is released, the trial cancelled, and the capture refunded.
            const startedHold = await tx.appointmentOccurrence.findFirst({
              where: {
                appointmentId: appointment.id,
                isTentative: true,
                deletedAt: null,
                startsAt: { lte: confirmNow },
              },
              select: { id: true },
            });
            if (startedHold) {
              let cancelledHere = false;
              try {
                await transitionTrial(tx, {
                  reason: "PAID_AFTER_SESSION_STARTED",
                  appointmentId: appointment.id,
                  where: { id: metadata.trialId },
                  to: TrialStatus.CANCELLED,
                  fromIn: [TrialStatus.AWAITING_PAYMENT],
                  data: { pendingPaymentUrl: null, paymentDueAt: null },
                });
                cancelledHere = true;
              } catch (err) {
                if (!(err instanceof IllegalTransitionError)) throw err;
              }
              await transitionOccurrenceCompletion(tx, {
                actorUserId: null,
                reason: "PAID_AFTER_SESSION_STARTED",
                where: {
                  appointmentId: appointment.id,
                  isTentative: true,
                  deletedAt: null,
                },
                to: OccurrenceCompletionStatus.CANCELLED,
                data: { deletedAt: new Date() },
                allowZero: true,
              });
              await tx.payment.update({
                where: { id: payment.id },
                data: {
                  description: autoRefundPendingDescription(
                    `trial ${metadata.trialId} was paid after its session started`,
                  ),
                },
              });
              await parkCapture();
              return {
                outcome: "captured_after_release",
                paymentId: payment.id,
                releasedBy: `trial session started before payment (${metadata.trialId})`,
                // Only the door that cancelled the trial announces it.
                trialNotice: cancelledHere
                  ? await stageTrialCaptureCancelledNotice(tx, metadata.trialId)
                  : null,
              };
            }

            const trial = await tx.trial.findUnique({
              where: { id: metadata.trialId },
              select: { status: true, paymentId: true },
            });
            trialAwaitsPayment = trial?.status === TrialStatus.AWAITING_PAYMENT;
            if (!trialAwaitsPayment) {
              console.log(
                JSON.stringify({
                  event: "webhook_trial_not_awaiting_payment",
                  paymentIntent: paymentIntentId,
                  trialId: metadata.trialId,
                  timestamp: new Date().toISOString(),
                }),
              );
              const alreadyOurs =
                trial?.paymentId === payment.id
                  ? trial.status === TrialStatus.SCHEDULED
                  : trial?.status === TrialStatus.SCHEDULED &&
                    trial.paymentId === null;
              if (!alreadyOurs) {
                await tx.payment.update({
                  where: { id: payment.id },
                  data: {
                    description: `Auto-refund pending: capture landed on a ${trial?.status ?? "missing"} trial. Booking NOT confirmed.`,
                  },
                });
                await parkCapture();
                return {
                  outcome: "captured_after_release",
                  paymentId: payment.id,
                  releasedBy: `trial ${trial?.status ?? "missing"}`,
                };
              }
            }
          }

          const holdExpired =
            payment.paymentStatus === PaymentStatus.PENDING &&
            payment.expiresAt !== null &&
            payment.expiresAt < confirmNow;

          // A seat hold still live when the gateway took the money is honoured.
          const capture = await captureClock(tx, {
            evidence: options?.captureTime,
            expiresAt: payment.expiresAt,
            now: confirmNow,
            orderId: paymentIntentId,
            gatewayPaymentId: gatewayPaymentId ?? payment.gatewayPaymentId,
            paymentCreatedAt: payment.createdAt,
          });

          const confirmResult = await confirmExistingAppointment(
            tx,
            appointment.id,
            payment.userId,
            {
              holdExpired,
              now: confirmNow,
              paidInsideHold: capture.paidInsideHold,
              paidAt: capture.paidAt,
              assertTimeLocked: (sessions) => {
                if (!timeLocked || !coversSessions(held, sessions)) {
                  throw new CaptureLockBusyError(paymentIntentId);
                }
              },
            },
          );

          console.log(
            `✅ Payment ${paymentIntentId} processed successfully. Appointment ID: ${appointment.id}`,
          );

          const blocked =
            confirmResult.capturedAfterTerminal ||
            confirmResult.doubleBookingBlocked;
          let earningsCreatedInPhase1 = false;
          let startedNotice: StagedRequestExpiredNotice | null = null;
          let startedSessionOwed: RefundOwedMarker | null = null;
          if (blocked) {
            await tx.payment.update({
              where: { id: payment.id },
              data: {
                description: autoRefundPendingDescription(
                  refusedConfirmationNote(confirmResult),
                ),
              },
            });
            await parkCapture();
            // The loser's hold dies with the capture commit, so no sweep can confirm it while the refund is pending.
            if (
              confirmResult.doubleBookingBlocked &&
              !confirmResult.trialClosed
            ) {
              await cleanupFailedPaymentAppointment(tx, appointment.id);
            }
            if (confirmResult.sessionStarted) {
              startedNotice = await stageStartedBeforePaymentNotice(
                tx,
                appointment.id,
              );
            }
          } else {
            // After the re-check, so a blocked trial never reads as scheduled in its history.
            if (metadata.trialId && trialAwaitsPayment) {
              await scheduleTrialAtCapture(tx, {
                trialId: metadata.trialId,
                appointmentId: appointment.id,
                paymentId: payment.id,
              });
            }
            // Outside the savepoint: the booking confirms even when earnings
            // defer, and the deferred retry must not see the cash as parked.
            if (recoverable) {
              await releaseUnappliedReceipt(tx, payment.id);
            }
            // A 1:1 booking's seats carry the payment that funds them, so a
            // settled refund of it ends them REFUNDED; an event seat links at checkout.
            if (ONE_TO_ONE_TYPES.has(appointment.appointmentType)) {
              await linkParticipantsToPayment(tx, appointment.id, payment.id);
            }
            await tx.$executeRaw`SAVEPOINT sp_phase1_earnings`;
            try {
              const resolvedInTx =
                preplanned?.resolvedPayment ??
                (await resolvePaymentForEarnings(
                  { id: payment.id },
                  metadata.appointmentType,
                  tx,
                ));
              if (resolvedInTx) {
                await createEarningsFromPayment({
                  payment: resolvedInTx.paymentForEarnings,
                  appointmentType: resolvedInTx.earningsAppointmentType,
                  teamAt: capturedAt,
                  tx,
                  preplanned: preplanned ?? undefined,
                });
                earningsCreatedInPhase1 = true;
                console.log(
                  `💰 Earnings record created atomically in Phase 1 for payment ${payment.id}, expert ${resolvedInTx.expertProfileId}`,
                );
              }
              await tx.$executeRaw`RELEASE SAVEPOINT sp_phase1_earnings`;
            } catch (phase1EarningsErr) {
              await tx.$executeRaw`ROLLBACK TO SAVEPOINT sp_phase1_earnings`.catch(
                () => undefined,
              );
              const isRetryableSerialization =
                phase1EarningsErr instanceof
                  Prisma.PrismaClientKnownRequestError &&
                phase1EarningsErr.code === "P2034";
              // A lock timeout fails the whole capture, so its door retries it later.
              if (
                isRetryableSerialization ||
                isLockTimeout(phase1EarningsErr)
              ) {
                throw phase1EarningsErr;
              }
              console.warn(
                `⚠️ Phase 1 earnings creation failed for payment ${payment.id}; deferring to Phase 2:`,
                phase1EarningsErr,
              );
              earningsCreatedInPhase1 = false;
            }
            await recordReferralCaptureInSavepoint(tx, {
              paymentId: payment.id,
              expertProfileId: async () =>
                preplanned?.resolvedPayment.expertProfileId ??
                (
                  await resolvePaymentForEarnings(
                    { id: payment.id },
                    metadata.appointmentType,
                    tx,
                  )
                )?.expertProfileId,
            });
          }
          // After the earnings, so an owed session holds them until it is returned.
          if (!blocked && confirmResult.startedBeforePayment) {
            startedSessionOwed = await oweStartedSessions(
              tx,
              payment,
              confirmResult.startedBeforePayment,
            );
          }
          const appointmentForEmails = blocked
            ? null
            : await loadAppointmentForEmails(tx, appointment.id);
          const successEmail = appointmentForEmails
            ? await stagePaymentSuccessEmail(
                tx,
                payment,
                appointmentForEmails,
                metadata.appointmentType,
                preRenderedSuccessEmail,
              )
            : null;
          const bookedEmails = appointmentForEmails
            ? await stageBookedEmails(
                tx,
                payment,
                appointmentForEmails,
                metadata.appointmentType,
                preRenderedBookedEmails,
              )
            : [];
          const stageBellsRan = Boolean(
            appointmentForEmails && tx.notificationOutbox,
          );
          const stagedBells =
            stageBellsRan && appointmentForEmails
              ? await stagePaymentSuccessBells(
                  tx,
                  payment,
                  appointmentForEmails,
                  metadata.appointmentType,
                )
              : [];
          let credits: CreditsApplied | null = null;
          if (noticeCredits && !blocked) {
            credits =
              preCredits?.paymentId === payment.id
                ? preCredits.applied
                : await readCreditsApplied(tx, {
                    userId: payment.userId,
                    paymentId: payment.id,
                    appointmentType: metadata.appointmentType,
                  });
          }
          const creditNotices = credits
            ? await stageCreditsApplied(tx, credits, preCreditsEmail)
            : {};

          // A held seat becomes paid by the payment row alone, which writes no history row.
          await markChatDirty(tx, [
            { scope: "APPOINTMENT", scopeId: appointment.id },
          ]);
          return {
            outcome: "confirmed",
            paymentId: payment.id,
            appointmentId: appointment.id,
            appointmentType: metadata.appointmentType,
            userId: payment.userId,
            userName: payment.user.name,
            amount: payment.amountPaise,
            currency: SETTLEMENT_CURRENCY,
            capturedAfterTerminal: confirmResult.capturedAfterTerminal,
            doubleBookingBlocked: confirmResult.doubleBookingBlocked ?? false,
            seatReleased: confirmResult.seatReleased ?? false,
            sessionStarted: confirmResult.sessionStarted ?? false,
            startedNotice,
            trialNotice: confirmResult.trialClosed?.notice ?? null,
            earningsCreatedInPhase1,
            appointmentForEmails,
            successEmail,
            bookedEmails,
            stagedBells,
            stageBellsRan,
            creditNotices,
            startedSessionOwed,
          };
        },
        {
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
          maxWait: 10_000,
          timeout: 15_000,
        },
      );
    });
  } catch (err) {
    // Legacy capture overlapping a confirmed booking (GiST) or one being written now (time lock); convert to SUCCEEDED + auto-refund.
    if (
      !isExclusionViolation(err) &&
      !(err instanceof LegacyHostTimeHeldError)
    ) {
      throw err;
    }
    const loser = await prisma.payment.findUnique({
      where: { paymentIntent: paymentIntentId },
      select: {
        id: true,
        paymentStatus: true,
        amountPaise: true,
        appointment: { select: { id: true, trial: { select: { id: true } } } },
      },
    });
    if (!loser) throw err;
    let trialNotice: StagedNotificationBundle | null = null;
    const restamped = await prisma.$transaction(async (tx) => {
      const stamped = await tx.payment.updateMany({
        where: { id: loser.id, paymentStatus: PaymentStatus.PENDING },
        data: {
          paymentStatus: PaymentStatus.SUCCEEDED,
          ...capturedGatewayId,
          capturedAt: new Date(),
          description: autoRefundPendingDescription(
            "legacy-shape capture overlapped a confirmed booking (occurrence_no_confirmed_overlap)",
          ),
        },
      });
      if (stamped.count === 1) {
        await postUnappliedReceipt(tx, {
          paymentId: loser.id,
          capturedPaise: gatewayAmountPaise ?? loser.amountPaise,
        });
        if (loser.appointment?.trial) {
          trialNotice = (
            await closeTrialAtCapture(tx, {
              trialId: loser.appointment.trial.id,
              appointmentId: loser.appointment.id,
              reason: TRIAL_TIME_TAKEN_REASON,
            })
          ).notice;
        }
      }
      return stamped;
    });
    if (restamped.count === 0) {
      await reportTerminalCaptureRace({
        db: prisma,
        paymentId: loser.id,
        orderId: paymentIntentId,
        observedStatus: loser.paymentStatus,
        reason:
          "legacy-shape capture overlapped a confirmed booking (occurrence_no_confirmed_overlap)",
      });
      return null;
    }
    void recordSystemErrorSafe({
      organizationId: null,
      category: "PAYMENT",
      summary: `Legacy-shape capture ${paymentIntentId} overlapped a confirmed booking — auto-refunding`,
      err: err instanceof Error ? err : new Error(String(err)),
      context: { paymentIntentId, paymentId: loser.id },
    });
    if (trialNotice) {
      await flushNotificationsAfter(trialNotice, "capture.trial-cancelled");
    }
    try {
      const outcome = await refundPayment({
        paymentId: loser.id,
        reason: "legacy capture overlapped a confirmed booking",
        initiatedByUserId: null,
      });
      if (outcome?.status !== "PENDING") {
        await replacePendingAutoRefundMarker(
          loser.id,
          () =>
            "Auto-refunded: legacy-shape capture overlapped a confirmed booking — booking NOT confirmed.",
        );
      }
    } catch (refundError) {
      reportSentryError(refundError, { subsystem: "payments" });
      console.error(
        "Failed to auto-refund GiST-overlap legacy capture; retry-auto-refunds re-drives its marker:",
        refundError,
      );
    }
    return null;
  }

  if (!txResult) return null;
  if (
    txResult.outcome === "parked_unapplied" ||
    txResult.outcome === "parked_not_inr"
  ) {
    return txResult.outcome;
  }

  if (txResult.outcome === "amount_mismatch") {
    if (txResult.trialNotice) {
      await flushNotificationsAfter(
        txResult.trialNotice,
        "capture.trial-cancelled",
      );
    }
    const refundablePaise = Math.min(
      txResult.gatewayAmountPaise,
      txResult.expectedAmount,
    );
    const surplusPaise = txResult.gatewayAmountPaise - refundablePaise;
    if (surplusPaise > 0) {
      // Log surplus audit event before attempting gateway refund so transient errors never drop it.
      void recordSystemErrorSafe({
        organizationId: null,
        category: "PAYMENT",
        summary: `Over-capture surplus of ${surplusPaise}p on payment ${txResult.paymentId} requires operator refund`,
        err: new Error("OVERCAPTURE_SURPLUS_RECOVERY"),
        context: {
          paymentId: txResult.paymentId,
          gatewayAmountPaise: txResult.gatewayAmountPaise,
          expectedAmount: txResult.expectedAmount,
          surplusPaise,
        },
      });
    }
    try {
      const outcome = await refundPayment({
        paymentId: txResult.paymentId,
        amountPaise: refundablePaise,
        reason: "capture amount mismatch",
        initiatedByUserId: null,
      });
      if (outcome?.status !== "PENDING") {
        const { gatewayAmountPaise: capturedPaise, expectedAmount } = txResult;
        await replacePendingAutoRefundMarker(txResult.paymentId, () =>
          surplusPaise > 0
            ? `REQUIRES_MANUAL_RECOVERY: Over-capture surplus of ${surplusPaise}p on ${paymentIntentId} (refunded ${refundablePaise}p of ${capturedPaise}p captured). Booking NOT confirmed.`
            : `Auto-refunded: capture amount ${capturedPaise}p ≠ expected ${expectedAmount}p. Booking NOT confirmed.`,
        );
      }
    } catch (refundError) {
      reportSentryError(refundError, {
        subsystem: "payments",
        contexts: {
          payment: {
            paymentId: txResult.paymentId,
            gatewayAmountPaise: txResult.gatewayAmountPaise,
            expectedAmount: txResult.expectedAmount,
          },
        },
      });
      console.error(
        "Failed to auto-refund amount-mismatch capture; retry-auto-refunds re-drives its marker (Phase 2):",
        refundError,
      );
    }
    return txResult.outcome;
  }

  if (txResult.outcome === "captured_after_release") {
    try {
      // A deferring caller refunds through `refundLateCapture` and reports the failure itself.
      if (!options?.deferLateCaptureRefund) {
        await refundLateCapture({
          paymentId: txResult.paymentId,
          amountPaise: gatewayAmountPaise,
          releasedBy: txResult.releasedBy,
          gatewayPaymentId,
        });
      }
    } catch (refundError) {
      reportSentryError(refundError, {
        subsystem: "payments",
        contexts: { payment: { paymentId: txResult.paymentId } },
      });
      void recordSystemErrorSafe({
        organizationId: null,
        category: "PAYMENT",
        summary: `Capture after hold release (${txResult.releasedBy}) could not be auto-refunded — refund by hand`,
        err: new Error("CAPTURE_AFTER_RELEASE_REFUND_FAILED"),
        context: { paymentId: txResult.paymentId },
      });
    }
    if (txResult.trialNotice) {
      await flushNotificationsAfter(
        txResult.trialNotice,
        "capture.trial-cancelled",
      );
    }
    return txResult.outcome;
  }

  // Before the refund and independent of it, as the started notice below is.
  if (txResult.trialNotice) {
    await flushNotificationsAfter(
      txResult.trialNotice,
      "capture.trial-cancelled",
    );
  }

  if (txResult.capturedAfterTerminal) {
    // Before the refund and independent of it: the notice committed with the
    // capture, so a refund failure (re-driven later) never leaves it unsent.
    if (txResult.sessionStarted) {
      await (txResult.startedNotice
        ? attemptStagedRequestExpired(
            txResult.startedNotice,
            EMAIL_BUDGET_MS.WEBHOOK,
          )
        : notifyStartedBeforePayment(txResult.appointmentId));
    }
    try {
      const outcome = txResult.seatReleased
        ? await refundBookingPayment({
            paymentId: txResult.paymentId,
            reason: "capture after seat release",
            initiatedByUserId: null,
            dedupeKey: `capture-unseated:${txResult.paymentId}`,
          })
        : await refundPayment({
            paymentId: txResult.paymentId,
            reason: txResult.sessionStarted
              ? "capture after the session started"
              : "capture after cancellation",
            initiatedByUserId: null,
          });
      if (outcome?.status !== "PENDING") {
        await settleAutoRefundMarker(txResult.paymentId);
      }
    } catch (refundError) {
      reportSentryError(refundError, { subsystem: "payments" });
      console.error(
        "Failed to auto-refund capture-after-cancellation (Phase 2):",
        refundError,
      );
    }
    return txResult.outcome;
  }

  if (txResult.doubleBookingBlocked) {
    try {
      const outcome = await refundPayment({
        paymentId: txResult.paymentId,
        reason: DOUBLE_BOOKING_BLOCKED_NOTE,
        initiatedByUserId: null,
      });
      if (outcome?.status !== "PENDING") {
        await settleAutoRefundMarker(txResult.paymentId);
      }
    } catch (refundError) {
      reportSentryError(refundError, {
        subsystem: "payments",
        contexts: {
          booking: {
            paymentId: txResult.paymentId,
            appointmentId: txResult.appointmentId,
          },
        },
      });
      console.error(
        "Failed to auto-refund double-booking loser; retry-auto-refunds re-drives its marker (Phase 2):",
        refundError,
      );
    }
    return txResult.outcome;
  }

  // Phase 2: Post-commit concurrent flush of staged emails & Novu bells, earnings fallback, invoice, and Stream channels.
  await Promise.allSettled([
    ...(txResult.successEmail
      ? [
          attemptEmail(
            txResult.successEmail.staged,
            txResult.successEmail.message,
            "PAYMENT_SUCCESS",
            { budgetMs: EMAIL_BUDGET_MS.WEBHOOK },
          ),
        ]
      : []),
    ...(txResult.bookedEmails.length > 0
      ? [
          attemptStaged(
            txResult.bookedEmails,
            "APPOINTMENT_BOOKED",
            EMAIL_BUDGET_MS.WEBHOOK,
          ),
        ]
      : []),
    ...txResult.stagedBells.map((bell) => attemptTrigger(bell)),
  ]);

  const { paymentId, appointmentId, userId, userName, amount, currency } =
    txResult;

  if (!txResult.earningsCreatedInPhase1) {
    try {
      const resolved = await resolvePaymentForEarnings(
        { id: paymentId },
        metadata.appointmentType,
      );

      if (resolved) {
        // A retry splits by the capture the row carries, never by now.
        await createEarningsFromPayment({
          payment: resolved.paymentForEarnings,
          appointmentType: resolved.earningsAppointmentType,
          teamAt:
            resolved.paymentForEarnings.capturedAt ??
            resolved.paymentForEarnings.createdAt,
        });

        console.log(
          `💰 Earnings record created for payment ${paymentId}, expert ${resolved.expertProfileId}`,
        );
      }
    } catch (earningsError) {
      reportSentryError(earningsError, {
        subsystem: "payments",
        extra: { paymentId, appointmentId, userId, path: "webhook" },
      });
      await recordSystemError({
        category: "PAYOUT",
        summary: `Earnings + booking journal not written for committed payment ${paymentId} (webhook path)`,
        err: earningsError,
        correlationId: paymentId,
        context: { paymentId, appointmentId, userId, path: "webhook" },
      });
      console.error(
        `⚠️ Failed to create earnings for payment ${paymentId}:`,
        earningsError,
      );
    }
  }

  await mintConsumerInvoiceBestEffort({ paymentId });

  // Never throws: a refund that fails here is left to the owed-refund sweep.
  if (txResult.startedSessionOwed) {
    await driveRefundOwed(txResult.startedSessionOwed);
  }

  await flushNotificationsAfter(
    txResult.creditNotices,
    "referral.credits_applied",
  );

  if (!txResult.stageBellsRan) {
    try {
      const appointmentForNotif = await resolveAppointmentNotificationContext(
        appointmentId,
        txResult.appointmentForEmails,
      );

      const expertProfileData =
        appointmentForNotif?.consultation?.consultationPlan?.expertProfile ||
        appointmentForNotif?.mentorship?.mentorshipPlan?.expertProfile ||
        appointmentForNotif?.webinar?.webinarPlan?.expertProfile ||
        appointmentForNotif?.class?.classPlan?.expertProfile ||
        appointmentForNotif?.trial?.mentorshipPlan?.expertProfile;

      const expertNameForNotif = expertProfileData?.user?.name || "Expert";
      const expertUserId = expertProfileData?.user?.id;

      const resolvedPlanTitle = planTitleOrSessionLabel(
        appointmentForNotif?.consultation?.consultationPlan?.title ??
          appointmentForNotif?.mentorship?.mentorshipPlan?.title ??
          appointmentForNotif?.webinar?.webinarPlan?.title ??
          appointmentForNotif?.class?.classPlan?.title ??
          appointmentForNotif?.trial?.mentorshipPlan?.title ??
          null,
        metadata.appointmentType,
      );

      const orgId = appointmentForNotif?.organizationId ?? null;
      const scope = notificationScope(
        orgId,
        appointmentForNotif?.organization?.name,
      );
      const dashboardUrl = notificationHref(orgId, "appointments");

      const notifications: Promise<unknown>[] = [];

      notifications.push(
        Promise.resolve(
          notifyPaymentSuccess(userId, {
            ...scope,
            amount,
            currency,
            expertName: expertNameForNotif,
            appointmentType: metadata.appointmentType,
            planTitle: resolvedPlanTitle,
            dashboardUrl,
          }),
        ),
      );

      const notifUserIds = [userId];
      // The host side of a webinar or class seat hears once a day instead.
      const isEventSeat = Boolean(
        appointmentForNotif?.webinar || appointmentForNotif?.class,
      );
      if (expertUserId && expertUserId !== userId && !isEventSeat) {
        notifUserIds.push(expertUserId);
      }

      // The next session, else the first: a late joiner is not given a past date.
      const earliestLive = (from?: Date) =>
        prisma.appointmentOccurrence.findFirst({
          where: {
            appointmentId,
            ...liveOccurrenceWhere,
            ...(from ? { startsAt: { gt: from } } : {}),
          },
          orderBy: { startsAt: "asc" },
          select: { startsAt: true },
        });
      const firstSlot =
        (await earliestLive(new Date())) ?? (await earliestLive());
      if (!firstSlot?.startsAt) {
        console.log(
          JSON.stringify({
            event: "appointment_booked_notification_skipped_no_slots",
            appointmentId,
            paymentId,
            timestamp: new Date().toISOString(),
          }),
        );
      } else {
        notifications.push(
          Promise.resolve(
            notifyAppointmentBooked(notifUserIds, {
              ...scope,
              appointmentId,
              dateTime: firstSlot.startsAt.toISOString(),
              appointmentType: metadata.appointmentType,
              expertName: expertNameForNotif,
              learnerName: userName || "User",
              planTitle: resolvedPlanTitle,
              dashboardUrl,
            }),
          ),
        );
      }

      await Promise.allSettled(
        notifications.map((notification, i) =>
          withPhase2Deadline(notification, `novu-trigger[${i}] ${paymentId}`),
        ),
      );
    } catch (novuError) {
      reportSentryError(novuError, { subsystem: "payments", level: "warning" });
      console.error(
        `⚠️ Failed to send Novu notifications for payment ${paymentId}:`,
        novuError,
      );
    }
  }

  // The mark committed with the payment; chat is best effort now and the chat job's otherwise.
  void (async () => {
    try {
      // Without Stream's keys the chat job folds the mark; nothing here would reach Stream.
      if (!isStreamConfigured()) return;
      const { reconcileChatScopeNow } =
        await import("@/lib/stream/chat-channel/reconcile");
      await reconcileChatScopeNow("APPOINTMENT", appointmentId);
      const { addPaidSeatsToOpenCalls } =
        await import("@/lib/meetings/seat-call-members");
      await addPaidSeatsToOpenCalls(appointmentId);
    } catch (error) {
      // Detached from the response: a rejection here would be unhandled.
      reportSentryError(error, {
        subsystem: "stream",
        op: "handlePaymentSuccess.seatCallMembers",
        level: "warning",
        extra: { appointmentId },
      });
    }
  })();
  return txResult.outcome;
}

export async function handlePaymentFailure(
  paymentIntentId: string,
  failureReason?: string,
  gatewayPaymentId?: string,
) {
  let preRenderedFailedEmail: RenderedEmail | null | undefined;
  try {
    const prePayment = await prisma.payment.findUnique({
      where: { paymentIntent: paymentIntentId },
      select: {
        id: true,
        paymentStatus: true,
        appointmentId: true,
        amountPaise: true,
        expiresAt: true,
        user: { select: { email: true, name: true } },
      },
    });
    if (
      prePayment &&
      prePayment.paymentStatus === PaymentStatus.PENDING &&
      (!prePayment.expiresAt || prePayment.expiresAt <= new Date()) &&
      prePayment.appointmentId
    ) {
      preRenderedFailedEmail = await preparePaymentFailedEmail(
        { ...prePayment, failureReason, currency: SETTLEMENT_CURRENCY },
        prisma,
      );
    }
  } catch {
    preRenderedFailedEmail = undefined;
  }

  const failInTx = async (tx: Tx) => {
    const expertUserSelect = {
      select: {
        expertProfile: {
          select: { user: { select: { id: true, name: true } } },
        },
      },
    } as const;
    const payment = await tx.payment.findUnique({
      where: { paymentIntent: paymentIntentId },
      select: {
        id: true,
        paymentStatus: true,
        userId: true,
        appointmentId: true,
        amountPaise: true,
        expiresAt: true,
        user: { select: { email: true, name: true } },
        appointment: {
          select: {
            id: true,
            appointmentType: true,
            consultation: {
              select: { consultationPlan: expertUserSelect },
            },
            mentorship: {
              select: { mentorshipPlan: expertUserSelect },
            },
          },
        },
      },
    });

    if (!payment) {
      console.warn(
        `Payment record not found for failed intent: ${paymentIntentId}`,
      );
      reportSentryMessage("Payment failure webhook: payment not found", {
        subsystem: "payments",
        level: "warning",
        extra: { paymentIntentId },
      });
      return;
    }

    if (payment.paymentStatus === PaymentStatus.FAILED) {
      console.log(
        `Payment ${paymentIntentId} has already been marked as failed.`,
      );
      reportSentryMessage("Payment failure webhook idempotency short-circuit", {
        subsystem: "payments",
        expected: true,
        extra: { paymentIntentId },
      });
      return;
    }

    if (payment.paymentStatus === PaymentStatus.SUCCEEDED) {
      console.warn(
        `Payment ${paymentIntentId} already SUCCEEDED. Ignoring late failure webhook.`,
      );
      reportSentryMessage(
        "Payment failure webhook arrived after SUCCEEDED — ignored",
        {
          subsystem: "payments",
          expected: true,
          level: "warning",
          extra: { paymentIntentId },
        },
      );
      return;
    }

    if (payment.paymentStatus === PaymentStatus.EXPIRED) {
      console.log(
        `Payment ${paymentIntentId} already EXPIRED. Ignoring late failure webhook.`,
      );
      reportSentryMessage(
        "Payment failure webhook arrived after EXPIRED — ignored",
        {
          subsystem: "payments",
          expected: true,
          extra: { paymentIntentId },
        },
      );
      return;
    }

    // Keep tentative slot hold and consumed credits intact while the order hold window is still active.
    if (payment.expiresAt && payment.expiresAt > new Date()) {
      // The row's gateway payment id is reserved for the attempt that captures; a failed one is only logged.
      console.warn(
        `[webhook] Payment attempt failed during active hold window for ${paymentIntentId}`,
        { gatewayPaymentId, failureReason },
      );
      return;
    }

    // Conditional on the order and the lapsed deadline just read: a checkout
    // re-minted on the row since is not failed.
    const { count } = await tx.payment.updateMany({
      where: {
        id: payment.id,
        paymentStatus: PaymentStatus.PENDING,
        paymentIntent: paymentIntentId,
        expiresAt: payment.expiresAt,
      },
      data: { paymentStatus: PaymentStatus.FAILED },
    });
    if (count === 0) {
      reportSentryMessage("payment.failed lost the race to a capture", {
        subsystem: "payments",
        expected: true,
        extra: { paymentIntentId },
      });
      return;
    }

    // Credits, the discount use and the org engagement consumed at checkout go back under the same CAS.
    await reverseCreditsForPayment(payment.id, tx);
    await returnDiscountUse(tx, payment.id);
    await reverseBookingUtilization(tx, {
      paymentId: payment.id,
      reason: "Payment failed",
    });

    const freed = payment.appointment
      ? await releaseFailedPaymentHold(tx, payment.appointment, payment.userId)
      : null;

    const failedEmail = await stagePaymentFailedEmail(
      tx,
      { ...payment, failureReason, currency: SETTLEMENT_CURRENCY },
      preRenderedFailedEmail,
    );

    const expertUser =
      payment.appointment?.consultation?.consultationPlan?.expertProfile
        ?.user ||
      payment.appointment?.mentorship?.mentorshipPlan?.expertProfile?.user;

    const expertName = expertUser?.name || "Expert";
    const appointmentType =
      payment.appointment?.appointmentType || "CONSULTATION";

    const bell = await notifyPaymentFailed(
      payment.userId,
      {
        amount: payment.amountPaise,
        currency: SETTLEMENT_CURRENCY,
        expertName,
        appointmentType,
        failureReason: failureReason ?? "",
        retryUrl: `${getAppUrl()}${goHref("client", "payments")}`,
      },
      {
        tx,
        entityRef: `payment:${payment.id}`,
        dedupeKey: `payment:${payment.id}:failed`,
      },
    );

    console.log(
      `📧 Payment failure notification staged for payment ${paymentIntentId}`,
    );
    return { failedEmail, bell: bell?.staged ?? null, freed };
  };
  // A freed seat renders one email per waiter inside, too long for the default 5 s.
  const staged = await prisma.$transaction(failInTx, {
    maxWait: 10_000,
    timeout: 15_000,
  });

  if (staged?.failedEmail) {
    await attemptEmail(
      staged.failedEmail.staged,
      staged.failedEmail.message,
      "PAYMENT_FAILED",
      { budgetMs: EMAIL_BUDGET_MS.WEBHOOK },
    );
  }
  if (staged?.bell) await attemptTrigger(staged.bell);
  await finishSeatOpenedNotices(staged?.freed?.seatOpened);
  await flushBackupInterestNotices(staged?.freed?.holds);
}

/** CAS liveness re-stamp on a class or webinar so a capture after event cancellation is detected. */
async function restampLiveEvent(
  tx: Tx,
  kind: "class" | "webinar",
  id: string,
  appointmentId: string,
): Promise<boolean> {
  const args = {
    reason: "seat payment captured",
    appointmentId,
    where: { id },
    to: "SCHEDULED" as const,
  };
  try {
    if (kind === "class") {
      await transitionClassEvent(tx, { ...args, fromIn: ["SCHEDULED"] });
    } else {
      await transitionWebinarEvent(tx, { ...args, fromIn: ["SCHEDULED"] });
    }
    return true;
  } catch (err) {
    if (err instanceof IllegalTransitionError) return false;
    throw err;
  }
}

const LIVE_REQUEST_STATUSES: ReadonlySet<AppointmentStatus> = new Set([
  AppointmentStatus.PENDING,
  AppointmentStatus.APPROVED_PENDING_PAYMENT,
  AppointmentStatus.APPROVED,
  AppointmentStatus.COMPLETED,
]);

/**
 * What a capture found when it went to confirm the buyer's seat.
 *
 * `confirmed` — a HELD seat was promoted. `duplicate` — the CAS matched
 * nothing because the row is already live (CONFIRMED/ATTENDED): a redelivered
 * capture, which must stay the no-op it has always been. `released` /
 * `missing` — there is no seat left to confirm, so the money bought nothing and
 * has to go back.
 */
type SeatCaptureOutcome =
  | { kind: "confirmed" }
  | { kind: "duplicate" }
  | { kind: "released" }
  | { kind: "missing" };

/**
 * Confirm the buyer's seat, or say why there was nothing to confirm. A zero
 * CAS count re-reads the row in-tx to tell a redelivery from a released seat.
 */
async function confirmSeatAfterCapture(
  tx: Tx,
  args: {
    /** The CAS predicate; narrows the move to the seat's live-from state. */
    casWhere: Prisma.AppointmentParticipantWhereInput;
    /** The same rows without the status narrowing, for the re-read. */
    readWhere: Prisma.AppointmentParticipantWhereInput;
    kind: "class" | "webinar";
    eventId: string;
    appointmentId: string;
    userId: string;
    /** The one clock of this confirmation. */
    now: Date;
    /** The seat's hold lapsed before this capture: it confirms only if a place is still free. */
    holdExpired: boolean;
    /** The gateway took the money while the hold was live: only an ended event or a busy buyer refuses. */
    paidInsideHold: boolean;
    /** When the gateway took the money, read against a sale close; absent, the processing time. */
    paidAt?: (closesAt: Date) => Date;
  },
): Promise<SeatCaptureOutcome> {
  // A HELD seat is promoted only while checkout would still sell it to this
  // buyer; otherwise it is released here and the capture refunded.
  const refusal = await heldSeatRefusal(tx, args);
  const releasedHere =
    refusal !== null &&
    (await transitionParticipant(tx, args.casWhere, "CANCELLED")) > 0;
  if (
    !releasedHere &&
    (await transitionParticipant(tx, args.casWhere, "CONFIRMED", {
      history: { reason: "registered", actorUserId: args.userId },
    })) > 0
  ) {
    await markEventWaitlistBooked(
      tx,
      args.appointmentId,
      args.userId,
      new Date(),
    );
    if (args.kind === "class") {
      await syncExtraSeats(tx, args.appointmentId, args.now);
    }
    return { kind: "confirmed" };
  }
  const fresh = await tx.appointmentParticipant.findFirst({
    where: args.readWhere,
    orderBy: { createdAt: "desc" },
    select: { id: true, status: true, paymentId: true },
  });
  // No row at all is a different problem from a released one — a seat that
  // should exist and does not — but the buyer's answer is the same either way,
  // so it takes the refund path and says so distinctly.
  if (!fresh) {
    await reportUnseatedCapture(tx, {
      kind: args.kind,
      eventId: args.eventId,
      appointmentId: args.appointmentId,
      userId: args.userId,
      reason: `no participant row exists for ${args.userId} on ${args.kind} ${args.eventId}`,
      participantId: null,
      seatStatus: null,
      seatPaymentId: null,
    });
    return { kind: "missing" };
  }
  if (!RELEASED_PARTICIPANT_STATUSES.includes(fresh.status)) {
    // Already CONFIRMED/ATTENDED: the same capture delivered twice. Nothing to
    // move, nothing to return, nothing to say.
    return { kind: "duplicate" };
  }
  await reportUnseatedCapture(tx, {
    kind: args.kind,
    eventId: args.eventId,
    appointmentId: args.appointmentId,
    userId: args.userId,
    reason:
      releasedHere && refusal
        ? refusal
        : `the seat is ${fresh.status} — the buyer left before the payment captured`,
    participantId: fresh.id,
    seatStatus: fresh.status,
    seatPaymentId: fresh.paymentId,
  });
  return { kind: "released" };
}

/** The capture clock of a payment taken after its hold lapsed; undefined for one inside it, or with no clock to judge by. */
function paidAfterHold(args: {
  holdExpired?: boolean;
  paidInsideHold?: boolean;
  paidAt?: (closesAt: Date) => Date;
}): ((closesAt: Date) => Date) | undefined {
  return args.holdExpired && !args.paidInsideHold ? args.paidAt : undefined;
}

/**
 * Why checkout would not sell this seat to this buyer now, or null: a buyer
 * whose account is erased, then the sale rule of the webinar and class checkout
 * handlers (a session ahead, enrolment open), room for a seat whose hold
 * lapsed, then the buyer's own calendar. A seat paid for inside its hold skips
 * the enrolment rule: it is refused only when the buyer is erased, the event is
 * over, it has no place left, or the buyer is busy during a session it bought.
 */
async function heldSeatRefusal(
  tx: Tx,
  args: {
    kind: "class" | "webinar";
    eventId: string;
    appointmentId: string;
    userId: string;
    now: Date;
    holdExpired: boolean;
    paidInsideHold: boolean;
    paidAt?: (closesAt: Date) => Date;
  },
): Promise<string | null> {
  const { kind, eventId, now } = args;
  // First, under a lock on the buyer's row: an erasure either waits for this
  // confirmation and then sees the paid seat, or has committed and is seen here.
  if (await isUserErasedForShare(tx, args.userId)) {
    return "the buyer's account has been erased";
  }
  const sessions = await tx.appointmentOccurrence.findMany({
    where: {
      appointment:
        kind === "webinar" ? { webinarId: eventId } : { classId: eventId },
      deletedAt: null,
    },
    orderBy: { startsAt: "asc" },
    select: {
      ordinal: true,
      startsAt: true,
      endsAt: true,
      completionStatus: true,
      hostCancelledAt: true,
      voidedAt: true,
      seatsSettledAt: true,
      outcome: true,
      outcomeConfirmedAt: true,
    },
  });
  // The session numbers a class seat was sold; null for a webinar, sold whole.
  let sold: readonly number[] | null = null;
  // Sold sessions a late payment gives back: the buyer's calendar is not asked about them.
  let returned: readonly (typeof sessions)[number][] = [];
  if (kind === "webinar") {
    const webinar = await tx.webinar.findUnique({
      where: { id: eventId },
      select: { status: true },
    });
    if (webinar?.status !== "SCHEDULED") {
      return `the webinar is ${webinar?.status ?? "missing"}`;
    }
    const first = sessions.find((s) => !isDeadOccurrence(s));
    if (!first) return "the webinar has no live session";
    if (first.endsAt < now) return "the webinar has ended";
    // Checkout's own sale rule, judged when the gateway took the money; a seat paid inside its hold skips it.
    if (
      !args.paidInsideHold &&
      webinarSaleClosed(
        first.startsAt,
        args.paidAt ? args.paidAt(first.startsAt) : now,
      )
    ) {
      return "the webinar has started";
    }
  } else {
    const batch = await tx.class.findUnique({
      where: { id: eventId },
      select: {
        classPlan: {
          select: {
            pricePaise: true,
            totalSessions: true,
            lateJoinUntilSession: true,
          },
        },
      },
    });
    if (!batch) return "the class is missing";
    // A seat never confirms holding a session settled before its capture: neither run, owed nor refunded to it.
    const seat = await tx.appointmentParticipant.findFirst({
      where: { appointmentId: args.appointmentId, userId: args.userId },
      select: { sessionsSold: true },
    });
    // A class seat is confirmed only with the sessions it was sold stored on it.
    if (seat && seat.sessionsSold.length === 0) {
      return "the seat stores no sessions sold";
    }
    if (seat?.sessionsSold.some((n) => settledWithoutRun(sessions, n))) {
      return "a session the seat was sold was settled before the capture";
    }
    sold = seat?.sessionsSold ?? null;
    const last = sessions.findLast((s) => s.completionStatus !== "CANCELLED");
    if (last && last.endsAt < now) return "the class has ended";
    if (args.paidInsideHold) {
      if (!last) return "the class has no session ahead";
    } else {
      const plan = {
        pricePaise: batch.classPlan.pricePaise,
        N: batch.classPlan.totalSessions,
        lateJoinUntilSession: batch.classPlan.lateJoinUntilSession,
        sessions: sessionsAtCapture(sessions, { now, paidAt: args.paidAt }),
      };
      // Checkout's own enrolment rule, judged when the gateway took the money and on the sessions as they stood then.
      const closesAt = classEnrolmentClosesAt(plan);
      const enrolment = classEnrolmentFrom({
        ...plan,
        now: closesAt && args.paidAt ? args.paidAt(closesAt) : now,
      });
      if (enrolment.state !== "open") {
        return `enrolment for the class is ${enrolment.state}`;
      }
      const paidAt = paidAfterHold(args);
      if (paidAt && sold) {
        returned = startedBeforePayment(sessions, sold, { now, paidAt });
        if (returned.length === sold.length) {
          return "every session the seat was sold had started before the payment";
        }
      }
    }
  }
  // A lapsed seat stopped counting for capacity, so another buyer may hold
  // the last place now.
  if (
    args.holdExpired &&
    !(await seatStillFits(tx, kind, eventId, args.userId, now))
  ) {
    return "the hold lapsed and the event has no place left";
  }
  const clashes = await findLearnerOverlaps(tx, {
    userId: args.userId,
    windows: sessions.filter(
      (s) =>
        !isDeadOccurrence(s) &&
        s.endsAt > now &&
        !returned.includes(s) &&
        (!sold || sold.includes(s.ordinal)),
    ),
    selfHoldAppointmentIds: [args.appointmentId],
  });
  return clashes.length > 0
    ? "the buyer has another live booking at that time"
    : null;
}

/** A missed session number whose settlement finished: a miss row settled, and no live row or miss still owed for it. */
function settledWithoutRun(
  sessions: readonly {
    ordinal: number;
    completionStatus: string;
    hostCancelledAt: Date | null;
    voidedAt: Date | null;
    seatsSettledAt: Date | null;
  }[],
  ordinal: number,
): boolean {
  const rows = sessions.filter((s) => s.ordinal === ordinal);
  const owedMiss = rows.some((s) => missedAt(s) !== null && !s.seatsSettledAt);
  return (
    rows.some((s) => !!s.seatsSettledAt) &&
    !rows.some(isLiveSession) &&
    !owedMiss
  );
}

/** Whether the event still has a place for this buyer, counting only seats that hold one now. */
async function seatStillFits(
  tx: Tx,
  kind: "class" | "webinar",
  eventId: string,
  userId: string,
  now: Date,
): Promise<boolean> {
  const event =
    kind === "webinar"
      ? await tx.webinar.findUnique({
          where: { id: eventId },
          select: {
            maxParticipants: true,
            webinarPlan: { select: { maxParticipants: true } },
          },
        })
      : await tx.class.findUnique({
          where: { id: eventId },
          select: {
            maxParticipants: true,
            classPlan: { select: { maxParticipants: true } },
          },
        });
  if (!event) return false;
  const plan = "webinarPlan" in event ? event.webinarPlan : event.classPlan;
  const others = await tx.appointmentParticipant.count({
    where: {
      appointment:
        kind === "webinar" ? { webinarId: eventId } : { classId: eventId },
      ...seatHoldingParticipant(now),
      userId: { not: userId },
    },
  });
  return others < effectiveMaxParticipants(event, plan);
}

/**
 * The durable + paged record of a capture that has no seat to confirm. Once
 * per seat: the orphan re-drive sweep re-enters this branch on a seat already
 * refunded, and a marker that multiplied on every tick would bury the one row
 * an operator needs.
 */
async function reportUnseatedCapture(
  tx: Tx,
  args: {
    kind: "class" | "webinar";
    eventId: string;
    appointmentId: string;
    userId: string;
    reason: string;
    participantId: string | null;
    seatStatus: string | null;
    seatPaymentId: string | null;
  },
): Promise<void> {
  const correlationId = `capture-unseated-seat:${args.participantId ?? args.appointmentId}`;
  const alreadyRecorded = await tx.systemEvent.findFirst({
    where: { correlationId, category: "PAYMENT" },
    select: { id: true },
  });
  if (alreadyRecorded) return;
  // Through the tx (PG_POOL_MAX=1); the probe above rides the same snapshot.
  await recordSystemErrorSafe({
    organizationId: null,
    category: "PAYMENT",
    summary: `Payment captured for ${args.kind} ${args.eventId} with no seat to confirm (${args.reason}) — refunding`,
    err: new Error("CAPTURE_AFTER_SEAT_RELEASE"),
    context: {
      entityType: args.kind,
      entityId: args.eventId,
      appointmentId: args.appointmentId,
      userId: args.userId,
      participantId: args.participantId,
      seatStatus: args.seatStatus,
      seatPaymentId: args.seatPaymentId,
      // Kept in the row, not only in the summary, so ops can tell the two
      // shapes apart without parsing prose.
      reason: args.reason,
    },
    correlationId,
    db: tx,
  });
  reportSentryError(new Error("CAPTURE_AFTER_SEAT_RELEASE"), {
    subsystem: "payments",
    expected: true,
    level: "warning",
    contexts: {
      booking: {
        appointmentId: args.appointmentId,
        eventId: args.eventId,
        eventType: args.kind,
        userId: args.userId,
        participantId: args.participantId,
        seatStatus: args.seatStatus,
      },
    },
  });
  console.error(
    JSON.stringify({
      event: "capture_after_seat_release",
      appointmentId: args.appointmentId,
      eventId: args.eventId,
      eventType: args.kind,
      userId: args.userId,
      participantId: args.participantId,
      seatStatus: args.seatStatus,
      action_required: "auto-refund attempted; reconcile only if it failed",
      timestamp: new Date().toISOString(),
    }),
  );
}

async function confirmApprovalStatus(
  tx: Tx,
  entityType: "consultation" | "mentorship",
  entityId: string,
  appointmentId?: string,
): Promise<{ capturedAfterTerminal: boolean }> {
  let capturedAfterTerminal = false;
  if (entityType === "consultation") {
    const consultation = await tx.consultation.findUnique({
      where: { id: entityId },
    });

    if (!consultation) {
      throw new Error(`Consultation ${entityId} not found`);
    }

    let movedConsult = true;
    try {
      await transitionConsultationRequest(tx, {
        where: { id: entityId },
        to: AppointmentStatus.APPROVED,
        fromIn: [
          AppointmentStatus.PENDING,
          AppointmentStatus.APPROVED_PENDING_PAYMENT,
        ],
        reason: "payment captured",
        appointmentId,
      });
    } catch (err) {
      if (!(err instanceof IllegalTransitionError)) throw err;
      movedConsult = false;
    }
    if (!movedConsult) {
      const fresh = await tx.consultation.findUnique({
        where: { id: entityId },
        select: { status: true },
      });
      const freshStatus = fresh?.status ?? consultation.status;
      if (
        freshStatus !== AppointmentStatus.APPROVED &&
        freshStatus !== AppointmentStatus.COMPLETED
      ) {
        capturedAfterTerminal = true;
        await recordSystemErrorSafe({
          organizationId: null,
          category: "PAYMENT",
          summary: `Payment captured for consultation ${entityId} in terminal state ${freshStatus} — refund needed`,
          err: new Error("CAPTURE_AFTER_TERMINAL_STATE"),
          context: { entityType: "consultation", entityId },
          db: tx,
        });
      }
    }
  } else {
    const mentorship = await tx.mentorship.findUnique({
      where: { id: entityId },
      select: { status: true },
    });

    if (!mentorship) {
      throw new Error(`Mentorship ${entityId} not found`);
    }

    const flagTerminal = async (status: AppointmentStatus) => {
      capturedAfterTerminal = true;
      await recordSystemErrorSafe({
        organizationId: null,
        category: "PAYMENT",
        summary: `Payment captured for mentorship ${entityId} in terminal state ${status} — refund needed`,
        err: new Error("CAPTURE_AFTER_TERMINAL_STATE"),
        context: { entityType: "mentorship", entityId },
        db: tx,
      });
    };

    // A plan is paid at checkout: the capture moves no status, and allocation approves it.
    if (!LIVE_REQUEST_STATUSES.has(mentorship.status)) {
      await flagTerminal(mentorship.status);
    } else {
      console.log(
        `ℹ️ Mentorship ${entityId} payment received - keeping status as ${mentorship.status} (expert will allocate slots)`,
      );
    }
    // A trial converts only once the plan is paid for.
    if (!capturedAfterTerminal) await convertCompletedTrial(tx, entityId);
  }
  return { capturedAfterTerminal };
}

export async function confirmExistingAppointment(
  tx: Tx,
  appointmentId: string,
  userId?: string,
  opts?: {
    holdExpired?: boolean;
    now?: Date;
    /** The gateway took the money at or before the seat's hold deadline. */
    paidInsideHold?: boolean;
    /** When the gateway took the money, read against a sale close; absent, the processing time decides. */
    paidAt?: (closesAt: Date) => Date;
    /** Throws unless this transaction holds the time locks of these 1:1 sessions; a payment recorded earlier keeps its time and needs none. */
    assertTimeLocked?: (
      sessions: readonly { startsAt: Date; endsAt: Date }[],
    ) => void;
  },
): Promise<{
  capturedAfterTerminal: boolean;
  doubleBookingBlocked?: boolean;
  /** A webinar/class seat was released before the capture landed. */
  seatReleased?: boolean;
  /** The first session had started before the money landed: closed, refunded. */
  sessionStarted?: boolean;
  /** Set when the refused booking was a trial, which this confirmation ended. */
  trialClosed?: TrialClosedAtCapture;
  /** Sold class sessions that had started before a payment taken after the hold; the seat stays. */
  startedBeforePayment?: StartedBeforePayment;
}> {
  const appointment = await tx.appointment.findUnique({
    where: { id: appointmentId },
    include: {
      consultation: {
        include: {
          consultationPlan: { select: { expertProfileId: true } },
        },
      },
      mentorship: {
        include: {
          mentorshipPlan: { select: { expertProfileId: true } },
        },
      },
      webinar: {
        include: {
          webinarPlan: { select: { expertProfileId: true } },
        },
      },
      class: {
        include: {
          classPlan: { select: { expertProfileId: true } },
        },
      },
      trial: { select: { id: true, expertProfileId: true } },
    },
  });

  if (!appointment) {
    console.warn(`Appointment ${appointmentId} not found for confirmation`);
    return { capturedAfterTerminal: false };
  }

  // First-confirmed-wins overlap check for exclusive 1:1 booking types.
  if (appointment.consultation || appointment.mentorship || appointment.trial) {
    const mySlots = await tx.appointmentOccurrence.findMany({
      where: { appointmentId, isTentative: true, ...liveOccurrenceWhere },
      select: { id: true, startsAt: true, endsAt: true },
    });
    // One clock for every seat-liveness read of this confirmation.
    const now = opts?.now ?? new Date();
    // The payer is included: their own other live booking at this time is a double-book, refunded below.
    const participants = await tx.appointmentParticipant.findMany({
      where: { appointmentId, ...timeHoldingParticipant(now) },
      select: { userId: true, role: true },
    });
    const participantIds = participants.map((p) => p.userId);
    // The learner confirmed this booking over a class or webinar seat, so that seat is no conflict of theirs.
    const learnerId = participants.find((p) => p.role === "LEARNER")?.userId;
    const seatClashConfirmed =
      learnerId !== undefined &&
      (await tx.bookingStatusHistory.findFirst({
        where: { appointmentId, reason: SEAT_CLASH_CONFIRMED_REASON },
        select: { id: true },
      })) !== null;
    const seatsOf = (userIds: string[]) => ({
      participants: {
        some: { userId: { in: userIds }, ...timeHoldingParticipant(now) },
      },
    });
    const heldByParty: Prisma.AppointmentWhereInput[] = seatClashConfirmed
      ? [
          seatsOf(participantIds.filter((id) => id !== learnerId)),
          { AND: [seatsOf([learnerId]), { NOT: ownSeatWhere(learnerId) }] },
        ]
      : [seatsOf(participantIds)];
    const expertProfileId =
      appointment.consultation?.consultationPlan?.expertProfileId ??
      appointment.mentorship?.mentorshipPlan?.expertProfileId ??
      appointment.trial?.expertProfileId;
    // What the host, and a payer who is an expert too, host or co-host: an extra session, webinar or class seats no host.
    const payerProfile = userId
      ? await tx.expertProfile.findUnique({
          where: { userId },
          select: { id: true },
        })
      : null;
    const hostCommitments = [expertProfileId, payerProfile?.id].flatMap((id) =>
      id
        ? [
            ...buildOccupiedAppointmentFilter(id),
            ...buildCohostCommitmentFilter(id),
          ]
        : [],
    );
    const holdExpired = opts?.holdExpired === true;
    // Nobody pays for a session that has already started: the request
    // closes (EXPIRED, holds released) in this commit and the capture takes
    // the late-capture path (parked, refunded in full), never a confirmation.
    if (mySlots.some((slot) => slot.startsAt <= now)) {
      const trialClosed = appointment.trial
        ? await closeTrialAtCapture(tx, {
            trialId: appointment.trial.id,
            appointmentId,
            reason: "PAID_AFTER_SESSION_STARTED",
          })
        : undefined;
      if (!trialClosed) await closeStartedBeforePayment(tx, appointment);
      await recordSystemErrorSafe({
        organizationId: null,
        category: "PAYMENT",
        summary: `Payment captured after the first session of appointment ${appointmentId} started — refund needed`,
        err: new Error("CAPTURE_AFTER_SESSION_START"),
        context: { appointmentId },
        db: tx,
      });
      return {
        capturedAfterTerminal: true,
        sessionStarted: true,
        ...(trialClosed && { trialClosed }),
      };
    }
    opts?.assertTimeLocked?.(mySlots);
    // Same row predicate as every reader: a returned or host-cancelled row has freed its time.
    const conflictStates: Prisma.AppointmentOccurrenceWhereInput = holdExpired
      ? {
          OR: [
            { isTentative: false, ...OCCUPYING_OCCURRENCE_WHERE },
            {
              isTentative: true,
              ...OCCUPYING_OCCURRENCE_WHERE,
              appointmentId: { not: appointmentId },
              appointment: { NOT: buildDeadHoldFilter(now) },
            },
          ],
        }
      : { isTentative: false, ...OCCUPYING_OCCURRENCE_WHERE };
    for (const slot of mySlots) {
      if (participantIds.length === 0 && hostCommitments.length === 0) {
        continue;
      }
      const conflict = await tx.appointmentOccurrence.findFirst({
        where: {
          id: { not: slot.id },
          ...holdsTimeDuring(slot),
          ...conflictStates,
          appointment: {
            AND: [
              { OR: buildOccupiedAppointmentFilter() },
              { OR: [...heldByParty, ...hostCommitments] },
            ],
          },
        },
        select: { id: true, appointmentId: true },
      });
      if (conflict) {
        const correlationId = `double-booking-blocked:${appointmentId}`;
        // The finding row is the once-only guard: a sweep re-drive of a blocked loser pages nothing new.
        const alreadyRecorded = await tx.systemEvent.findFirst({
          where: { correlationId, category: "PAYMENT" },
          select: { id: true },
        });
        console.error(
          JSON.stringify({
            event: "confirmation_blocked_double_booking",
            appointmentId,
            conflictingAppointmentId: conflict.appointmentId,
            slotId: slot.id,
            expiredHold: holdExpired,
            timestamp: new Date().toISOString(),
          }),
        );
        if (!alreadyRecorded) {
          // The finding's own error is the one event; the conflict rides on it as a breadcrumb.
          addBreadcrumb({
            category: "payments",
            level: "warning",
            message: "CONFIRMATION_BLOCKED_DOUBLE_BOOKING",
            data: {
              appointmentId,
              conflictingAppointmentId: conflict.appointmentId,
              slotId: slot.id,
              expiredHold: holdExpired,
            },
          });
          await recordSystemErrorSafe({
            organizationId: null,
            category: "PAYMENT",
            summary: holdExpired
              ? `Double-booking blocked at confirmation (expired hold): appointment ${appointmentId} was paid after its hold lapsed and another buyer now holds the slot — the payment needs a refund`
              : `Double-booking blocked at confirmation: appointment ${appointmentId} overlaps an already-confirmed slot — the payment needs a refund`,
            err: new Error("CONFIRMATION_BLOCKED_DOUBLE_BOOKING"),
            context: {
              appointmentId,
              conflictingAppointmentId: conflict.appointmentId,
              slotId: slot.id,
              expiredHold: holdExpired,
            },
            correlationId,
            db: tx,
          });
        }
        const trialClosed = appointment.trial
          ? await closeTrialAtCapture(tx, {
              trialId: appointment.trial.id,
              appointmentId,
              reason: TRIAL_TIME_TAKEN_REASON,
            })
          : undefined;
        return {
          capturedAfterTerminal: false,
          doubleBookingBlocked: true,
          ...(trialClosed && { trialClosed }),
        };
      }
    }
  }

  const BENIGN_EVENT_STATUSES = ["SCHEDULED", "COMPLETED"];
  let startedBeforePayment: StartedBeforePayment | undefined;

  if (appointment.class && userId) {
    const classId = appointment.class.id;
    if (!(await restampLiveEvent(tx, "class", classId, appointmentId))) {
      const fresh = await tx.class.findUnique({
        where: { id: classId },
        select: { status: true },
      });
      if (!fresh || !BENIGN_EVENT_STATUSES.includes(fresh.status)) {
        await recordSystemErrorSafe({
          organizationId: null,
          category: "PAYMENT",
          summary: `Payment captured for class ${classId} in non-live state ${fresh?.status ?? "unknown"} — refund needed`,
          err: new Error("CAPTURE_AFTER_TERMINAL_STATE"),
          context: { entityType: "class", entityId: classId },
          db: tx,
        });
        return { capturedAfterTerminal: true };
      }
    }

    const now = opts?.now ?? new Date();
    const paidAt = paidAfterHold(opts ?? {});
    // A zero-row CAS is read back: a released or missing seat means the
    // capture bought nothing, so it is refunded rather than reported confirmed.
    const seat = await confirmSeatAfterCapture(tx, {
      casWhere: {
        appointment: { classId: appointment.class.id },
        userId,
        status: "HELD",
      },
      readWhere: { appointment: { classId: appointment.class.id }, userId },
      kind: "class",
      eventId: classId,
      appointmentId,
      userId,
      now,
      holdExpired: opts?.holdExpired === true,
      paidInsideHold: opts?.paidInsideHold === true,
      paidAt: opts?.paidAt,
    });
    if (seat.kind === "released" || seat.kind === "missing") {
      return { capturedAfterTerminal: true, seatReleased: true };
    }

    if (seat.kind === "confirmed" && paidAt) {
      startedBeforePayment = await seatSessionsStartedBeforePayment(
        tx,
        { appointmentId, userId },
        { now, paidAt },
      );
    }

    console.log(
      JSON.stringify({
        event: "class_all_sessions_confirmed",
        classId: appointment.class.id,
        userId,
        timestamp: new Date().toISOString(),
      }),
    );
  } else if (appointment.webinar && userId) {
    const webinarId = appointment.webinar.id;
    if (!(await restampLiveEvent(tx, "webinar", webinarId, appointmentId))) {
      const fresh = await tx.webinar.findUnique({
        where: { id: webinarId },
        select: { status: true },
      });
      if (!fresh || !BENIGN_EVENT_STATUSES.includes(fresh.status)) {
        await recordSystemErrorSafe({
          organizationId: null,
          category: "PAYMENT",
          summary: `Payment captured for webinar ${webinarId} in non-live state ${fresh?.status ?? "unknown"} — refund needed`,
          err: new Error("CAPTURE_AFTER_TERMINAL_STATE"),
          context: { entityType: "webinar", entityId: webinarId },
          db: tx,
        });
        return { capturedAfterTerminal: true };
      }
    }

    const seat = await confirmSeatAfterCapture(tx, {
      casWhere: { appointmentId, userId, status: "HELD" },
      readWhere: { appointmentId, userId },
      kind: "webinar",
      eventId: webinarId,
      appointmentId,
      userId,
      now: opts?.now ?? new Date(),
      holdExpired: opts?.holdExpired === true,
      paidInsideHold: opts?.paidInsideHold === true,
      paidAt: opts?.paidAt,
    });
    if (seat.kind === "released" || seat.kind === "missing") {
      return { capturedAfterTerminal: true, seatReleased: true };
    }

    console.log(
      JSON.stringify({
        event: "webinar_user_slot_confirmed",
        webinarId: appointment.webinar.id,
        userId,
        timestamp: new Date().toISOString(),
      }),
    );
  } else {
    await tx.appointmentOccurrence.updateMany({
      where: { appointmentId, ...liveOccurrenceWhere },
      data: { isTentative: false },
    });
    await transitionParticipant(
      tx,
      { appointmentId, status: "HELD" },
      "CONFIRMED",
    );
    if (userId) await markAppointmentWindowsBooked(tx, appointmentId, userId);
  }

  let capturedAfterTerminal = false;
  if (appointment.consultation) {
    const r = await confirmApprovalStatus(
      tx,
      "consultation",
      appointment.consultation.id,
    );
    capturedAfterTerminal = capturedAfterTerminal || r.capturedAfterTerminal;
  }

  if (appointment.mentorship) {
    const r = await confirmApprovalStatus(
      tx,
      "mentorship",
      appointment.mentorship.id,
      appointmentId,
    );
    capturedAfterTerminal = capturedAfterTerminal || r.capturedAfterTerminal;
  }

  return {
    capturedAfterTerminal,
    ...(startedBeforePayment ? { startedBeforePayment } : {}),
  };
}

/**
 * Replaces a pending auto-refund marker by compare-and-set on the marker it
 * read. A marker another writer already settled or retired to an operator
 * (stuck) is left as it stands.
 */
async function replacePendingAutoRefundMarker(
  paymentId: string,
  next: (pending: string) => string,
): Promise<void> {
  const row = await prisma.payment.findUnique({
    where: { id: paymentId },
    select: { description: true },
  });
  const pending = row?.description;
  if (!pending?.startsWith(AUTO_REFUND_PENDING_PREFIX)) return;
  await prisma.payment.updateMany({
    where: { id: paymentId, description: pending },
    data: { description: next(pending) },
  });
}

export async function settleAutoRefundMarker(paymentId: string): Promise<void> {
  await replacePendingAutoRefundMarker(paymentId, settledAutoRefundDescription);
}

export async function releaseBlockedBookingHold(
  appointmentId: string,
): Promise<void> {
  await withSerializableRetry(() =>
    prisma.$transaction(
      (tx) => cleanupFailedPaymentAppointment(tx, appointmentId),
      {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        maxWait: 10_000,
        timeout: 15_000,
      },
    ),
  );
}

/**
 * Expires a PENDING order whose capture was refunded at the gateway before any door confirmed it, giving back
 * what checkout consumed and releasing the hold as a failed payment does. False when the row has moved on.
 */
export async function expireGatewayRefundedOrder(
  paymentId: string,
  orderId: string,
): Promise<boolean> {
  return withSerializableRetry(() =>
    prisma.$transaction(
      async (tx) => {
        const pending = {
          id: paymentId,
          paymentIntent: orderId,
          paymentStatus: PaymentStatus.PENDING,
        };
        const row = await tx.payment.findFirst({
          where: pending,
          select: { appointmentId: true },
        });
        if (!row) return false;
        const { count } = await tx.payment.updateMany({
          where: pending,
          data: { paymentStatus: PaymentStatus.EXPIRED },
        });
        if (count === 0) return false;
        await reverseCreditsForPayment(paymentId, tx);
        await returnDiscountUse(tx, paymentId);
        await reverseBookingUtilization(tx, {
          paymentId,
          reason: "Capture refunded at the gateway before confirmation",
        });
        if (row.appointmentId) {
          await cleanupFailedPaymentAppointment(tx, row.appointmentId);
        }
        return true;
      },
      {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        maxWait: 10_000,
        timeout: 15_000,
      },
    ),
  );
}

/**
 * Frees what a payment that failed for good was holding, and tells the learners
 * waiting for it in the same transaction: the payer's own held seat on a shared
 * event (never another buyer's), or a one-to-one booking's tentative times.
 */
async function releaseFailedPaymentHold(
  tx: Tx,
  appointment: { id: string; appointmentType: AppointmentsType },
  payerUserId: string,
) {
  const isEvent =
    appointment.appointmentType === "WEBINAR" ||
    appointment.appointmentType === "CLASS";
  const released = isEvent
    ? await transitionParticipant(
        tx,
        { appointmentId: appointment.id, userId: payerUserId },
        "CANCELLED",
        { fromIn: ["HELD"] },
      )
    : 0;
  const seatOpened =
    released > 0
      ? await stageSeatOpenedNotices(tx, appointment.id, new Date())
      : null;
  // Read before the cleanup below stops these times counting as held.
  const holds = isEvent
    ? null
    : await stageNoticesForAppointmentHolds(tx, appointment.id);
  await cleanupFailedPaymentAppointment(tx, appointment.id);
  return { seatOpened, holds };
}

export async function cleanupFailedPaymentAppointment(
  tx: Tx,
  appointmentId: string,
) {
  const appointment = await tx.appointment.findUnique({
    where: { id: appointmentId },
    include: {
      occurrences: true,
      consultation: true,
      mentorship: true,
    },
  });

  if (!appointment) return;

  const tentativeSlots = appointment.occurrences.filter(
    (slot) => slot.isTentative && slot.deletedAt === null,
  );

  if (tentativeSlots.length > 0) {
    await transitionOccurrenceCompletion(tx, {
      where: { appointmentId, isTentative: true, deletedAt: null },
      to: OccurrenceCompletionStatus.CANCELLED,
      data: { deletedAt: new Date() },
      allowZero: true,
    });

    if (appointment.consultation || appointment.mentorship) {
      const remainingSlots = await tx.appointmentOccurrence.count({
        where: { appointmentId, deletedAt: null },
      });
      if (remainingSlots === 0) {
        const expireArgs = {
          to: AppointmentStatus.EXPIRED,
          fromIn: REQUEST_ALLOWED_FROM.EXPIRED,
          reason: "payment failed",
          appointmentId,
        };
        const alreadyMovedOn = (entity: string, id: string) =>
          console.warn(
            `ℹ️ ${entity} ${id} already left the expirable set before the failed-payment cleanup; nothing to expire`,
          );
        if (appointment.consultation) {
          try {
            await transitionConsultationRequest(tx, {
              where: { id: appointment.consultation.id },
              ...expireArgs,
            });
          } catch (err) {
            if (!(err instanceof IllegalTransitionError)) throw err;
            alreadyMovedOn("Consultation", appointment.consultation.id);
          }
        }
        if (appointment.mentorship) {
          try {
            await transitionMentorshipRequest(tx, {
              where: { id: appointment.mentorship.id },
              ...expireArgs,
            });
          } catch (err) {
            if (!(err instanceof IllegalTransitionError)) throw err;
            alreadyMovedOn("Mentorship", appointment.mentorship.id);
          }
        }
      }
    }
  }
}

const STARTED_BEFORE_PAYMENT_REASON =
  "Your session had already started when your payment arrived, so we've refunded you in full.";

/**
 * A request whose first session started before its payment landed: EXPIRED
 * (nobody cancelled or declined; its window ran out) and its tentative holds
 * released, in the capture's commit. The CAS is the request's own; the money
 * predicate does not apply because this capture is refunded in full.
 */
async function closeStartedBeforePayment(
  tx: Tx,
  appointment: {
    id: string;
    consultation: { id: string } | null;
    mentorship: { id: string } | null;
  },
): Promise<void> {
  const meta = {
    actorUserId: null,
    reason: "PAID_AFTER_SESSION_STARTED",
    to: AppointmentStatus.EXPIRED,
    fromIn: [
      AppointmentStatus.PENDING,
      AppointmentStatus.APPROVED_PENDING_PAYMENT,
    ],
    data: { pendingPaymentUrl: null },
  };
  try {
    if (appointment.consultation) {
      await transitionConsultationRequest(tx, {
        ...meta,
        where: { id: appointment.consultation.id },
      });
    } else if (appointment.mentorship) {
      await transitionMentorshipRequest(tx, {
        ...meta,
        where: { id: appointment.mentorship.id },
      });
    }
  } catch (error) {
    // Already terminal: the refund still runs; nothing else to close.
    if (!(error instanceof IllegalTransitionError)) throw error;
  }
  await transitionOccurrenceCompletion(tx, {
    actorUserId: null,
    reason: "PAID_AFTER_SESSION_STARTED",
    where: {
      appointmentId: appointment.id,
      isTentative: true,
      deletedAt: null,
    },
    to: OccurrenceCompletionStatus.CANCELLED,
    data: { deletedAt: new Date() },
    allowZero: true,
  });
}

/** The learner notice for a capture that landed after the session started. */
async function loadStartedBeforePaymentNotice(
  db: Pick<Tx, "appointment">,
  appointmentId: string,
): Promise<RequestExpiredNotice | null> {
  // join-loading: allow webhook, job, sweep or post-commit notify read, not on a request path
  const row = await db.appointment.findUnique({
    where: { id: appointmentId },
    select: {
      organizationId: true,
      occurrences: {
        orderBy: { startsAt: "asc" },
        take: 1,
        select: { startsAt: true },
      },
      consultation: {
        select: {
          requestedBy: {
            select: { user: { select: { id: true, name: true } } },
          },
          consultationPlan: {
            select: {
              title: true,
              expertProfile: {
                select: { user: { select: { name: true } } },
              },
            },
          },
        },
      },
      mentorship: {
        select: {
          requestedBy: {
            select: { user: { select: { id: true, name: true } } },
          },
          mentorshipPlan: {
            select: {
              title: true,
              expertProfile: {
                select: { user: { select: { name: true } } },
              },
            },
          },
        },
      },
    },
  });
  const request = row?.consultation ?? row?.mentorship;
  const learner = request?.requestedBy?.user;
  if (!row || !request || !learner) return null;
  const plan =
    "consultationPlan" in request
      ? request.consultationPlan
      : request.mentorshipPlan;
  return {
    appointmentId,
    organizationId: row.organizationId,
    learnerUserId: learner.id,
    learnerName: learner.name ?? "Learner",
    expertName: plan?.expertProfile?.user?.name ?? "Expert",
    planTitle:
      plan?.title ?? (row.consultation ? "Consultation" : "Mentorship"),
    appointmentType: row.consultation ? "CONSULTATION" : "MENTORSHIP",
    startsAt: row.occurrences[0]?.startsAt ?? null,
    reason: STARTED_BEFORE_PAYMENT_REASON,
  };
}

/**
 * Stages that notice in the capture transaction, so it commits with the
 * close and the owed refund. A staging fault rolls back to its own savepoint
 * (the capture still commits) and answers null; the caller then sends the
 * notice directly after the commit.
 */
async function stageStartedBeforePaymentNotice(
  tx: Tx,
  appointmentId: string,
): Promise<StagedRequestExpiredNotice | null> {
  await tx.$executeRaw`SAVEPOINT sp_started_notice`;
  try {
    const notice = await loadStartedBeforePaymentNotice(tx, appointmentId);
    const staged = notice ? await stageLearnerRequestExpired(tx, notice) : null;
    await tx.$executeRaw`RELEASE SAVEPOINT sp_started_notice`;
    return staged;
  } catch (error) {
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT sp_started_notice`;
    if (isWriteConflict(error) || isLockTimeout(error)) throw error;
    reportSentryError(error, {
      subsystem: "payments",
      op: "capture.started-before-payment-notice.stage",
      level: "warning",
    });
    return null;
  }
}

/** The unpaid trial a payment has just confirmed: SCHEDULED, bound to that payment. */
export async function scheduleTrialAtCapture(
  tx: Tx,
  args: { trialId: string; appointmentId: string; paymentId: string },
): Promise<void> {
  await transitionTrial(tx, {
    reason: "payment captured",
    appointmentId: args.appointmentId,
    where: { id: args.trialId },
    to: TrialStatus.SCHEDULED,
    fromIn: [TrialStatus.AWAITING_PAYMENT],
    data: {
      paymentId: args.paymentId,
      pendingPaymentUrl: null,
      paymentDueAt: null,
    },
  });
}

/**
 * Frees the unpaid hold of a one-to-one booking whose capture is refused for
 * its amount, and answers a trial's notice. An event's sessions are shared by
 * every seat, and a booking another payment has bought is kept.
 */
async function releaseRefusedHold(
  tx: Tx,
  payment: { id: string; appointmentId: string | null },
): Promise<StagedNotificationBundle | null> {
  if (!payment.appointmentId) return null;
  const booking = await tx.appointment.findUnique({
    where: { id: payment.appointmentId },
    select: {
      id: true,
      appointmentType: true,
      trial: { select: { id: true, status: true } },
      payments: {
        where: {
          id: { not: payment.id },
          paymentStatus: PaymentStatus.SUCCEEDED,
          AND: [notSettledElsewhereWhere],
        },
        select: { id: true },
        take: 1,
      },
    },
  });
  if (
    !booking ||
    !ONE_TO_ONE_TYPES.has(booking.appointmentType) ||
    booking.payments.length > 0
  ) {
    return null;
  }
  if (!booking.trial) {
    await cleanupFailedPaymentAppointment(tx, booking.id);
    return null;
  }
  if (booking.trial.status !== TrialStatus.AWAITING_PAYMENT) return null;
  const { notice } = await closeTrialAtCapture(tx, {
    trialId: booking.trial.id,
    appointmentId: booking.id,
    reason: "paid amount did not match",
  });
  return notice;
}

/** A trial its own capture ended; `notice` is null when it had already ended or staging failed. */
export interface TrialClosedAtCapture {
  notice: StagedNotificationBundle | null;
}

export const TRIAL_TIME_TAKEN_REASON = "time taken before payment";

/**
 * A trial whose capture cannot book it ends CANCELLED with its session, seats
 * and appointment released, in the transaction that decides the refund.
 */
export async function closeTrialAtCapture(
  tx: Tx,
  args: { trialId: string; appointmentId: string; reason: string },
): Promise<TrialClosedAtCapture> {
  try {
    await transitionTrial(tx, {
      actorUserId: null,
      reason: args.reason,
      appointmentId: args.appointmentId,
      where: { id: args.trialId },
      to: TrialStatus.CANCELLED,
      data: { pendingPaymentUrl: null, paymentDueAt: null },
    });
  } catch (error) {
    // Already ended: whoever ended it released its time and told both parties.
    if (!(error instanceof IllegalTransitionError)) throw error;
    return { notice: null };
  }
  await softCancelTrialAppointmentInTx(tx, args.appointmentId);
  return { notice: await stageTrialCaptureCancelledNotice(tx, args.trialId) };
}

/**
 * Ends the unpaid trial of a late capture that is being refunded. The payment
 * now reads SUCCEEDED, so a trial left past its deadline would hold its time again.
 */
async function closeLapsedTrial(
  tx: Tx,
  appointmentId: string | null,
): Promise<StagedNotificationBundle | null> {
  if (!appointmentId) return null;
  const trial = await tx.trial.findFirst({
    where: {
      appointmentId,
      status: TrialStatus.AWAITING_PAYMENT,
      paymentDueAt: { lt: new Date() },
    },
    select: { id: true },
  });
  if (!trial) return null;
  const { notice } = await closeTrialAtCapture(tx, {
    trialId: trial.id,
    appointmentId,
    reason: "paid after its deadline",
  });
  return notice;
}

/**
 * Both parties hear that a paid trial was cancelled by its own capture: its
 * session had started, its time was taken or the amount was wrong (the trial
 * templates carry no reason line); null when staging failed.
 */
async function stageTrialCaptureCancelledNotice(
  tx: Tx,
  trialId: string,
): Promise<StagedNotificationBundle | null> {
  await tx.$executeRaw`SAVEPOINT sp_trial_cancelled_notice`;
  try {
    const trial = await tx.trial.findUnique({
      where: { id: trialId },
      select: {
        mentorshipPlan: { select: { title: true } },
        expertProfile: {
          select: { user: { select: { id: true, name: true } } },
        },
        learnerProfile: {
          select: { user: { select: { id: true, name: true } } },
        },
      },
    });
    if (!trial) {
      await tx.$executeRaw`RELEASE SAVEPOINT sp_trial_cancelled_notice`;
      return null;
    }
    const expert = trial.expertProfile.user;
    const learner = trial.learnerProfile.user;
    const userIds = [expert.id, learner.id];
    const expertName = expert.name || "Expert";
    const learnerName = learner.name || "User";
    const dashboardUrl = goHref("auto", "appointments");
    const bells = await notifyTrialCancelled(
      userIds,
      {
        expertName,
        learnerName,
        planTitle: trial.mentorshipPlan.title,
        status: TrialStatus.CANCELLED,
        dashboardUrl,
      },
      `trial-cancelled:${trialId}`,
      { tx, deferAttempt: true },
    );
    const emails = await stageTrialLifecycleEmail(tx, {
      trialId,
      userIds,
      attendeeUserIds: [learner.id],
      kind: "TRIAL_CANCELLED",
      planTitle: trial.mentorshipPlan.title,
      expertUserId: expert.id,
      learnerUserId: learner.id,
      expertName,
      learnerName,
      dashboardUrl,
    });
    await tx.$executeRaw`RELEASE SAVEPOINT sp_trial_cancelled_notice`;
    return {
      bells: bells.map((row) => row.staged),
      emails: [{ rows: emails, emailType: "TRIAL_CANCELLED" }],
    };
  } catch (error) {
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT sp_trial_cancelled_notice`;
    if (isWriteConflict(error) || isLockTimeout(error)) throw error;
    reportSentryError(error, {
      subsystem: "payments",
      op: "capture.trial-cancelled-notice.stage",
      level: "warning",
    });
    return null;
  }
}

/** The direct send, when staging failed. Never throws: the refund is separate. */
async function notifyStartedBeforePayment(
  appointmentId: string,
): Promise<void> {
  try {
    const notice = await loadStartedBeforePaymentNotice(prisma, appointmentId);
    if (notice) await notifyLearnerRequestExpired(notice);
  } catch (error) {
    reportSentryError(error, {
      subsystem: "payments",
      op: "capture.started-before-payment-notice",
      level: "warning",
    });
  }
}
