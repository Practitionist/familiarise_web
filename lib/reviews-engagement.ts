import type {
  PaymentLegSource,
  PaymentStatus,
  Prisma,
  RefundStatus,
  ReviewTrack,
} from "@prisma/client";

import { refundableBalancePaise } from "@/lib/payments/refundable-balance";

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

/** The facts the rule reads, for a review read that needs nothing else from these relations. */
export const reviewEngagementSelect = {
  appointmentId: true,
  track: true,
  appointment: { select: { payments: bookingPaymentsArgs } },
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
}

/** A review row carrying {@link reviewEngagementSelect}, alone or merged into a wider select. */
export interface ReviewEngagementFacts {
  appointmentId: string | null;
  track: ReviewTrack | null;
  appointment: { payments: EngagementPayment[] } | null;
  learnerProfile: { user: { payments: EngagementPayment[] } } | null;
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

/** Money charged and all of it returned by SUCCEEDED refunds; a credit or licence funding is never read as refunded. */
function fullyRefunded(p: EngagementPayment): boolean {
  const gross = Number(p.amountPaise);
  if (gross <= 0) return false;
  const refunds = p.refunds
    .filter((r) => r.status === "SUCCEEDED")
    .map((r) => ({ amountPaise: Number(r.amountPaise), status: r.status }));
  return refundableBalancePaise(gross, { refunds, disputes: [] }) === 0;
}

/**
 * A review counts toward a score only when value above zero was charged for the
 * reviewer's engagement and the SUCCEEDED refunds for it do not cover all of it.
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
