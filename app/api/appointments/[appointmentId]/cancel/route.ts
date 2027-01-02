import {
  unpaidChargeLine,
  type UnpaidCharge,
} from "@/lib/appointments/payment-display";
import {
  answeredRefund,
  type PaidByMember,
  readPaidByMember,
  shownRefundPaise,
  unpaidChargeAfter,
} from "@/lib/payments/billing/paid-by-member";
import {
  hasExtrasAhead,
  reasonWithExtras,
} from "@/lib/booking/extra-session-seats";
import { quoteMemberPart } from "@/lib/payments/billing/member-charge-return";
import { settleCloseWithoutRefund } from "@/lib/payments/billing/removed-sessions";
import { PROFILE_WITH_USER_SELECT } from "@/lib/booking/list-selects";
import {
  flushBackupInterestNotices,
  stageNoticesForAppointmentHolds,
} from "@/lib/booking/backup-interest";
import * as Sentry from "@sentry/nextjs";
import { applyRateLimit, eventMutationLimiter } from "@/lib/rate-limit";
import {
  AppointmentBusyError,
  BookingLockUnavailableError,
  renewAppointmentLock,
  requestLockTiers,
} from "@/utils/appointmentlock";
import {
  cancelGatewayOrders,
  expirePendingPaymentsInTx,
} from "@/lib/booking/pending-payment-expiry";
import {
  liveParticipant,
  transitionParticipant,
  transitionParticipantSeats,
} from "@/lib/booking/participants";
import prisma, { type Tx } from "@/lib/prisma";
import { collaboratorUserIds } from "@/lib/collaborators/recipients";
import { NextRequest, NextResponse } from "next/server";
import type { z } from "zod";
import { type AppointmentStatus, CancellationReason } from "@prisma/client";
import { notifyAppointmentCancelled } from "@/lib/novu";
import type { TriggerOptions } from "@/lib/novu/service";
import { flushNotificationsAfter } from "@/lib/novu/stage-then-attempt";
import { refundOnItsWay } from "@/lib/email";
import { refundStartedText } from "@/lib/notifications/refund-wording";
import { stageAppointmentCancelledEmail } from "@/lib/email/senders/booking";
import { notificationScope } from "@/lib/novu/workflows";
import {
  appointmentItemHref,
  bookingNoticeLink,
  notificationHref,
} from "@/lib/novu/resolve-href";
import { planTitleOrSessionLabel } from "@/lib/novu/humanize";
import { CancelAppointmentSchema } from "@/schemas/appointments";

import { isPrivileged, requireApiAuth } from "@/lib/auth-helpers";
import { platformCancelDoorRefusal } from "@/lib/booking/platform-cancel";
import {
  recordSystemErrorSafe,
  recordSystemEvent,
} from "@/lib/enterprise/system-events";
import {
  driveRefundOwed,
  heldMarkerRefusal,
  opsHeldMarkerMessage,
  recordRefundNeedsSupport,
  stampRefundOwed,
  type RefundOwedMarker,
} from "@/lib/payments/operations/refund-owed";
import { creditStillUsedPaise } from "@/lib/payments/operations/credit-plan-return";
import {
  isFreeCreditIntent,
  isInternalFundedIntent,
  isPriceFreePayment,
  type FundingRail,
} from "@/lib/payments/funding-rail";
import {
  isModelledRefundRefusal,
  RefundGatewayError,
} from "@/lib/payments/operations/refund";
import { reportSentryError } from "@/lib/observability/report";
import { recordPlanCancelQuote } from "@/lib/booking/plan-cancel-quote";
import { lockBookingPayments } from "@/lib/booking/plan-advances";
import {
  coverWithGoodwill,
  owedWithoutGoodwillPaise,
} from "@/lib/payments/operations/goodwill-cost";
import {
  CANCELLED_FOR_ORGANISATION,
  recordActForOrg,
} from "@/lib/booking/org-actor";
import { resolveCancelActor } from "@/lib/booking/cancel-actor";
import type { RequiredNoticeKind } from "@/lib/notifications/required-notices";
import { refusePayerBeforeVerdict } from "@/lib/booking/payer-attendance";
import {
  isSuspendedInFundingOrg,
  membershipSuspendedResponse,
} from "@/lib/enterprise/suspended-member-sessions";
import {
  LIVE_SLOT_WHERE,
  LIVE_SUCCEEDED_PAYMENT_WHERE,
  readCancelWindowState,
  resolveBookingRefundContext,
} from "@/lib/booking/cancellation-scope";
import { deliveredUnjudgedWhere } from "@/lib/booking/class-series";
import { cancelWindowRefusal } from "@/lib/booking/session-window";
import { isRefusal, Refusal } from "@/lib/errors/refusal";
import {
  anySeatCarriesMoney,
  pendingVoidCancelAction,
  pendingVoidRefusal,
} from "@/lib/booking/pending-void-gate";
import { stampTranchesOnCancel } from "@/lib/booking/mentorship-cycle";
import {
  classSeriesLedgers,
  refundWholeEventPayments,
  stampWholeEventRefundsOwed,
  type EventSeatPlan,
  type WholeEventRefundSummary,
} from "@/lib/payments/operations/event-refunds";
import {
  cancelRefundReason,
  type CancelSide,
  creditCancelRefundReason,
  outageRefundNote,
  wholeEventCancelRefundReason,
} from "@/lib/payments/operations/refund-cause";
import {
  hasActiveDisputeForAppointment,
  REFUND_WAITS_FOR_DISPUTE_TEXT,
} from "@/lib/payments/dispute-guard";
import {
  quoteBookingRefund,
  type BookingRefundQuote,
} from "@/lib/payments/operations/cancellation-policy";
import {
  CANCELLABLE_FROM,
  EVENT_ALLOWED_FROM,
  SLOT_RESCHEDULABLE_FROM,
  transitionClassEvent,
  transitionConsultationRequest,
  transitionOccurrenceCompletion,
  transitionMentorshipRequest,
  transitionWebinarEvent,
} from "@/lib/booking/transitions";
import { IllegalTransitionError } from "@/lib/enterprise/transitions";
import { declineOpenReschedules } from "@/lib/booking/reschedule-decline";
import { recordExpertStrike } from "@/lib/booking/expert-reliability";
import {
  persistSeatRevocationInTx,
  revokeEndedSeatAccess,
} from "@/lib/stream/access-revocation";
import { bookingTransaction } from "@/lib/db/booking-transaction";
import { reportSeatSessionsUnknownFrom } from "@/lib/booking/seat-sessions-unknown";
import {
  endingEarlier,
  lockWaitUntil,
  requestDeadline,
  WRITE_FLOOR_MS,
  WRITE_RUN_RESERVE_MS,
} from "@/lib/api/request-budget";
import { asOutOfTime } from "@/lib/booking/out-of-time";
import { withAmountCurrency } from "@/lib/payments/settlement-currency";

/** What the cancel's commit leaves of the request for the refund drive and the notices that follow it. */
const AFTER_COMMIT_RESERVE_MS = WRITE_FLOOR_MS + WRITE_RUN_RESERVE_MS;

const CANCEL_WRITE = "the cancel";

/** Audit attribution shared by every CAS this cancel drives (#1322 A12). */
type CancelAuditMeta = {
  actorUserId: string;
  reason: string | null;
  organizationId: string | null;
};

/**
 * A refund that did not land after the cancel committed. A modelled refusal
 * (no payment on the order, nothing refundable) is reported `expected` at
 * `warning` — it still needs a human via `recordSystemError`, but it is not a
 * fault (FAMILIARISE_WEB-3K). Anything else stays an error.
 */
function reportRefundFailure(err: unknown, subsystem: string): void {
  const modelled = isModelledRefundRefusal(err);
  reportSentryError(err, {
    subsystem,
    op: "cancel.refund",
    expected: modelled,
    ...(modelled ? { level: "warning" as const } : {}),
    // The gateway's own answer, so "no capture on this order" (a mock or seed
    // intent, FAMILIARISE_WEB-3K) is told apart from a transport fault.
    ...(err instanceof RefundGatewayError && err.gatewayCode
      ? { tags: { gatewayCode: err.gatewayCode } }
      : {}),
  });
}

/**
 * Which rows this cancel sweeps: a booking is one Appointment, so a cancel ends that wrapper's seats and sessions.
 * The slot sweep starts from the same scope and leaves out only the sessions that wait for their verdict.
 */
function cancelSweepScope(appointment: { id: string }) {
  return { appointmentId: appointment.id };
}

/**
 * #1775 P-3 (#1639 item 2) — a gateway throw leaves the reserved Refund row
 * PENDING for the reconcile cron, so the money is in flight, not failed.
 */
async function refundLeftPending(err: unknown): Promise<boolean> {
  if (!(err instanceof RefundGatewayError)) return false;
  const row = await prisma.refund
    .findUnique({ where: { id: err.refundRowId }, select: { status: true } })
    .catch(() => null);
  return row?.status === "PENDING";
}

type CancelBody = z.infer<typeof CancelAppointmentSchema>;

const NOT_CANCELLABLE = "NOT_CANCELLABLE";

/** The key a cancel refunds under: one per booking and payment. */
const cancelRefundKey = (appointmentId: string, paymentId: string) =>
  `cancel:${appointmentId}:${paymentId}`;

/** What the cancel route reports about the money; the client branches on `status`. */
type CancelRefund = {
  amountRefundedPaise: number;
  refundPct: number;
  /** Earlier refunds or disputes on the payment lowered the refund, so the client names no percentage. */
  lessEarlierRefunds?: boolean;
  status:
    "REFUNDED" | "PENDING" | "FAILED" | "NOTHING_REFUNDABLE" | "POLICY_ZERO";
  /** Set when the refund needs a human, not a formula. */
  requiresManualReview?: boolean;
  /** Which rail returned the money; the client words each rail differently. */
  rail?: FundingRail;
  /** The member had not paid for the booking: what they no longer owe, and what they still do. */
  unpaidCharge?: UnpaidCharge;
};

/** The click named no refund, or one the server no longer agrees with; nothing was committed. */
class CancelRefundQuoteError extends Error {
  readonly httpStatus = 409 as const;
  constructor(
    readonly code: "REFUND_QUOTE_REQUIRED" | "REFUND_QUOTE_CHANGED",
    readonly quote: BookingRefundQuote,
    /** Plan sessions the figure leaves out until their result. */
    readonly sessionsAwaitingResult: number,
    paymentLanded = false,
  ) {
    super(cancelQuoteMessage(code, paymentLanded));
    this.name = "CancelRefundQuoteError";
  }
}

function cancelQuoteMessage(
  code: CancelRefundQuoteError["code"],
  paymentLanded: boolean,
): string {
  if (code === "REFUND_QUOTE_REQUIRED") {
    return "Check the refund for this booking, then confirm again.";
  }
  if (paymentLanded) {
    return "Your payment just went through. Review the refund before you cancel.";
  }
  return "The refund for this booking has changed since you saw it. Check the new amount and confirm again.";
}

/**
 * A capture committed under the cancel's read. The first run reruns and
 * re-quotes; a second one answers this 409 rather than a 500.
 */
class CaptureLandedError extends Error {
  readonly httpStatus = 409 as const;
  readonly code = "BOOKING_CHANGED" as const;
  constructor() {
    super(
      "This booking changed while you were cancelling it. Refresh to see where it stands, then try again.",
    );
    this.name = "CaptureLandedError";
  }
}

/**
 * A support refund took sessions off the plan after this cancel read it; the
 * first run re-quotes once, so the cancel never pays those sessions again.
 */
class PlanRefundLandedError extends Error {
  readonly httpStatus = 409 as const;
  readonly code = "BOOKING_CHANGED" as const;
  constructor() {
    super(
      "A refund changed this plan while you were cancelling it. Check the new amount and confirm again.",
    );
    this.name = "PlanRefundLandedError";
  }
}

/** Another door settled a voided session this cancel had priced; nothing commits and the next click re-quotes. */
class VoidSettledElsewhereError extends Error {
  readonly httpStatus = 409 as const;
  readonly code = "BOOKING_CHANGED" as const;
  constructor() {
    super(
      "This booking changed while you were cancelling it. Refresh to see where it stands, then try again.",
    );
    this.name = "VoidSettledElsewhereError";
  }
}

/**
 * The refund charged is the refund the dialog showed. A click made on an
 * unpaid screen (or under a capture that landed mid-cancel) never cancels a
 * paid booking, and one that names no figure cancels only a price-free one. What
 * a member gets back or no longer owes is confirmed beside it; a click that names
 * neither is one that showed none.
 */
function assertQuoteMatchesClick(
  quote: BookingRefundQuote,
  body: CancelBody,
  click: {
    sawUnpaid: boolean;
    priceFree: boolean;
    awaiting: number;
  },
) {
  const refuse = (code: CancelRefundQuoteError["code"]) =>
    new CancelRefundQuoteError(code, quote, click.awaiting, click.sawUnpaid);
  if (click.sawUnpaid) throw refuse("REFUND_QUOTE_CHANGED");
  if (body.expectedRefundPaise === undefined) {
    if (click.priceFree) return;
    throw refuse("REFUND_QUOTE_REQUIRED");
  }
  const { refundPaise, cancelledPaise } = quote.member;
  const memberMismatch =
    (body.expectedMemberRefundPaise ?? 0) !== refundPaise ||
    (body.expectedMemberCancelledPaise ?? 0) !== cancelledPaise;
  const creditMismatch =
    body.expectedCreditRestoresInFull !== undefined &&
    body.expectedCreditRestoresInFull !== quote.creditRestoresInFull;
  if (
    body.expectedRefundPaise !== quote.refundPaise ||
    memberMismatch ||
    creditMismatch
  ) {
    throw refuse("REFUND_QUOTE_CHANGED");
  }
}

/** The 1:1 request's status as this transaction reads it now; null for events. */
async function readRequestStatus(
  tx: Tx,
  appointment: {
    consultation: { id: string } | null;
    mentorship: { id: string } | null;
  },
): Promise<AppointmentStatus | null> {
  if (appointment.consultation) {
    const row = await tx.consultation.findUnique({
      where: { id: appointment.consultation.id },
      select: { status: true },
    });
    return row?.status ?? null;
  }
  if (appointment.mentorship) {
    const row = await tx.mentorship.findUnique({
      where: { id: appointment.mentorship.id },
      select: { status: true },
    });
    return row?.status ?? null;
  }
  return null;
}

function isNotCancellable(err: unknown): boolean {
  return err instanceof Error && "code" in err && err.code === NOT_CANCELLABLE;
}

/**
 * The committed result of a cancel this caller already made, or null when the
 * booking was ended by someone else. The refund status is read from what the
 * first click persisted (the keyed Refund row or the owed marker), never requoted.
 */
async function replayCommittedCancel(
  appointment: {
    id: string;
    consultation: { id: string } | null;
    mentorship: { id: string } | null;
  },
  userId: string,
) {
  const select = {
    status: true,
    cancelledById: true,
    cancelledAt: true,
    cancellationReason: true,
  } as const;
  let request: {
    status: string;
    cancelledById: string | null;
    cancelledAt: Date | null;
    cancellationReason: CancellationReason | null;
  } | null = null;
  if (appointment.consultation) {
    request = await prisma.consultation.findUnique({
      where: { id: appointment.consultation.id },
      select,
    });
  } else if (appointment.mentorship) {
    request = await prisma.mentorship.findUnique({
      where: { id: appointment.mentorship.id },
      select,
    });
  }
  if (request?.status !== "CANCELLED" || request.cancelledById !== userId) {
    return null;
  }
  const payments = await prisma.payment.findMany({
    where: { appointmentId: appointment.id, ...LIVE_SUCCEEDED_PAYMENT_WHERE },
    select: {
      id: true,
      refundOwedKey: true,
      refunds: {
        select: {
          dedupeKey: true,
          status: true,
          amountPaise: true,
          metadata: true,
        },
      },
    },
  });
  let refund: Omit<CancelRefund, "refundPct"> | null = null;
  for (const p of payments) {
    const key = cancelRefundKey(appointment.id, p.id);
    const stored = p.refunds.find((r) => r.dedupeKey === key);
    const row =
      stored && (await answeredRefund(prisma, { ...stored, paymentId: p.id }));
    if (row?.toMember) {
      refund = {
        amountRefundedPaise: row.amountPaise,
        status: row.status === "PENDING" ? "PENDING" : "REFUNDED",
        rail: "GATEWAY",
        ...unpaidChargeOf(row.toMember),
      };
    } else if (row?.status === "SUCCEEDED") {
      refund = { amountRefundedPaise: row.amountPaise, status: "REFUNDED" };
    } else if (row?.status === "PENDING" || p.refundOwedKey === key) {
      refund = { amountRefundedPaise: 0, status: "PENDING" };
    }
  }
  return {
    success: true,
    replayed: true,
    cancellationReason: request.cancellationReason,
    cancelledAt: request.cancelledAt,
    refund:
      refund ??
      (payments.length > 0
        ? { amountRefundedPaise: 0, status: "POLICY_ZERO" }
        : null),
    eventRefund: null,
  };
}

const unpaidChargeOf = (
  charge: UnpaidCharge | undefined,
): Pick<CancelRefund, "unpaidCharge"> =>
  charge && charge.cancelledPaise > 0 ? { unpaidCharge: charge } : {};

/** A failed replay read answers the original 409, which the client handles. */
async function safeReplayCommittedCancel(
  ...args: Parameters<typeof replayCommittedCancel>
) {
  try {
    return await replayCommittedCancel(...args);
  } catch (readErr) {
    console.warn("[cancel] replay read failed:", readErr);
    return null;
  }
}

/** The refund a 1:1 cancel owes under its quote, or null when it pays nothing. */
function cancelRefundOwed(
  appointmentId: string,
  paymentId: string,
  quote: BookingRefundQuote,
  side: CancelSide,
): RefundOwedMarker | null {
  if (quote.creditRestoresInFull) {
    return {
      paymentId,
      amountPaise: null,
      key: cancelRefundKey(appointmentId, paymentId),
      reason: creditCancelRefundReason(quote.tierRefundPct, side),
    };
  }
  if (quote.refundPaise <= 0) return null;
  return {
    paymentId,
    amountPaise: quote.refundPaise,
    key: cancelRefundKey(appointmentId, paymentId),
    reason: cancelRefundReason(quote.refundPct, side, {
      sessions: quote.outage.sessions,
      refundPaise: quote.refundPaise,
    }),
  };
}

/**
 * Drives the stamped marker and words the outcome for the client. A failure is
 * reported once here and left on the marker for the retry sweep.
 */
async function settleCancelRefund(
  owed: RefundOwedMarker,
  quote: BookingRefundQuote,
  ctx: {
    appointmentId: string;
    organizationId: string | null;
    initiatedByUserId: string;
    refundablePaise: number;
    grossPaise: number;
    /** What the refund takes off a charge the member had not paid, and what it leaves. */
    unpaidCharge: UnpaidCharge | undefined;
    outOfTime: () => boolean;
  },
): Promise<CancelRefund> {
  const credit = quote.creditRestoresInFull;
  const refundPct = credit ? 100 : quote.refundPct;
  // Out of time: the marker stamped with the cancel is the retry sweep's to drive.
  if (ctx.outOfTime()) {
    return { amountRefundedPaise: 0, refundPct, status: "PENDING" };
  }
  const outcome = await driveRefundOwed(owed, {
    initiatedByUserId: ctx.initiatedByUserId,
  });
  switch (outcome.kind) {
    case "refunded":
    case "replayed":
      return {
        amountRefundedPaise: outcome.refund.amountRefundedPaise,
        refundPct,
        ...(quote.lessEarlierRefunds ? { lessEarlierRefunds: true } : {}),
        status: outcome.refund.status === "PENDING" ? "PENDING" : "REFUNDED",
        ...(credit ? { requiresManualReview: false } : {}),
        ...(outcome.refund.rail ? { rail: outcome.refund.rail } : {}),
        ...unpaidChargeOf(ctx.unpaidCharge),
      };
    case "settled":
      return {
        amountRefundedPaise: 0,
        refundPct,
        status: "NOTHING_REFUNDABLE",
      };
    case "blocked":
      return { amountRefundedPaise: 0, refundPct, status: "PENDING" };
    case "failed":
      return failedCancelRefund(outcome, owed, quote, refundPct, ctx);
  }
}

/** Reports a failed drive once; the marker stays for the retry sweep. */
async function failedCancelRefund(
  { error: err, stuck }: { error: unknown; stuck: boolean },
  owed: RefundOwedMarker,
  quote: BookingRefundQuote,
  refundPct: number,
  ctx: Parameters<typeof settleCancelRefund>[2],
): Promise<CancelRefund> {
  const credit = quote.creditRestoresInFull;
  reportRefundFailure(err, credit ? "bookings" : "appointments");
  // Sentry is an alert channel rather than a queue anyone works; money owed
  // on a cancelled booking also lands on the durable ops surface.
  await recordSystemErrorSafe({
    organizationId: ctx.organizationId,
    category: "PAYMENT",
    summary: credit
      ? "Credit-funded booking cancelled but the credit restoration failed"
      : `Cancellation refund failed for payment ${owed.paymentId}; ` +
        `${refundPct}% of ${ctx.grossPaise} paise is still owed`,
    err,
    context: {
      appointmentId: ctx.appointmentId,
      paymentId: owed.paymentId,
      refundPct,
      tierRefundPct: quote.tierRefundPct,
      attemptedPaise: owed.amountPaise,
      refundablePaise: ctx.refundablePaise,
    },
  });
  // The marker stays owed for the retry sweep until its attempts are spent.
  if (!stuck || (await refundLeftPending(err))) {
    return { amountRefundedPaise: 0, refundPct, status: "PENDING" };
  }
  return {
    amountRefundedPaise: 0,
    refundPct,
    status: "FAILED",
    ...(credit ? { requiresManualReview: true } : {}),
  };
}

type AttendeesByRail = {
  all: string[];
  gateway: string[];
  credits: string[];
  internal: string[];
  /** Members who had not paid their own price yet. */
  unpaid: { userId: string; paymentId: string }[];
  free: string[];
  /** Payment id → payer, so a failed seat refund can be told apart. */
  payerOf: Map<string, string>;
};

/** A buyer seat that is confirmed, or held under a SUCCEEDED payment, read on the cancel's own transaction. */
async function hasConfirmedSeat(
  tx: Tx,
  appointmentId: string,
): Promise<boolean> {
  const seats = await tx.appointmentParticipant.findMany({
    where: { appointmentId, role: "LEARNER", ...liveParticipant() },
    select: { userId: true, status: true },
  });
  if (seats.length === 0) return false;
  if (seats.some((seat) => seat.status !== "HELD")) return true;
  const paid = await tx.payment.count({
    where: {
      appointmentId,
      ...LIVE_SUCCEEDED_PAYMENT_WHERE,
      userId: { in: seats.map((seat) => seat.userId) },
    },
  });
  return paid > 0;
}

/** Where a paid seat's money goes back to; a member who has not paid their own price gets none. */
function railOf(
  paymentIntent: string,
  byMember: PaidByMember | undefined,
): "gateway" | "credits" | "internal" | "unpaid" {
  if (byMember) {
    return byMember.charges.some((charge) => charge.paid)
      ? "gateway"
      : "unpaid";
  }
  if (isFreeCreditIntent(paymentIntent)) return "credits";
  return isInternalFundedIntent(paymentIntent) ? "internal" : "gateway";
}

/**
 * Every attendee of a group event, sorted by how their seat was
 * funded: a paid seat by its payment's rail, a seat with no payment as free.
 * Read off the seats as well as the payments, so a free seat is not skipped.
 */
async function eventAttendeesByRail(
  appointmentId: string,
): Promise<AttendeesByRail> {
  const [payments, seats] = await Promise.all([
    prisma.payment.findMany({
      where: { appointmentId, ...LIVE_SUCCEEDED_PAYMENT_WHERE },
      select: {
        id: true,
        userId: true,
        paymentIntent: true,
        amountPaise: true,
        originalAmountPaise: true,
      },
    }),
    prisma.appointmentParticipant.findMany({
      where: { appointmentId, role: "LEARNER", ...liveParticipant() },
      select: { userId: true },
    }),
  ]);
  const seated = new Set(seats.map((s) => s.userId));
  const out: AttendeesByRail = {
    all: [],
    gateway: [],
    credits: [],
    internal: [],
    unpaid: [],
    free: [],
    payerOf: new Map(),
  };
  const paid = new Set<string>();
  const paidByMember = await readPaidByMember(prisma, payments);
  for (const p of payments) {
    // A seat given back earlier was already told (and refunded) when it left.
    if (!seated.has(p.userId)) continue;
    if (
      isPriceFreePayment({
        paymentIntent: p.paymentIntent,
        amountPaise: Number(p.amountPaise),
        listPricePaise: Number(p.originalAmountPaise),
      })
    )
      continue;
    paid.add(p.userId);
    out.payerOf.set(p.id, p.userId);
    const rail = railOf(p.paymentIntent, paidByMember.get(p.id));
    if (rail === "unpaid") {
      out.unpaid.push({ userId: p.userId, paymentId: p.id });
    } else out[rail].push(p.userId);
  }
  for (const seat of seats) {
    if (!paid.has(seat.userId)) out.free.push(seat.userId);
  }
  out.all = Array.from(new Set([...paid, ...out.free]));
  return out;
}

/**
 * One email per rail; a class series refunds only the sessions not yet held.
 * A payer whose seat refund failed gets a neutral line, never a money claim.
 */
function attendeeEmailGroups(
  a: AttendeesByRail,
  isClass: boolean,
  failedPaymentIds: readonly string[],
  disputedPaymentIds: readonly string[],
  plans: ReadonlyMap<string, EventSeatPlan>,
) {
  const payers = (paymentIds: readonly string[]) =>
    new Set(paymentIds.flatMap((id) => a.payerOf.get(id) ?? []));
  const failed = payers(failedPaymentIds);
  const disputed = payers(disputedPaymentIds);
  const ok = (ids: string[]) =>
    uniq(ids).filter((id) => !failed.has(id) && !disputed.has(id));
  const cash = isClass
    ? "Your refund for the sessions not yet held has started and usually reaches you in 5–7 working days."
    : "Your full refund for this event has started and usually reaches you in 5–7 working days.";
  return [
    { userIds: ok(a.gateway), refundText: cash },
    {
      userIds: ok(a.credits),
      refundText: "Your credits have been restored.",
    },
    {
      userIds: ok(a.internal),
      refundText:
        "The amount has been returned to the sponsoring organisation's balance.",
    },
    ...a.unpaid.map(({ userId, paymentId }) => {
      const plan = plans.get(paymentId);
      return {
        userIds: ok([userId]),
        refundText:
          (plan?.kind === "owe" &&
            plan.member &&
            unpaidChargeLine(plan.member)) ||
          undefined,
      };
    }),
    {
      userIds: Array.from(failed),
      refundText: "Your refund is being processed.",
    },
    {
      userIds: Array.from(disputed),
      refundText: REFUND_WAITS_FOR_DISPUTE_TEXT,
    },
    { userIds: uniq(a.free), refundText: undefined },
  ].filter((g) => g.userIds.length > 0);
}

const uniq = (ids: string[]) => Array.from(new Set(ids));

type NoticeCanceller = "expert" | "learner" | "system";

/** Whose cancel the booked people are always told of. */
function cancelNoticeKind(
  byStaff: boolean,
  byPayer: boolean,
): RequiredNoticeKind {
  if (byStaff) return "CANCELLED_BY_STAFF";
  return byPayer ? "CANCELLED_BY_ORGANISATION" : "CANCELLED_BY_HOST";
}

// The name the cancellation email gives the canceller; an organisation is named, the platform reads "Familiarise".
function cancellerName(
  canceller: NoticeCanceller,
  names: { expertName?: string; learnerName?: string },
  organizationName?: string,
): string {
  if (canceller === "expert") {
    return names.expertName || "The expert";
  }
  if (canceller === "learner") {
    return names.learnerName || "The learner";
  }
  return organizationName || "Familiarise";
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ appointmentId: string }> },
) {
  // One budget from the instant the request started: the cancel commits by
  // `commitBy` or refuses with nothing changed; the rest is for what follows the commit.
  const deadline = requestDeadline();
  const commitBy = endingEarlier(deadline, AFTER_COMMIT_RESERVE_MS);
  // An operator (ADMIN or STAFF, the class-wide cancel door included) reads refusals with ids and next steps.
  let opsViewer = false;
  try {
    // #1583 D-P0-02 — fresh, ban-aware read; 401 / 403 / 503 shapes are the helper's.
    const authResult = await requireApiAuth({ expectUser: true });
    if (authResult.error) return authResult.error;
    const { session } = authResult;
    opsViewer = isPrivileged(session.user.role);
    // #1319 — this route triggers refunds/reallocation and had no limiter.
    const limited = await applyRateLimit(eventMutationLimiter, session.user.id);
    if (limited) return limited;

    const { appointmentId } = await params;

    // Parse optional request body for cancellation reason
    let validatedData: CancelBody = {};
    try {
      const text = await request.text();
      if (text) {
        const parsed = JSON.parse(text);
        const result = CancelAppointmentSchema.safeParse(parsed);
        if (!result.success) {
          return NextResponse.json(
            {
              error: "Validation failed",
              code: "VALIDATION_FAILED",
              details: result.error.issues,
            },
            { status: 400 },
          );
        }
        validatedData = result.data;
      }
    } catch {
      // Body parsing is optional - continue without it
    }

    // Fetch appointment BEFORE transaction to avoid timeout on heavy queries
    const appointment = await prisma.appointment.findUnique({
      where: { id: appointmentId },
      // Four optional booking branches: one joined statement, not one per level.
      relationLoadStrategy: "join",
      include: {
        consultation: {
          include: {
            consultationPlan: {
              include: {
                expertProfile: PROFILE_WITH_USER_SELECT,
              },
            },
            requestedBy: {
              include: { user: { select: { id: true, name: true } } },
            },
          },
        },
        mentorship: {
          include: {
            mentorshipPlan: {
              include: {
                expertProfile: PROFILE_WITH_USER_SELECT,
              },
            },
            requestedBy: {
              include: { user: { select: { id: true, name: true } } },
            },
          },
        },
        webinar: {
          include: {
            webinarPlan: {
              include: {
                expertProfile: PROFILE_WITH_USER_SELECT,
              },
            },
          },
        },
        class: {
          include: {
            classPlan: {
              include: {
                expertProfile: PROFILE_WITH_USER_SELECT,
              },
            },
          },
        },
        // Notification copy only. The refund tier reads the whole booking's
        // next undelivered session instead (#1006, cancellation-scope.ts) —
        // this row's earliest slot is the wrong answer for a mentorship.
        occurrences: {
          where: LIVE_SLOT_WHERE,
          orderBy: { startsAt: "asc" },
          select: { startsAt: true, completionStatus: true },
        },
      },
    });

    if (!appointment) {
      return NextResponse.json(
        { error: "Appointment not found", code: "NOT_FOUND" },
        { status: 404 },
      );
    }

    const actor = await resolveCancelActor(appointment, session.user);
    const { isParticipant, isPrivilegedUser, orgActor } = actor;

    // A platform operator who is not a party cancels only through the audited,
    // money-bounded door, which grants this request.
    const doorRefusal = platformCancelDoorRefusal(request, {
      privileged: isPrivilegedUser,
      party: isParticipant,
    });
    if (doorRefusal) return doorRefusal;

    // A stranger gets the unknown id's answer, so a status never says an id exists.
    if (!actor.knowsBooking) {
      return NextResponse.json(
        { error: "Appointment not found", code: "NOT_FOUND" },
        { status: 404 },
      );
    }
    if (!actor.authorized) {
      return NextResponse.json(
        {
          error: "You are not authorized to cancel this appointment",
          code: "FORBIDDEN",
        },
        { status: 403 },
      );
    }

    // A paying organisation's cancel names the organisation, not the platform. Read before anything
    // is cancelled: a read that failed after it would leave the learner untold.
    const cancellingOrganization = actor.sponsorOrganizationId
      ? await prisma.organization.findUnique({
          where: { id: actor.sponsorOrganizationId },
          select: { name: true },
        })
      : null;
    const organizationName = cancellingOrganization?.name ?? undefined;

    if (orgActor) {
      await refusePayerBeforeVerdict(
        prisma,
        { appointmentId, userId: session.user.id },
        new Date(),
      );
    }

    // #1527 decision 6 — a suspended learner keeps join, not cancel, on an
    // org-funded booking; refused before any refund logic.
    if (
      actor.isLearner &&
      !isPrivilegedUser &&
      (await isSuspendedInFundingOrg(
        session.user.id,
        appointment.organizationId,
      ))
    ) {
      return membershipSuspendedResponse();
    }

    // Extract notification data BEFORE transaction (appointment will be deleted)
    let expertUserId: string | undefined;
    let learnerUserId: string | undefined;
    let expertName: string | undefined;
    let learnerName: string | undefined;
    let planTitle: string | undefined;
    const appointmentType: string = appointment.appointmentType;
    // One session's time says nothing true about a whole mentorship or class.
    const isPlan = !!appointment.mentorship || !!appointment.class;
    const startsAt = isPlan
      ? null
      : (appointment.occurrences?.[0]?.startsAt ?? null);

    if (appointment.consultation) {
      expertUserId =
        appointment.consultation.consultationPlan?.expertProfile?.user?.id;
      learnerUserId = appointment.consultation.requestedBy?.user?.id;
      expertName =
        appointment.consultation.consultationPlan?.expertProfile?.user?.name ||
        undefined;
      learnerName =
        appointment.consultation.requestedBy?.user?.name || undefined;
      planTitle = appointment.consultation.consultationPlan?.title;
    } else if (appointment.mentorship) {
      expertUserId =
        appointment.mentorship.mentorshipPlan?.expertProfile?.user?.id;
      learnerUserId = appointment.mentorship.requestedBy?.user?.id;
      expertName =
        appointment.mentorship.mentorshipPlan?.expertProfile?.user?.name ||
        undefined;
      learnerName = appointment.mentorship.requestedBy?.user?.name || undefined;
      planTitle = appointment.mentorship.mentorshipPlan?.title;
    } else if (appointment.webinar || appointment.class) {
      // #1003 — group events had no recipients assembled at all, so cancelling
      // one told nobody. The organiser is the expert on the plan; the
      // attendees are gathered after the refund fan-out below.
      const plan =
        appointment.webinar?.webinarPlan ?? appointment.class?.classPlan;
      expertUserId = plan?.expertProfile?.user?.id;
      expertName = plan?.expertProfile?.user?.name || undefined;
      planTitle = plan?.title;
    }

    // A live dispute freezes a 1:1 booking: its refund could pay twice against
    // the chargeback. A class or webinar carries every seat's payment, so one
    // seat's dispute never blocks the event; that seat's owed refund waits.
    if (
      !appointment.class &&
      !appointment.webinar &&
      (await hasActiveDisputeForAppointment(appointmentId))
    ) {
      return NextResponse.json(
        {
          error:
            "This appointment has an open payment dispute and can't be cancelled until it resolves.",
          code: "DISPUTE_ACTIVE",
        },
        { status: 409 },
      );
    }

    const isExclusiveType =
      !!appointment.consultation || !!appointment.mentorship;

    // #1006 — the refund facts are resolved BEFORE the cancel writes and, as
    // of #1695, INSIDE the appointment lock and transaction (see below).
    //
    // The read must precede the cancel: the transaction stamps every
    // SCHEDULED/RESCHEDULED slot CANCELLED, and "which session is still owed"
    // is derived from exactly those two statuses. Resolved afterwards, the
    // booking always looks like it has no live session left, every
    // learner-initiated cancellation falls to the 0% tier, and the refund is
    // silently skipped. Resolved before the lock, a reschedule or a capture
    // landing in the gap quoted the wrong tier against the wrong payment.
    const bookingRef = {
      appointmentId,
      consultationId: appointment.consultationId,
      mentorshipId: appointment.mentorshipId,
    };

    // Prepare cancellation data. `status` is NOT here: the transition helpers
    // own that column, and their `data` type excludes it so a caller cannot
    // write a status past the CAS.
    const cancellationData = {
      cancellationReason: (validatedData.reason as CancellationReason) || null,
      cancellationNotes: validatedData.notes || null,
      cancelledAt: new Date(),
      cancelledById: session.user.id,
    };

    // Audit attribution for every BookingStatusHistory row this cancel writes
    // (#1322 A12).
    const auditMeta: CancelAuditMeta = {
      actorUserId: session.user.id,
      reason: validatedData.reason ?? null,
      organizationId: appointment.organizationId,
    };

    // The booking's own edge says when an organisation cancelled it; the click's reason stays on its sessions' edges.
    const bookingAuditMeta: CancelAuditMeta = actor.forOrganisation
      ? { ...auditMeta, reason: CANCELLED_FOR_ORGANISATION }
      : auditMeta;

    // One scope for both sweeps below, resolved before the transaction opens.
    const sweepScope = cancelSweepScope(appointment);

    // Cancellable from-states: never COMPLETED (history), never CANCELLED
    // (idempotency — a double-cancel must not re-run refunds), never
    // REJECTED/EXPIRED (nothing to cancel). The guard rides the WHERE and is
    // re-evaluated under the row lock (B2/B16 — the #825 CAS doctrine), so a
    // cancel racing the capture webhook resolves to exactly one winner.
    // The set lives in lib/booking/transitions.ts so the map is canonical (#836).

    // #1780 R-3 — the live roster, read before the cancel releases it: free
    // and credit seats are told too, each with its rail's words.
    const attendees =
      appointment.class || appointment.webinar
        ? await eventAttendeesByRail(appointmentId)
        : null;

    const { isExpertInitiated, isExpertSideCancel, hostProfileId } = actor;

    let eventKind: "class" | "webinar" | null = null;
    if (appointment.class) eventKind = "class";
    else if (appointment.webinar) eventKind = "webinar";
    const eventId = appointment.class?.id ?? appointment.webinar?.id ?? null;
    // Platform staff who are not a party cancel for the platform, not for a side.
    const staffCancel = isPrivilegedUser && !isParticipant;
    const hostSide: CancelSide = actor.forOrganisation
      ? "organisation"
      : "expert";
    const partySide: CancelSide = isExpertInitiated ? hostSide : "learner";
    const cancelSide: CancelSide = staffCancel ? "staff" : partySide;
    const eventRefundReason = wholeEventCancelRefundReason(
      eventKind ?? "event",
      validatedData.reason ?? "cancelled",
      staffCancel,
    );

    // Transaction for critical database operations only
    // #1319 — serialize lifecycle mutations per appointment (lock order:
    // appointment first, before any learner/slot key a future change adds).
    // Whole-event cancel takes the event's checkout key first (event → appointment),
    // so no seat checkout commits a HELD seat under a cancel's participant sweep.
    const eventCheckoutKey =
      eventKind && eventId
        ? {
            appointmentType: eventKind === "class" ? "CLASS" : "WEBINAR",
            eventId,
          }
        : null;
    // Read now: the cancel ends the booking's extra sessions with it, and the notice says so.
    const hadExtras =
      !!(appointment.class ?? appointment.mentorship) &&
      (await hasExtrasAhead(prisma, appointmentId));
    // Both lock tiers of a run share one deadline, minted when the run starts
    // and ending in time for the write to start before `commitBy`.
    const runCancel = async (captureLanded: boolean) => {
      const { withEventCheckoutLock, withAppointmentLock } = requestLockTiers(
        lockWaitUntil(commitBy, CANCEL_WRITE),
      );
      return withEventCheckoutLock(eventCheckoutKey, (renewEventLock) =>
        withAppointmentLock(appointmentId, (lock) =>
          bookingTransaction(
            async (tx) => {
              // The CAS below is pinned to this read, so a capture committing
              // after it makes the cancel match zero rows instead of cancelling
              // a paid booking with no refund.
              const observedStatus = await readRequestStatus(tx, appointment);
              if (appointment.mentorship)
                await lockBookingPayments(tx, appointmentId);
              // #1695 — the quote's inputs (the next live session, the SUCCEEDED
              // payment and its refundable balance, the frozen policy) are read
              // under the lock, before the CAS terminalises the slots, on the
              // transaction's own client (#1435).
              const bookingCtx = isExclusiveType
                ? await resolveBookingRefundContext(bookingRef, undefined, tx)
                : null;
              // A class's or a plan's session that has ended is priced as held, so it stays and waits for its verdict.
              const sessionScope = {
                ...sweepScope,
                ...(appointment.class && {
                  NOT: deliveredUnjudgedWhere(cancellationData.cancelledAt),
                }),
                ...(appointment.mentorship && {
                  id: { notIn: bookingCtx?.awaitingVerdictIds ?? [] },
                }),
              };
              // A session about to start, under way or already held is the
              // outcome machinery's to settle, never a cancel's.
              const windowRefusal = cancelWindowRefusal(
                bookingCtx?.windowState ??
                  (await readCancelWindowState(tx, {
                    appointmentId,
                    classId: appointment.classId,
                  })),
                { appointmentId },
                isExpertInitiated ? "host" : "buyer",
              );
              if (windowRefusal) throw windowRefusal;
              // A void whose negative verdict is unconfirmed may yet be held, so a class's, a
              // consultation's or a plan's cancel waits for it; a booking that cost nothing cancels.
              const paidPayment = bookingCtx?.paidPayment ?? null;
              const waitsOnVerdict = appointment.class
                ? await anySeatCarriesMoney(tx, appointmentId)
                : isExclusiveType &&
                  paidPayment !== null &&
                  !isPriceFreePayment(paidPayment);
              if (waitsOnVerdict) {
                const pending = await pendingVoidRefusal(tx, {
                  appointmentId,
                  readerUserId: session.user.id,
                  action: pendingVoidCancelAction(appointment),
                });
                if (pending) {
                  throw new Refusal({
                    code: "CANCEL_WAITS_FOR_VERDICT",
                    userMessage: pending,
                    context: { appointmentId },
                  });
                }
              }
              // The quote is pure and runs before the CAS, so a click bound to a
              // stale figure is refused with nothing committed.
              const quoteInput =
                bookingCtx && paidPayment
                  ? {
                      policy: bookingCtx.policy,
                      hoursUntilNextSession: bookingCtx.hoursUntilNextSession,
                      slotsTotal: bookingCtx.slotsTotal,
                      sessionsRemaining: bookingCtx.sessionsRemaining,
                      sessionsTotal: bookingCtx.sessionsTotal,
                      sessionsRefunded: bookingCtx.sessionsRefunded,
                      sessionsCompleted: bookingCtx.sessionsCompleted,
                      scheduledStarts: bookingCtx.scheduledStarts,
                      nowMs: bookingCtx.quotedAtMs,
                      alreadyRefundedPaise: bookingCtx.alreadyRefundedPaise,
                      payers: bookingCtx.payers,
                      outageVoids: bookingCtx.outageVoids,
                      expertAbsentVoids: bookingCtx.expertAbsentVoids,
                      unsettledVoid: bookingCtx.unsettledVoidIds.length > 0,
                      isMentorship: !!appointment.mentorship,
                      isExpertInitiated,
                      // Both halves are load-bearing: `free_` with a
                      // non-zero amount is a mixed payment on the money arm.
                      isFreeCreditFunded:
                        paidPayment.amountPaise === 0 &&
                        paidPayment.paymentIntent.startsWith("free_"),
                      grossPaise: paidPayment.amountPaise,
                      refundablePaise: paidPayment.refundablePaise,
                    }
                  : null;
              const quoted = quoteInput ? quoteBookingRefund(quoteInput) : null;
              // A plan with no referral credit still consumed (a 100% discount,
              // or credit already returned) has nothing for a human to return.
              const quote =
                quoted?.creditReturnNeedsReview &&
                paidPayment &&
                (await creditStillUsedPaise(tx, paidPayment.id)) <= 0
                  ? { ...quoted, creditReturnNeedsReview: false }
                  : quoted;
              if (quote && paidPayment) {
                const member = await quoteMemberPart(
                  tx,
                  appointment,
                  paidPayment,
                  quote,
                );
                const shown = {
                  ...quote,
                  refundPaise: shownRefundPaise(paidPayment, quote.refundPaise),
                  member,
                };
                assertQuoteMatchesClick(shown, validatedData, {
                  sawUnpaid:
                    captureLanded || validatedData.expectedPaid === false,
                  priceFree: isPriceFreePayment(paidPayment),
                  awaiting: bookingCtx?.awaitingVerdictIds.length ?? 0,
                });
              }

              // An unpaid booking's live payment dies with it: a capture landing
              // later finds EXPIRED and is parked + refunded. Expired before the
              // request CAS, in the capture's own lock order (payment → request).
              const pendingExpiry = isExclusiveType
                ? await expirePendingPaymentsInTx(tx, {
                    appointmentId,
                    reason: "booking cancelled before payment",
                  })
                : null;
              if (
                isExclusiveType &&
                !paidPayment &&
                (await tx.payment.count({
                  where: { appointmentId, ...LIVE_SUCCEEDED_PAYMENT_WHERE },
                })) > 0
              ) {
                throw new CaptureLandedError();
              }
              const cancellableFrom =
                observedStatus && CANCELLABLE_FROM.includes(observedStatus)
                  ? [observedStatus]
                  : [...CANCELLABLE_FROM];

              // Update appointment status based on type — through the CAS helpers,
              // which bake the same allowed-from set into the WHERE and append the
              // BookingStatusHistory row this route used to skip entirely.
              let moved = false;
              try {
                if (appointment.consultation) {
                  await transitionConsultationRequest(tx, {
                    ...bookingAuditMeta,
                    appointmentId,
                    where: { id: appointment.consultation.id },
                    to: "CANCELLED",
                    data: cancellationData,
                    fromIn: cancellableFrom,
                  });
                  moved = true;
                } else if (appointment.mentorship) {
                  await transitionMentorshipRequest(tx, {
                    ...bookingAuditMeta,
                    appointmentId,
                    // Pinned to the removed-session count the quote read, so a
                    // support refund committing meanwhile makes this re-quote.
                    where: {
                      id: appointment.mentorship.id,
                      ...(bookingCtx
                        ? { sessionsRefunded: bookingCtx.sessionsRefunded }
                        : {}),
                    },
                    to: "CANCELLED",
                    data: cancellationData,
                    fromIn: cancellableFrom,
                  });
                  moved = true;
                } else if (appointment.webinar) {
                  // Explicit allowed-from (was notIn) — robust against future enum
                  // additions (#837).
                  await transitionWebinarEvent(tx, {
                    ...bookingAuditMeta,
                    appointmentId,
                    where: { id: appointment.webinar.id },
                    to: "CANCELLED",
                    fromIn: EVENT_ALLOWED_FROM.CANCELLED,
                  });
                  moved = true;
                } else if (appointment.class) {
                  await transitionClassEvent(tx, {
                    ...bookingAuditMeta,
                    appointmentId,
                    where: { id: appointment.class.id },
                    to: "CANCELLED",
                    fromIn: EVENT_ALLOWED_FROM.CANCELLED,
                  });
                  moved = true;
                }
              } catch (err) {
                // The helper's zero-row throw IS the old `moved === 0`; the client
                // contract stays NOT_CANCELLABLE rather than ILLEGAL_TRANSITION.
                if (!(err instanceof IllegalTransitionError)) throw err;
              }
              if (!moved && appointment.mentorship && bookingCtx) {
                const now = await tx.mentorship.findUnique({
                  where: { id: appointment.mentorship.id },
                  select: { sessionsRefunded: true },
                });
                if (now && now.sessionsRefunded !== bookingCtx.sessionsRefunded)
                  throw new PlanRefundLandedError();
              }
              if (!moved && observedStatus) {
                const nowStatus = await readRequestStatus(tx, appointment);
                if (
                  nowStatus !== observedStatus &&
                  nowStatus &&
                  CANCELLABLE_FROM.includes(nowStatus)
                ) {
                  throw new CaptureLandedError();
                }
              }
              if (!moved) {
                throw Object.assign(
                  new Error(
                    "This appointment can no longer be cancelled (already cancelled, completed, or expired).",
                  ),
                  { httpStatus: 409, code: NOT_CANCELLABLE },
                );
              }
              // #1851 decision 2 — the org's own trail, beside the booking's.
              if (orgActor) {
                await recordActForOrg(tx, {
                  actor: orgActor,
                  action: "cancel",
                  appointmentId,
                  reason: validatedData.reason,
                });
              }

              // The refund this cancel owes commits with the cancel, so a death
              // before the refund leaves a marker the retry sweep drives. A free
              // booking owes none: no refund record and no refund notice.
              const owed =
                quote && paidPayment && !isPriceFreePayment(paidPayment)
                  ? cancelRefundOwed(
                      appointmentId,
                      paidPayment.id,
                      quote,
                      cancelSide,
                    )
                  : null;
              // An outage found after this cancel is priced against what it paid.
              if (
                appointment.mentorship &&
                quoteInput &&
                paidPayment &&
                !isExpertInitiated
              ) {
                await recordPlanCancelQuote(tx, {
                  appointmentId,
                  paymentId: paidPayment.id,
                  outageVoidIds: bookingCtx?.fullPriceVoidIds ?? [],
                  quote: quoteInput,
                });
              }
              if (appointment.mentorship && quoteInput && paidPayment) {
                await coverWithGoodwill(tx, {
                  paymentId: paidPayment.id,
                  owedPaise: owedWithoutGoodwillPaise(quoteInput, {
                    goodwillPaise: paidPayment.goodwillPaise,
                    removedShortPaise: bookingCtx?.removedShortPaise ?? 0,
                  }),
                  sendsPaise: quote?.refundPaise ?? 0,
                  goodwillPaise: paidPayment.goodwillPaise,
                  key: `cancel:${appointmentId}`,
                  reason: "plan cancelled",
                });
              }
              // Only the door that owns the marker drives it; a payment already
              // owing another door's refund refuses the cancel with nothing
              // committed, so this cancel's debt is never left undurable.
              if (owed && !(await stampRefundOwed(tx, owed))) {
                throw await heldMarkerRefusal(tx, owed.paymentId, {
                  appointmentId,
                });
              }
              // The voided session this cancel priced in full is settled in the same
              // commit, so the day-14 sweep and the ops door pay nothing more for it.
              const voidIds = bookingCtx?.unsettledVoidIds ?? [];
              if (voidIds.length > 0) {
                const settled = await tx.appointmentOccurrence.updateMany({
                  where: {
                    id: { in: voidIds },
                    completionStatus: "VOIDED",
                    seatsSettledAt: null,
                    deletedAt: null,
                  },
                  data: { seatsSettledAt: cancellationData.cancelledAt },
                });
                if (settled.count !== voidIds.length) {
                  throw new VoidSettledElsewhereError();
                }
              }
              // The undelivered share of a credit-funded plan is returned by
              // hand; the durable row commits with the cancel.
              if (quote?.creditReturnNeedsReview && paidPayment) {
                await recordSystemEvent({
                  db: tx,
                  strict: true,
                  category: "BOOKING",
                  severity: "WARN",
                  message: `Credit seat ${paidPayment.id} needs a partial credit return`,
                  context: {
                    paymentId: paidPayment.id,
                    appointmentId,
                    sessionsTotal: bookingCtx?.sessionsTotal,
                    sessionsCompleted: bookingCtx?.sessionsCompleted,
                  },
                  correlationId: `partial-credit:${paidPayment.id}`,
                });
              }
              // With no refund to cascade, the mentorship's kept tranches
              // start their hold in this commit. A plan whose credit return is
              // pending review keeps them unheld until ops returns the credit
              // or closes the return; either stamps them.
              if (
                !owed &&
                paidPayment &&
                appointment.mentorship &&
                !quote?.creditReturnNeedsReview
              ) {
                await stampTranchesOnCancel(tx, {
                  paymentId: paidPayment.id,
                  now: cancellationData.cancelledAt,
                });
              }
              // An expert's own cancel of a confirmed booking or seat, free or paid,
              // records a strike; strikes are private to the expert and to operations.
              if (
                isExpertSideCancel &&
                hostProfileId &&
                (paidPayment !== null ||
                  observedStatus === "APPROVED" ||
                  (eventKind !== null &&
                    (await hasConfirmedSeat(tx, appointmentId))))
              ) {
                const cancelledSessions =
                  await tx.appointmentOccurrence.findMany({
                    where: { ...sessionScope, ...LIVE_SLOT_WHERE },
                    select: { id: true },
                  });
                await recordExpertStrike(tx, {
                  expertProfileId: hostProfileId,
                  cause: "EXPERT_CANCEL",
                  appointmentId,
                  occurrenceIds: cancelledSessions.map((o) => o.id),
                  organizationId: appointment.organizationId,
                });
              }
              // Each class seat's ledger, read under the locks on this
              // transaction and before it tombstones the sessions below, so the
              // series refunds exactly what was not delivered as of this commit.
              const seriesLedgers = appointment.class
                ? await classSeriesLedgers(
                    appointment.class.id,
                    tx,
                    cancellationData.cancelledAt,
                  )
                : undefined;
              const eventPlans =
                eventKind && eventId
                  ? await stampWholeEventRefundsOwed(tx, {
                      kind: eventKind,
                      eventId,
                      reason: eventRefundReason,
                      ledgers: seriesLedgers,
                      // Each seat is released below at this instant.
                      releasedAt: cancellationData.cancelledAt,
                    })
                  : null;

              // Soft-cancel: mark slots as CANCELLED instead of deleting.
              // CRITICAL: Do NOT delete appointments — Payment records have onDelete: Cascade
              // and deleting appointments would permanently destroy payment/refund/dispute audit trail.
              //
              // RESCHEDULED counts too. A slot released by a pending reschedule is not
              // SCHEDULED, so filtering on SCHEDULED alone left those rows in a
              // non-terminal state on a booking that no longer exists — and proposals
              // hang off exactly those rows.
              //
              // The from-set rides in `fromIn`, never in `where`: the helper
              // overwrites `completionStatus` in the caller's WHERE with its own
              // from-set, so a status left there is silently discarded.
              // A cancelled booking or event frees its host's times: tell anyone waiting.
              const holdNotices = await stageNoticesForAppointmentHolds(
                tx,
                appointmentId,
                { includeConfirmed: true },
              );
              const slotsCancelled = await transitionOccurrenceCompletion(tx, {
                ...auditMeta,
                where: sessionScope,
                to: "CANCELLED",
                // The tombstone is half of the soft-cancel: without it the row
                // still occupies the expert's calendar for every reader that
                // filters on `deletedAt: null` (#676 A10, the shape
                // cleanup-abandoned-payments already writes).
                data: { deletedAt: new Date() },
                // An UNVERIFIED session stays as it is: the quote counted it
                // delivered and it waits on the ops review list for a verdict.
                fromIn: SLOT_RESCHEDULABLE_FROM,
                // A booking whose sessions are all delivered or already terminal
                // is still cancellable; matching no live slot is not a conflict.
                allowZero: true,
              });
              // With a refund owed, its own cascade does this after returning its share.
              if (
                !owed &&
                paidPayment &&
                appointment.mentorship &&
                appointment.organizationId
              ) {
                await settleCloseWithoutRefund(tx, appointmentId);
              }
              // Every participant of the cancelled engagement; an event keeps
              // the client seats this commit released, so it revokes only those.
              let releasedSeatUserIds: string[] | null = null;
              if (eventKind) {
                releasedSeatUserIds = await transitionParticipantSeats(
                  tx,
                  sweepScope,
                  "CANCELLED",
                  {
                    reason: "event_cancelled",
                    actorUserId: session.user.id,
                    at: cancellationData.cancelledAt,
                  },
                );
              } else {
                await transitionParticipant(tx, sweepScope, "CANCELLED");
              }
              // An event revokes the seats this commit released; a 1:1 its learner.
              const revokedUserIds =
                releasedSeatUserIds ?? (learnerUserId ? [learnerUserId] : []);
              const seatRevocation = await persistSeatRevocationInTx(
                tx,
                appointmentId,
                revokedUserIds,
              );

              await declineOpenReschedules(tx, appointmentId, auditMeta);

              return {
                success: true,
                cancellationReason: validatedData.reason,
                cancelledAt: cancellationData.cancelledAt,
                // Slots actually cancelled; terminal history stays live by contract.
                slotsCancelled,
                webinarId: appointment.webinar?.id,
                classId: appointment.class?.id,
                paidPayment,
                quote,
                owed,
                holdNotices,
                eventPlans,
                gatewayCancels: pendingExpiry?.gatewayCancels ?? [],
                revokedUserIds,
                seatRevocation,
              };
            },
            {
              budget: { deadline: commitBy, stage: CANCEL_WRITE },
              beforeAttempt: async () => {
                await renewEventLock();
                await renewAppointmentLock(lock);
              },
            },
          ),
        ),
      );
    };
    const committed = await runCancel(false)
      .catch((err: unknown) => {
        if (err instanceof CaptureLandedError) return runCancel(true);
        if (err instanceof PlanRefundLandedError) return runCancel(false);
        throw err;
      })
      .catch(async (err: unknown) => {
        // A retry after a 504 finds the booking already cancelled by this
        // caller (its requote differs once the first click refunded): answer
        // with what that click committed. Otherwise the original 409 stands.
        const replay =
          isNotCancellable(err) || err instanceof CancelRefundQuoteError
            ? await safeReplayCommittedCancel(appointment, session.user.id)
            : null;
        if (replay) return { replay };
        throw err;
      })
      // Out of time before the commit: the door's busy answer, nothing changed.
      .catch((err: unknown) => {
        throw asOutOfTime(err, "cancel");
      });
    // A replayed 1:1 click runs no transaction, so its learner's row is persisted here.
    if ("replay" in committed) {
      await revokeEndedSeatAccess(
        appointmentId,
        learnerUserId ? [learnerUserId] : [],
        undefined,
        deadline.until,
      );
      return NextResponse.json(withAmountCurrency(committed.replay));
    }
    const {
      holdNotices,
      paidPayment,
      quote,
      owed,
      gatewayCancels,
      eventPlans,
      revokedUserIds,
      seatRevocation,
      ...result
    } = committed;
    // The cancel is committed. From here a spent budget fails nothing: the refund
    // and revocation steps stop at the deadline and their sweeps finish them.
    await flushBackupInterestNotices(holdNotices);
    await cancelGatewayOrders(
      gatewayCancels,
      { op: "cancel.gateway-cancel", appointmentId },
      deadline,
    );

    // B1 — policy-driven refund, AFTER the cancel tx commits, under the key the
    // owed marker carries; the CAS above runs this block at most once per click.
    let refund: CancelRefund | null = null;
    if (paidPayment && quote) {
      refund = owed
        ? await settleCancelRefund(owed, quote, {
            appointmentId,
            organizationId: appointment.organizationId ?? null,
            initiatedByUserId: session.user.id,
            refundablePaise: paidPayment.refundablePaise,
            grossPaise: paidPayment.amountPaise,
            unpaidCharge:
              paidPayment.paidByMember && owed.amountPaise !== null
                ? unpaidChargeAfter(paidPayment.paidByMember, owed.amountPaise)
                : undefined,
            outOfTime: deadline,
          })
        : quote.creditReturnNeedsReview
          ? {
              amountRefundedPaise: 0,
              refundPct: quote.refundPct,
              status: "PENDING",
              requiresManualReview: true,
              rail: "CREDITS",
            }
          : {
              // Two different facts, and the buyer is owed different words for
              // each: the policy tier is genuinely zero, or the tier is positive
              // but nothing is left to give back.
              amountRefundedPaise: 0,
              refundPct: quote.refundPct,
              status:
                quote.refundPct > 0 && paidPayment.refundablePaise <= 0
                  ? "NOTHING_REFUNDABLE"
                  : "POLICY_ZERO",
            };

      // A refunded mentorship stamps its remaining tranches AFTER the refund,
      // so allocateCycleClawback sees holdUntilAt: null (rank 0) on undelivered
      // cycles and a failed or pending refund does not release them for payout.
      if (
        owed &&
        appointment.mentorship &&
        (refund.status === "REFUNDED" || refund.status === "NOTHING_REFUNDABLE")
      ) {
        try {
          await stampTranchesOnCancel(prisma, {
            paymentId: paidPayment.id,
            now: result.cancelledAt,
          });
        } catch (stampErr) {
          reportRefundFailure(stampErr, "appointments");
          await recordSystemErrorSafe({
            organizationId: appointment.organizationId ?? null,
            category: "PAYMENT",
            summary: `Failed to stamp mentorship tranches after cancel for payment ${paidPayment.id}`,
            err: stampErr,
            context: { appointmentId, paymentId: paidPayment.id },
          });
        }
      }
    }

    // A whole-event cancel refunds every attendee in full; the seats
    // were stamped owed in the cancel commit, and this drives a bounded bite of
    // them now, leaving the rest to the retry sweep.
    let eventRefund: WholeEventRefundSummary | null = null;
    if (eventKind && eventId && eventPlans) {
      eventRefund = await refundWholeEventPayments(
        eventKind,
        eventId,
        eventRefundReason,
        session.user.id,
        { plans: eventPlans, until: deadline.until },
      );
    }

    // Chat and room access end with the booking; this settles the rows the cancel committed.
    await revokeEndedSeatAccess(
      appointmentId,
      revokedUserIds,
      seatRevocation,
      deadline.until,
    );

    let canceller: NoticeCanceller = "system";
    if (isExpertSideCancel) canceller = "expert";
    else if (session.user.id === learnerUserId) canceller = "learner";

    // Notification metadata (for fire-and-forget notifications after transaction)
    const notificationMeta = {
      expertUserId,
      learnerUserId,
      expertName,
      learnerName,
      planTitle,
      appointmentType,
      dateTime: startsAt?.toISOString(),
    };

    // #1003 — every paid attendee of a cancelled group event has to hear about
    // it too. They have no 1:1 counterpart on the booking, so they are read off
    // the payments, exactly as the moderation bulk-cancel does.
    const attendeeUserIds = attendees ? attendees.all : [];

    // #1580 C-P1-5 — the event's accepted collaborators hear about it too.
    let collaboratorIds: string[] = [];
    if (appointment.webinar?.webinarPlan) {
      collaboratorIds = await collaboratorUserIds(
        "webinar",
        appointment.webinar.webinarPlan.id,
      );
    } else if (appointment.class?.classPlan) {
      collaboratorIds = await collaboratorUserIds(
        "class",
        appointment.class.classPlan.id,
      );
    }

    // Fire-and-forget: notify both parties about cancellation
    const userIds = Array.from(
      new Set(
        [
          notificationMeta.expertUserId,
          notificationMeta.learnerUserId,
          ...attendeeUserIds,
          ...collaboratorIds,
        ].filter((id): id is string => !!id),
      ),
    );
    // The host side cancelled: the buyer and every attendee hear it whatever
    // their switches say; a staff cancel reaches every party but the actor.
    let toldAlways: (string | undefined)[] = [];
    if (staffCancel) toldAlways = userIds;
    else if (isExpertInitiated || actor.sponsorOrganizationId) {
      toldAlways = [learnerUserId, ...attendeeUserIds];
    }
    const bookedUserIds = toldAlways.filter(
      (id): id is string => !!id && id !== session.user.id,
    );
    const shownReason = reasonWithExtras(
      validatedData.reason || undefined,
      hadExtras,
    );
    if (userIds.length > 0) {
      // A refund still pending at the gateway has started; only a settled one is on its way.
      const refundText =
        refund?.status === "REFUNDED"
          ? refund.rail === "CREDITS"
            ? "Your credits have been restored."
            : refund.rail === "INTERNAL"
              ? "The amount has been returned to the sponsoring organisation's balance."
              : // The amount is in paise, so the currency is INR by construction.
                refundOnItsWay(refund.amountRefundedPaise, "INR")
          : refund?.status === "PENDING" && refund.amountRefundedPaise > 0
            ? refundStartedText(refund.amountRefundedPaise, "INR")
            : undefined;
      const outageNote =
        refundText &&
        outageRefundNote(owed?.reason, refund?.amountRefundedPaise ?? 0);
      const listUrl = notificationHref(
        appointment.organizationId,
        "appointments",
      );
      const bellPayload = {
        ...notificationScope(appointment.organizationId),
        appointmentType: notificationMeta.appointmentType,
        expertName: notificationMeta.expertName || "Expert",
        learnerName: notificationMeta.learnerName || "Learner",
        planTitle: planTitleOrSessionLabel(
          notificationMeta.planTitle,
          notificationMeta.appointmentType,
        ),
        dateTime: notificationMeta.dateTime,
        reason: shownReason,
        cancelledBy: canceller,
        ...(organizationName ? { organizationName } : {}),
      };
      const requiredBell: TriggerOptions | undefined =
        bookedUserIds.length > 0
          ? {
              required: {
                kind: cancelNoticeKind(
                  staffCancel,
                  actor.sponsorOrganizationId !== null,
                ),
                recipients: bookedUserIds,
              },
            }
          : undefined;
      const now = Date.now();
      const endedPlan = isPlan && {
        plan: {
          kind: appointment.class
            ? ("class" as const)
            : ("mentorship" as const),
          title: bellPayload.planTitle,
          // A released session has no time of its own to list.
          sessions: (appointment.occurrences ?? [])
            .filter(
              (s) =>
                s.completionStatus === "SCHEDULED" &&
                s.startsAt.getTime() > now,
            )
            .map((s) => s.startsAt),
        },
      };
      const emailArgs = {
        appointmentId,
        startsAt,
        ...endedPlan,
        cancelledBy: cancellerName(
          canceller,
          notificationMeta,
          organizationName,
        ),
        reason: shownReason,
        dashboardUrl: listUrl,
      };
      const attendeeGroups =
        attendees && eventRefund
          ? attendeeEmailGroups(
              attendees,
              !!appointment.class,
              eventRefund.failures
                .filter((f) => !f.waitsForDispute)
                .map((f) => f.paymentId),
              eventRefund.failures
                .filter((f) => f.waitsForDispute)
                .map((f) => f.paymentId),
              eventPlans ?? new Map(),
            )
          : [];
      const [bellResults, ...stagedEmailBatches] = await Promise.all([
        // One bell per link, matching the emails: an event's attendees lost the booking with their seats.
        Promise.all(
          [
            {
              recipients: userIds.filter((id) => !attendeeUserIds.includes(id)),
              openable: appointmentId,
            },
            {
              recipients: userIds.filter((id) => attendeeUserIds.includes(id)),
              openable: null,
            },
          ]
            .filter((group) => group.recipients.length > 0)
            .map((group) =>
              notifyAppointmentCancelled(
                group.recipients,
                {
                  ...bellPayload,
                  ...bookingNoticeLink(group.openable, listUrl),
                },
                // A list-link bell still names its booking on the outbox row.
                group.openable
                  ? requiredBell
                  : {
                      ...requiredBell,
                      entityRef: `appointment:${appointmentId}`,
                    },
              ).catch((err) => {
                console.error(
                  "Failed to send appointment cancellation notification:",
                  err,
                );
                return [];
              }),
            ),
        ).then((results) => results.flat()),
        // Email is required only for buyers and attendees (`attendeeUserIds`);
        // unlike the bell, the host side's copies follow their switches.
        ...attendeeGroups.map((group) =>
          stageAppointmentCancelledEmail(prisma, {
            ...emailArgs,
            userIds: group.userIds,
            attendeeUserIds: group.userIds,
            onCalendar: true,
            refundText: group.refundText,
            refundUserIds: group.refundText ? group.userIds : [],
          }).catch(() => []),
        ),
        stageAppointmentCancelledEmail(prisma, {
          appointmentId,
          userIds: userIds.filter((id) => !attendeeUserIds.includes(id)),
          attendeeUserIds: [learnerUserId],
          startsAt,
          ...endedPlan,
          onCalendar: true,
          cancelledBy: cancellerName(
            canceller,
            notificationMeta,
            organizationName,
          ),
          reason: shownReason,
          refundText: outageNote
            ? `${refundText.replace(/\.$/, "")}. ${outageNote}`
            : refundText,
          refundUserIds: refund
            ? [learnerUserId].filter((id): id is string => !!id)
            : [],
          // An event's ended seats get the list link above; the parties left can open the booking.
          dashboardUrl: appointmentItemHref(appointmentId),
        }).catch(() => []),
      ]);
      await flushNotificationsAfter(
        {
          bells: (bellResults ?? []).map((r) => r?.staged),
          emails: [
            {
              rows: stagedEmailBatches.flat(),
              emailType: "APPOINTMENT_CANCELLED",
            },
          ],
        },
        "cancel-route",
      );
    }

    return NextResponse.json(
      withAmountCurrency({ ...result, refund, eventRefund }),
    );
  } catch (error) {
    await reportSeatSessionsUnknownFrom(error);
    if (isRefusal(error)) {
      await recordRefundNeedsSupport(error);
      const message =
        (opsViewer ? opsHeldMarkerMessage(error) : null) ?? error.userMessage;
      return NextResponse.json(
        { error: message, code: error.code },
        { status: error.httpStatus },
      );
    }
    if (error instanceof CancelRefundQuoteError) {
      return NextResponse.json(
        withAmountCurrency({
          error: error.message,
          code: error.code,
          refundPaise: error.quote.refundPaise,
          refundPct: error.quote.refundPct,
          lessEarlierRefunds: error.quote.lessEarlierRefunds,
          creditRestoresInFull: error.quote.creditRestoresInFull,
          sessionsAwaitingResult: error.sessionsAwaitingResult,
          outageSessions: error.quote.outage.sessions,
          outageRefundPaise: error.quote.outage.paise,
          memberRefundPaise: error.quote.member.refundPaise,
          memberCancelledPaise: error.quote.member.cancelledPaise,
        }),
        { status: error.httpStatus },
      );
    }
    // #1319 — lock outcomes are structured, never a 500.
    if (error instanceof BookingLockUnavailableError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.httpStatus },
      );
    }
    if (error instanceof AppointmentBusyError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.httpStatus },
      );
    }
    if (error instanceof Error && "httpStatus" in error) {
      const status =
        typeof (error as { httpStatus?: number }).httpStatus === "number"
          ? (error as { httpStatus: number }).httpStatus
          : 500;
      const code =
        "code" in error && typeof (error as { code?: string }).code === "string"
          ? (error as { code: string }).code
          : undefined;
      return NextResponse.json(
        { error: error.message, ...(code && { code }) },
        { status },
      );
    }
    if (error instanceof Error && error.message === "Appointment not found") {
      return NextResponse.json(
        { error: "Appointment not found", code: "NOT_FOUND" },
        { status: 404 },
      );
    }

    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "appointments" } },
    );
    console.error("Error canceling appointment:", error);
    return NextResponse.json(
      { error: "Failed to cancel appointment" },
      { status: 500 },
    );
  }
}
