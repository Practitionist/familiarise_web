import type {
  DisputeStatus,
  PaymentLegSource,
  PaymentStatus,
  Prisma,
  RefundStatus,
  ReviewTrack,
} from "@prisma/client";

import {
  REFUNDABLE_BALANCE_SELECT,
  refundableBalancePaise,
} from "@/lib/payments/refundable-balance";

/**
 * Why a review does not count toward its expert's score. It stays published and
 * carries this as a tag; null means it counts.
 */
export type ReviewEngagementTag = "FREE" | "REFUNDED";

/** The words a review card shows for each tag. */
export const REVIEW_ENGAGEMENT_LABEL: Record<ReviewEngagementTag, string> = {
  FREE: "Free session",
  REFUNDED: "Refunded",
};

const SETTLED_PAYMENT = {
  paymentStatus: "SUCCEEDED",
  deletedAt: null,
} satisfies Prisma.PaymentWhereInput;

/** The payment facts the rule reads; a read may add its own fields beside them. */
export const engagementPaymentSelect = {
  appointmentId: true,
  paymentStatus: true,
  deletedAt: true,
  amountPaise: true,
  originalAmountPaise: true,
  legs: {
    where: { source: { in: ["REFERRAL_CREDIT", "LICENSE"] } },
    select: { source: true, amountPaise: true },
  },
  refunds: {
    where: { status: "SUCCEEDED", deletedAt: null },
    select: { amountPaise: true, status: true },
  },
  disputes: REFUNDABLE_BALANCE_SELECT.disputes,
  /** What each credit usage still holds; a credit given back is decremented to zero or deleted. */
  creditUsages: { select: { amountPaise: true } },
} satisfies Prisma.PaymentSelect;

/** A 1:1 booking is the reviewer's whole engagement, so every settled payment on it speaks for it, whoever paid. */
export const bookingPaymentsArgs = {
  where: {
    ...SETTLED_PAYMENT,
    appointment: { webinarId: null, classId: null },
  },
  select: engagementPaymentSelect,
} satisfies Prisma.Appointment$paymentsArgs;

/** A group event is shared by every seat, so only the reviewer's own settled seat payment speaks for theirs. */
export const seatPaymentsArgs = {
  where: {
    ...SETTLED_PAYMENT,
    appointment: {
      OR: [{ webinarId: { not: null } }, { classId: { not: null } }],
      expertReviews: { some: { deletedAt: null } },
    },
  },
  select: engagementPaymentSelect,
} satisfies Prisma.User$paymentsArgs;

/** The expert of the plan behind a group review's event: its host. */
export const eventHostSelect = {
  webinar: { select: { webinarPlan: { select: { expertProfileId: true } } } },
  class: { select: { classPlan: { select: { expertProfileId: true } } } },
} satisfies Prisma.AppointmentSelect;

/** The facts the rule reads, for a review read that needs nothing else from these relations. */
export const reviewEngagementSelect = {
  appointmentId: true,
  expertProfileId: true,
  track: true,
  appointment: {
    select: { payments: bookingPaymentsArgs, ...eventHostSelect },
  },
  learnerProfile: {
    select: { user: { select: { payments: seatPaymentsArgs } } },
  },
} satisfies Prisma.ExpertReviewSelect;

type Paise = number | bigint;

interface EngagementPayment {
  appointmentId: string | null;
  paymentStatus: PaymentStatus;
  deletedAt: Date | null;
  amountPaise: Paise;
  originalAmountPaise: Paise;
  legs: { source: PaymentLegSource; amountPaise: Paise }[];
  refunds: { amountPaise: Paise; status: RefundStatus }[];
  disputes: {
    amountPaise: Paise;
    status: DisputeStatus;
    deductedAmountPaise: Paise | null;
  }[];
  creditUsages: { amountPaise: Paise }[];
}

/** A review row carrying {@link reviewEngagementSelect}, alone or merged into a wider select. */
export interface ReviewEngagementFacts {
  appointmentId: string | null;
  track: ReviewTrack | null;
  appointment: { payments: EngagementPayment[] } | null;
  learnerProfile: { user: { payments: EngagementPayment[] } } | null;
}

/** A review row carrying the reviewed expert and {@link eventHostSelect} under its appointment. */
export interface EventHostFacts {
  expertProfileId: string;
  track: ReviewTrack | null;
  appointment: {
    webinar?: { webinarPlan: { expertProfileId: string | null } | null } | null;
    class?: { classPlan: { expertProfileId: string | null } | null } | null;
  } | null;
}

/**
 * A group review rates the event and its host only: one on another expert's
 * profile (a co-presenter copy kept for moderation) neither counts nor is listed.
 */
export function isCoPresenterCopy(review: EventHostFacts): boolean {
  if (review.track !== "GROUP") return false;
  const host =
    review.appointment?.webinar?.webinarPlan?.expertProfileId ??
    review.appointment?.class?.classPlan?.expertProfileId ??
    null;
  return host !== null && host !== review.expertProfileId;
}

/** Value charged for one payment: money to the payer or their organisation, credits the payer held, or a licence seat at its list price. */
function chargedPaise(p: EngagementPayment): number {
  let charged = Number(p.amountPaise);
  for (const leg of p.legs) {
    if (leg.source === "REFERRAL_CREDIT") charged += Number(leg.amountPaise);
    if (leg.source === "LICENSE") charged += Number(p.originalAmountPaise);
  }
  return charged;
}

function creditsCharged(p: EngagementPayment): number {
  return p.legs
    .filter((leg) => leg.source === "REFERRAL_CREDIT")
    .reduce((sum, leg) => sum + Number(leg.amountPaise), 0);
}

/** Money returned by SUCCEEDED refunds and lost chargebacks, as the refundable balance counts them. */
function moneyReturned(p: EngagementPayment): boolean {
  const gross = Number(p.amountPaise);
  if (gross <= 0) return true;
  return (
    refundableBalancePaise(gross, {
      refunds: p.refunds
        .filter((r) => r.status === "SUCCEEDED")
        .map((r) => ({ amountPaise: Number(r.amountPaise), status: r.status })),
      disputes: p.disputes.map((d) => ({
        amountPaise: Number(d.amountPaise),
        status: d.status,
        deductedAmountPaise:
          d.deductedAmountPaise === null ? null : Number(d.deductedAmountPaise),
      })),
    }) === 0
  );
}

/**
 * Everything charged came back: the money in full, and every credit usage behind
 * the payment given back. A licence seat is never read as refunded.
 */
function fullyRefunded(p: EngagementPayment): boolean {
  const credits = creditsCharged(p);
  if (Number(p.amountPaise) <= 0 && credits <= 0) return false;
  const creditsReturned =
    credits <= 0 ||
    p.creditUsages.every((usage) => Number(usage.amountPaise) <= 0);
  return creditsReturned && moneyReturned(p);
}

/**
 * A review counts toward a score only when value above zero was charged for the
 * reviewer's engagement and not all of it came back (refunds, a lost chargeback,
 * credits given back).
 * A review with no booking on record keeps counting, as it always has.
 */
export function reviewEngagementTag(
  review: ReviewEngagementFacts,
): ReviewEngagementTag | null {
  if (!review.appointmentId) return null;
  const payments =
    review.track === "GROUP"
      ? (review.learnerProfile?.user.payments ?? [])
      : (review.appointment?.payments ?? []);
  const charged = payments.filter(
    (p) =>
      p.appointmentId === review.appointmentId &&
      p.paymentStatus === "SUCCEEDED" &&
      p.deletedAt === null &&
      chargedPaise(p) > 0,
  );
  if (charged.length === 0) return "FREE";
  return charged.every(fullyRefunded) ? "REFUNDED" : null;
}
