/**
 * #1775 P-1 — what `/checkout/pay/[paymentId]` shows.
 *
 * For Razorpay an approval or trial "pay-link" is the ORDER ID, so no surface
 * could open it. This read decides, for the payer only, whether the order can
 * be opened as-is, must be re-minted first (EXPIRED/FAILED or past its
 * window), is already paid, or is no longer payable. The re-mint reuses the
 * existing paths — `mintApprovalPaymentAfterCommit` for consultations,
 * `remintTrialPayLink` for trials — never a second writer.
 */

import {
  AppointmentStatus,
  PaymentGateway,
  PaymentStatus,
  ScheduledEventStatus,
  TrialStatus,
} from "@prisma/client";

import prisma from "@/lib/prisma";
import {
  approvalMintConflict,
  mintApprovalPaymentAfterCommit,
} from "@/lib/booking/approve-request";
import {
  PRE_MINT_INTENT_PREFIX,
  isPreMintIntent,
} from "@/lib/payments/pre-mint-intent";
import { remintTrialPayLink } from "@/lib/trials/pay-link";
import { liveOccurrenceWhere } from "@/lib/appointments/occurrences";
import { paymentDiscountBreakdown } from "@/lib/appointments/payment-display";
import { RELEASED_PARTICIPANT_STATUSES } from "@/lib/booking/participants";
import { checkoutGatewayDeadline } from "@/lib/payments/constants";
import { goHref } from "@/lib/dashboard/go";
import { consumerStateCodeSchema } from "@/schemas/checkout";
import {
  isPublicExpertProfile,
  publicProfileFacts,
} from "@/lib/profiles/public-profile";
import {
  expertUnavailablePayMessage,
  lateCapturePayMessage,
} from "@/lib/booking/closed-sale-copy";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";

export interface PayPageOrder {
  orderId: string;
  paymentId: string;
  amount: number;
  currency: string;
  /** Mirrors Payment.paymentStatus so the sheet can refuse a stale order. */
  status: string;
}

export interface PayPageSummary {
  amount: number;
  taxAmount: number;
  originalAmount: number;
  discountCode: string | null;
  codeDiscount: number;
  welcomeDiscount: number;
  credits: number;
  currency: string;
  /** What is bought, as the buyer knows it; never the row's own description. */
  title: string;
  /** When a mentorship starts, in its own scheduling zone; null for anything else. */
  planStart: { at: Date; zone: string } | null;
  /** A webinar or class seat, which is held, rather than a link that is open. */
  isSeat: boolean;
  /** The last moment to pay, as checkout gives it; a seat's comes before its hold ends. */
  payBy: Date | null;
}

export type PayPageState =
  | { kind: "not_found" }
  | { kind: "paid"; href: string }
  | { kind: "redirect"; href: string }
  | {
      kind: "open";
      order: PayPageOrder;
      summary: PayPageSummary;
      needsBuyerState: boolean;
      /** Pre-fills the state picker; mirrors the checkout tax context. */
      taxContext: { billingStateCode: string | null };
    }
  | {
      kind: "unpayable";
      doneHref: string;
      /** What the way on is called when it is not the booking. */
      doneLabel?: string;
      message: string;
      /** The expert's page, when another time is what the payer needs. */
      pickHref?: string;
    };

/** Why an order cannot be paid, as the payer reads it; never the expert's standing. */
export const UNPAYABLE_MESSAGE =
  "This booking can no longer be paid for here. It may have been cancelled, or its payment window may have closed. You can request it again from the expert's page.";

/** The hour went after this request's pay window closed: to another booking, or to one of the learner's own. */
export const TIME_TAKEN_MESSAGE =
  "Your payment window closed, and the time you asked for is no longer free for both you and the expert. No new payment was started. You can pick another time.";

type SeatKind = "webinar" | "class";

/** The time to pay for a seat has passed; a late capture still confirms it when a place is free. */
export const seatClosedMessage = (kind: SeatKind): string =>
  `The time to pay for this seat has ended. If you already paid, don't pay again: we confirm your seat if one is still free, or refund you in full. If you didn't pay, you can take a seat again from the ${kind}'s page.`;

/** The seat was given back, so nothing can confirm it: a capture on it is refunded. */
export const seatReleasedMessage = (kind: SeatKind): string =>
  `This seat is no longer held for you. If you were charged, the money is refunded automatically. You can take a seat again from the ${kind}'s page.`;

/** The host called the event off, or it is over. */
export const eventClosedMessage = (kind: SeatKind): string =>
  `This ${kind} was cancelled or has ended, so you can't pay for it. If you were charged, the money is refunded automatically.`;

const PLAN_FACTS = {
  select: {
    id: true,
    title: true,
    expertProfile: { select: { id: true, ...publicProfileFacts } },
  },
} as const;

const PAY_PAGE_SELECT = {
  id: true,
  userId: true,
  deletedAt: true,
  paymentStatus: true,
  paymentGateway: true,
  paymentIntent: true,
  amountPaise: true,
  originalAmountPaise: true,
  taxAmountPaise: true,
  welcomeDiscountPaise: true,
  discountCode: { select: { code: true } },
  legs: {
    where: { source: "REFERRAL_CREDIT" as const },
    select: { source: true, amountPaise: true },
  },
  appointmentParticipants: { select: { status: true } },
  expiresAt: true,
  consumerStateCode: true,
  appointmentId: true,
  user: {
    select: {
      learnerProfile: { select: { id: true, billingStateCode: true } },
    },
  },
  appointment: {
    select: {
      appointmentType: true,
      webinar: {
        select: { status: true, deletedAt: true, webinarPlan: PLAN_FACTS },
      },
      class: {
        select: { status: true, deletedAt: true, classPlan: PLAN_FACTS },
      },
      // The event's last live session: none left to run means nothing to sell.
      occurrences: {
        where: liveOccurrenceWhere,
        orderBy: { endsAt: "desc" as const },
        take: 1,
        select: { endsAt: true },
      },
      consultation: {
        select: {
          id: true,
          status: true,
          pendingPaymentUrl: true,
          consultationPlan: PLAN_FACTS,
        },
      },
      mentorship: {
        select: {
          id: true,
          status: true,
          pendingPaymentUrl: true,
          schedulingPeriodStartsAt: true,
          schedulingTimezone: true,
          mentorshipPlan: PLAN_FACTS,
        },
      },
      trial: {
        select: {
          id: true,
          status: true,
          paymentId: true,
          pendingPaymentUrl: true,
          paymentDueAt: true,
          mentorshipPlanId: true,
          mentorshipPlan: PLAN_FACTS,
          learnerProfile: { select: { userId: true } },
          appointment: {
            select: {
              id: true,
              occurrences: {
                where: { deletedAt: null },
                orderBy: { startsAt: "asc" as const },
                take: 1,
                select: { startsAt: true, endsAt: true },
              },
            },
          },
        },
      },
    },
  },
} as const;

/** An open order with no buyer state must collect one before it is paid (CGST Rule 46(f)). */
export function payNeedsBuyerState(row: {
  paymentStatus: PaymentStatus;
  consumerStateCode: string | null;
}): boolean {
  return (
    row.paymentStatus === PaymentStatus.PENDING &&
    row.consumerStateCode === null
  );
}

type PayPageRow = NonNullable<Awaited<ReturnType<typeof readPayPageRow>>>;

function readPayPageRow(paymentId: string) {
  return prisma.payment.findUnique({
    relationLoadStrategy: "join",
    where: { id: paymentId },
    select: PAY_PAGE_SELECT,
  });
}

function detailHref(row: PayPageRow): string {
  const learnerId = row.user.learnerProfile?.id;
  // a payer without a learner profile is an edge case (defensive,
  // not the normal path); auto still resolves the viewer's own side.
  return learnerId && row.appointmentId
    ? `/dashboard/learner/${learnerId}/appointments/${row.appointmentId}`
    : goHref("auto", "payments");
}

/** The webinar or class whose seat this order pays for; null for every other sale. */
function seatOf(row: PayPageRow) {
  const { webinar, class: batch } = row.appointment ?? {};
  if (webinar) {
    return {
      kind: "webinar" as const,
      status: webinar.status,
      deletedAt: webinar.deletedAt,
      plan: webinar.webinarPlan,
      href: `/explore/programs/plans/webinars/${webinar.webinarPlan.id}`,
    };
  }
  if (batch) {
    return {
      kind: "class" as const,
      status: batch.status,
      deletedAt: batch.deletedAt,
      plan: batch.classPlan,
      href: `/explore/programs/plans/classes/${batch.classPlan.id}`,
    };
  }
  return null;
}

/** The plan behind the order; its expert facts never reach the browser. */
function planOf(row: PayPageRow) {
  const booking = row.appointment;
  return (
    booking?.consultation?.consultationPlan ??
    booking?.mentorship?.mentorshipPlan ??
    booking?.trial?.mentorshipPlan ??
    seatOf(row)?.plan ??
    null
  );
}

const expertOf = (row: PayPageRow) => planOf(row)?.expertProfile ?? null;

function titleOf(row: PayPageRow): string {
  const title = planOf(row)?.title;
  if (!title) return "Your booking";
  return row.appointment?.trial ? `Trial session: ${title}` : title;
}

function payByOf(row: PayPageRow): Date | null {
  return row.expiresAt
    ? checkoutGatewayDeadline(row.expiresAt, row.appointment?.appointmentType)
    : null;
}

/** The expert takes no bookings, so the order is never opened again, captured or not. */
function expertUnavailable(row: PayPageRow): boolean {
  const expert = expertOf(row);
  return !!expert && !isPublicExpertProfile(expert);
}

/** The unpayable answer; an expert who takes no bookings is named as such, with no way back offered. */
function unpayable(
  row: PayPageRow,
): Extract<PayPageState, { kind: "unpayable" }> {
  return {
    kind: "unpayable",
    doneHref: detailHref(row),
    message: expertUnavailable(row)
      ? // A real order may have been captured; only a never-minted one promises no charge.
        expertUnavailablePayMessage(!isPreMintIntent(row.paymentIntent))
      : UNPAYABLE_MESSAGE,
  };
}

const ENDED_REQUEST = new Set<AppointmentStatus>([
  AppointmentStatus.EXPIRED,
  AppointmentStatus.REJECTED,
  AppointmentStatus.CANCELLED,
]);

/** The request or trial behind the order has ended. */
function bookingEnded(row: PayPageRow): boolean {
  const { consultation, mentorship, trial } = row.appointment ?? {};
  if (consultation) return ENDED_REQUEST.has(consultation.status);
  if (mentorship) return ENDED_REQUEST.has(mentorship.status);
  return trial?.status === TrialStatus.CANCELLED;
}

function isLive(row: PayPageRow, now: Date): boolean {
  return (
    row.paymentStatus === PaymentStatus.PENDING &&
    (!row.expiresAt || row.expiresAt > now) &&
    !isPreMintIntent(row.paymentIntent)
  );
}

/** Why a seat's order opens nothing now, as the buyer reads it; null while it can still be paid. */
function seatRefusal(
  row: PayPageRow,
  seat: NonNullable<ReturnType<typeof seatOf>>,
  now: Date,
): string | null {
  const lastSession = row.appointment?.occurrences[0];
  if (
    seat.status !== ScheduledEventStatus.SCHEDULED ||
    seat.deletedAt ||
    !lastSession ||
    lastSession.endsAt < now
  ) {
    return eventClosedMessage(seat.kind);
  }
  const released = row.appointmentParticipants.some(({ status }) =>
    RELEASED_PARTICIPANT_STATUSES.includes(status),
  );
  if (released) return seatReleasedMessage(seat.kind);
  const payBy = payByOf(row);
  return isLive(row, now) && (!payBy || payBy > now)
    ? null
    : seatClosedMessage(seat.kind);
}

/** A seat's order: opened as it stands, or closed with the way back to its event. It is never re-minted. */
function seatState(
  row: PayPageRow,
  seat: NonNullable<ReturnType<typeof seatOf>>,
  now: Date,
): PayPageState {
  const message = seatRefusal(row, seat, now);
  if (!message) return openState(row);
  // An expert who takes no bookings has no public event page to go to.
  if (expertUnavailable(row)) {
    return {
      ...unpayable(row),
      doneHref: goHref("auto", "payments"),
      doneLabel: "Go to your payments",
    };
  }
  return {
    kind: "unpayable",
    doneHref: seat.href,
    doneLabel: `Go to the ${seat.kind}`,
    message,
  };
}

/** What a re-mint came to: a live order, none, or none because the hour is taken. */
type Remint = "live" | "refused" | "time_taken";

/**
 * Re-mint a dead order through the request's own path. The stale link is
 * cleared by a CAS on the payable state first, because both mint paths treat
 * a stored link as "already live" and would hand the dead order back.
 */
async function remint(row: PayPageRow): Promise<Remint> {
  const { consultation, trial } = row.appointment ?? {};
  const payable = {
    status: AppointmentStatus.APPROVED_PENDING_PAYMENT,
  } as const;
  if (consultation) {
    await prisma.consultation.updateMany({
      where: { id: consultation.id, ...payable },
      data: { pendingPaymentUrl: null },
    });
    const out = await mintApprovalPaymentAfterCommit({
      kind: "consultation",
      id: consultation.id,
    });
    if (out.status === "mint_failed") {
      return approvalMintConflict(out.error)?.code === "SCHEDULE_CONFLICT"
        ? "time_taken"
        : "refused";
    }
    return out.status === "minted" || out.status === "already_live"
      ? "live"
      : "refused";
  }
  if (trial) {
    const cleared = await prisma.trial.updateMany({
      where: {
        id: trial.id,
        status: TrialStatus.AWAITING_PAYMENT,
        paymentId: null,
      },
      data: { pendingPaymentUrl: null },
    });
    if (cleared.count !== 1) return "refused";
    const link = await remintTrialPayLink({
      ...trial,
      pendingPaymentUrl: null,
    });
    return link === null ? "refused" : "live";
  }
  return "refused";
}

/** The payer's newest live order on the same appointment, after a re-mint. */
async function findLiveOrder(row: PayPageRow, now: Date) {
  if (!row.appointmentId) return null;
  return prisma.payment.findFirst({
    where: {
      appointmentId: row.appointmentId,
      userId: row.userId,
      deletedAt: null,
      paymentStatus: PaymentStatus.PENDING,
      OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
      // A row whose order is not minted yet has nothing to open.
      NOT: { paymentIntent: { startsWith: PRE_MINT_INTENT_PREFIX } },
    },
    orderBy: { createdAt: "desc" },
    select: { id: true },
  });
}

function openState(row: PayPageRow): PayPageState {
  const savedState = consumerStateCodeSchema.safeParse(
    row.user.learnerProfile?.billingStateCode,
  );
  const discounts = paymentDiscountBreakdown({
    ...row,
    hasDiscountCode: row.discountCode !== null,
  });
  const plan = row.appointment?.mentorship;
  return {
    kind: "open",
    order: {
      orderId: row.paymentIntent,
      paymentId: row.id,
      amount: row.amountPaise,
      currency: SETTLEMENT_CURRENCY,
      status: row.paymentStatus,
    },
    summary: {
      amount: row.amountPaise,
      taxAmount: row.taxAmountPaise,
      originalAmount: row.originalAmountPaise,
      discountCode: row.discountCode?.code ?? null,
      codeDiscount: discounts.codeDiscountPaise,
      welcomeDiscount: discounts.welcomeDiscountPaise,
      credits: row.legs.reduce((sum, leg) => sum + leg.amountPaise, 0),
      currency: SETTLEMENT_CURRENCY,
      title: titleOf(row),
      planStart: plan
        ? { at: plan.schedulingPeriodStartsAt, zone: plan.schedulingTimezone }
        : null,
      isSeat: seatOf(row) !== null,
      payBy: payByOf(row),
    },
    needsBuyerState: payNeedsBuyerState(row),
    taxContext: {
      billingStateCode: savedState.success ? savedState.data : null,
    },
  };
}

const NEVER_CONFIRMED = new Set<AppointmentStatus>([
  AppointmentStatus.EXPIRED,
  AppointmentStatus.REJECTED,
]);

/** A 1:1 or mentorship booking that ended without ever confirming; a capture on it is refunded. */
function neverConfirmed(row: PayPageRow): boolean {
  const { consultation, mentorship } = row.appointment ?? {};
  const status = consultation?.status ?? mentorship?.status;
  return status !== undefined && NEVER_CONFIRMED.has(status);
}

/** A recorded capture: a refund on a booking that never confirmed or whose expert takes none, otherwise paid. */
function capturedState(row: PayPageRow): PayPageState {
  if (expertUnavailable(row) && bookingEnded(row)) return unpayable(row);
  if (neverConfirmed(row)) {
    return {
      kind: "unpayable",
      doneHref: detailHref(row),
      message: lateCapturePayMessage(),
    };
  }
  return { kind: "paid", href: detailHref(row) };
}

/** A dead Razorpay order: a newer live one wins, else the booking's own path re-mints it. */
async function deadOrderState(
  row: PayPageRow,
  now: Date,
): Promise<PayPageState> {
  const newer = await findLiveOrder(row, now);
  if (newer) return { kind: "redirect", href: `/checkout/pay/${newer.id}` };
  const outcome = await remint(row);
  const expert = expertOf(row);
  if (outcome === "time_taken" && expert && isPublicExpertProfile(expert)) {
    return {
      kind: "unpayable",
      doneHref: detailHref(row),
      message: TIME_TAKEN_MESSAGE,
      pickHref: `/explore/experts/${expert.id}`,
    };
  }
  if (outcome !== "live") {
    // The refusal may be the expert's standing changing since the read above.
    return unpayable((await readPayPageRow(row.id)) ?? row);
  }
  const live = await findLiveOrder(row, now);
  if (!live) return unpayable(row);
  if (live.id !== row.id) {
    return { kind: "redirect", href: `/checkout/pay/${live.id}` };
  }
  const fresh = await readPayPageRow(row.id);
  return fresh && isLive(fresh, now) ? openState(fresh) : unpayable(row);
}

export async function resolvePayPage(
  paymentId: string,
  viewerUserId: string,
  now = new Date(),
): Promise<PayPageState> {
  const row = await readPayPageRow(paymentId);
  // 404, not 403: a payment id must not become an existence oracle.
  if (!row || row.deletedAt || row.userId !== viewerUserId) {
    return { kind: "not_found" };
  }
  if (row.paymentStatus === PaymentStatus.SUCCEEDED) return capturedState(row);
  if (row.paymentGateway !== PaymentGateway.RAZORPAY) {
    // Another rail keeps its hosted link, exactly as before this page existed.
    const hosted =
      row.appointment?.consultation?.pendingPaymentUrl ??
      row.appointment?.mentorship?.pendingPaymentUrl;
    return hosted && /^https?:\/\//.test(hosted)
      ? { kind: "redirect", href: hosted }
      : unpayable(row);
  }
  const seat = seatOf(row);
  if (seat) return seatState(row, seat, now);
  if (isLive(row, now)) return openState(row);
  return deadOrderState(row, now);
}
