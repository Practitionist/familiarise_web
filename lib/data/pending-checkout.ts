/**
 * What `/checkout/pending/[paymentId]` shows: one unpaid charge, as its payer
 * reads it. The viewer's id is in the WHERE, so another user's payment reads
 * as "not found" and never as "not yours".
 */

import type { PaymentStatus } from "@prisma/client";
import prisma from "@/lib/prisma";
import { toPlain } from "@/lib/data/serialize";
import {
  deriveCheckoutAmount,
  type CheckoutDiscountInput,
} from "@/lib/payments/pricing/derive-checkout-amount";
import { appointmentTypeToServiceType } from "@/lib/payments/tax/tax-engine";
import {
  currentGstRegime,
  type GstRegime,
} from "@/lib/payments/tax/gst-regime";
import { isRefusal } from "@/lib/errors/refusal";
import { getUserCredits } from "@/lib/referrals/service";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";

export interface PendingCheckout {
  paymentId: string;
  status: PaymentStatus;
  planTitle: string;
  currency: string;
  /** Plan price before discount, GST and credits. */
  basePaise: number;
  discountPaise: number;
  discountCode: string | null;
  taxPaise: number;
  creditsPaise: number;
  totalPaise: number;
  /** Re-derived total from live coupon/credit state; null when the held order used credits or a welcome discount, which the row does not fully describe. */
  currentTotalPaise: number | null;
  /** Why a re-quoted checkout differs from the held order; advisory while the Razorpay hold is active. */
  quoteStaleReason:
    | "COUPON_EXHAUSTED"
    | "COUPON_INVALID"
    | "CREDITS_SHORT"
    | "TAX_CHANGED"
    | null;
  expiresAt: Date | null;
  /** The booking the abandon door keys on; null for a charge with no booking. */
  appointmentId: string | null;
  learnerProfileId: string | null;
}

const planTitleSelect = { select: { title: true } } as const;

interface QuoteFreshnessInput {
  paymentStatus: PaymentStatus;
  amountPaise: number;
  originalAmountPaise: number;
  buyerCountry: string | null;
  /** The held order's take that funded promo: 0 on a host-org sale. */
  promoFeeBps: number;
  welcomeDiscountPaise: number | null;
  userId: string;
  appointmentType: Parameters<typeof appointmentTypeToServiceType>[0] | null;
  discountCode: {
    discountType: CheckoutDiscountInput["discountType"];
    percentBps: number | null;
    amountPaise: number | bigint | null;
    maxDiscountPaise: number | bigint | null;
    isActive: boolean;
    expiresAt: Date | null;
    maxUses: number | null;
    currentUses: number;
  } | null;
  creditsPaise: number;
  validHeldCreditsPaise: number;
  now: Date;
}

/** Evaluates live coupon validity while discounting this PENDING payment's own held slot. */
function resolveLiveCoupon(
  paymentStatus: PaymentStatus,
  liveCode: QuoteFreshnessInput["discountCode"],
  now: Date,
): {
  liveDiscount: CheckoutDiscountInput | null;
  staleReason: PendingCheckout["quoteStaleReason"];
} {
  if (!liveCode) {
    return { liveDiscount: null, staleReason: null };
  }
  const codeDead =
    !liveCode.isActive ||
    (liveCode.expiresAt !== null && now > liveCode.expiresAt);
  if (codeDead) {
    return { liveDiscount: null, staleReason: "COUPON_INVALID" };
  }
  const effectiveOtherUses =
    paymentStatus === "PENDING"
      ? liveCode.currentUses - 1
      : liveCode.currentUses;
  if (liveCode.maxUses !== null && effectiveOtherUses >= liveCode.maxUses) {
    return { liveDiscount: null, staleReason: "COUPON_EXHAUSTED" };
  }
  return {
    liveDiscount: {
      discountType: liveCode.discountType,
      percentBps: liveCode.percentBps,
      amountPaise:
        liveCode.amountPaise !== null ? Number(liveCode.amountPaise) : null,
      maxDiscountPaise:
        liveCode.maxDiscountPaise !== null
          ? Number(liveCode.maxDiscountPaise)
          : null,
    },
    staleReason: null,
  };
}

/**
 * Revalidates the held quote against live coupon, held+available wallet credits,
 * and current GST/LUT rules.
 */
async function resolveQuoteFreshness(input: QuoteFreshnessInput): Promise<{
  currentTotalPaise: number | null;
  quoteStaleReason: PendingCheckout["quoteStaleReason"];
}> {
  const coupon = resolveLiveCoupon(
    input.paymentStatus,
    input.discountCode,
    input.now,
  );
  let quoteStaleReason = coupon.staleReason;

  // Only query remaining wallet balance when non-expired VESTED credits held on this order fall short.
  if (
    input.creditsPaise > 0 &&
    input.validHeldCreditsPaise < input.creditsPaise
  ) {
    const liveBalance = (await getUserCredits(input.userId)).totalAvailable;
    if (liveBalance + input.validHeldCreditsPaise < input.creditsPaise) {
      quoteStaleReason ??= "CREDITS_SHORT";
    }
  }

  if (input.creditsPaise > 0 || input.welcomeDiscountPaise !== null) {
    return { currentTotalPaise: null, quoteStaleReason };
  }

  // The re-quote is advisory: an unusable PLATFORM_GSTIN leaves it unknown, never fails the page.
  let gstRegime: GstRegime;
  try {
    gstRegime = currentGstRegime();
  } catch (error) {
    if (!isRefusal(error)) throw error;
    return { currentTotalPaise: null, quoteStaleReason };
  }
  const rederived = await deriveCheckoutAmount({
    basePaise: input.originalAmountPaise,
    buyerCountry: input.buyerCountry ?? "IN",
    gstRegime,
    serviceType: input.appointmentType
      ? appointmentTypeToServiceType(input.appointmentType)
      : "CONSULTING",
    discount: coupon.liveDiscount,
    welcomeDiscount: null,
    promoFeeBps: input.promoFeeBps,
  });
  const currentTotalPaise = rederived.amount;
  if (currentTotalPaise !== input.amountPaise) {
    quoteStaleReason ??= "TAX_CHANGED";
  }

  return { currentTotalPaise, quoteStaleReason };
}

export async function readPendingCheckout(args: {
  paymentId: string;
  viewerUserId: string;
}): Promise<PendingCheckout | null> {
  const { paymentId, viewerUserId } = args;
  const payment = await prisma.payment.findFirst({
    where: {
      id: paymentId,
      userId: viewerUserId,
      parentPaymentId: null,
      deletedAt: null,
    },
    select: {
      id: true,
      paymentStatus: true,
      amountPaise: true,
      originalAmountPaise: true,
      taxAmountPaise: true,
      buyerCountry: true,
      platformFeeBps: true,
      hostOrganizationId: true,
      welcomeDiscountPaise: true,
      expiresAt: true,
      appointmentId: true,
      discountCode: {
        select: {
          code: true,
          discountType: true,
          percentBps: true,
          amountPaise: true,
          maxDiscountPaise: true,
          isActive: true,
          expiresAt: true,
          maxUses: true,
          currentUses: true,
        },
      },
      creditUsages: {
        select: {
          amountPaise: true,
          credit: { select: { state: true, expiresAt: true } },
        },
      },
      legs: {
        where: { source: "REFERRAL_CREDIT" },
        select: { amountPaise: true },
        take: 1,
      },
      user: {
        select: { id: true, learnerProfile: { select: { id: true } } },
      },
      appointment: {
        select: {
          appointmentType: true,
          consultation: { select: { consultationPlan: planTitleSelect } },
          mentorship: { select: { mentorshipPlan: planTitleSelect } },
          webinar: { select: { webinarPlan: planTitleSelect } },
          class: { select: { classPlan: planTitleSelect } },
          trial: { select: { mentorshipPlan: planTitleSelect } },
        },
      },
    },
  });
  if (!payment) return null;

  const now = new Date();
  const a = payment.appointment;
  const creditsPaise =
    payment.creditUsages.length > 0
      ? payment.creditUsages.reduce(
          (sum, usage) => sum + Number(usage.amountPaise),
          0,
        )
      : Number(payment.legs?.[0]?.amountPaise ?? 0);
  const validHeldCreditsPaise = payment.creditUsages.reduce((sum, usage) => {
    const isSpendable =
      usage.credit.state === "VESTED" &&
      (usage.credit.expiresAt === null || usage.credit.expiresAt > now);
    return isSpendable ? sum + Number(usage.amountPaise) : sum;
  }, 0);
  // amount = base − discount + GST − credits, so the discount is what is left.
  const discountPaise = Math.max(
    0,
    payment.originalAmountPaise +
      payment.taxAmountPaise -
      creditsPaise -
      payment.amountPaise,
  );

  const { currentTotalPaise, quoteStaleReason } = await resolveQuoteFreshness({
    paymentStatus: payment.paymentStatus,
    amountPaise: payment.amountPaise,
    originalAmountPaise: payment.originalAmountPaise,
    buyerCountry: payment.buyerCountry,
    promoFeeBps: payment.hostOrganizationId ? 0 : (payment.platformFeeBps ?? 0),
    welcomeDiscountPaise: payment.welcomeDiscountPaise,
    userId: payment.user.id,
    appointmentType: a?.appointmentType ?? null,
    discountCode: payment.discountCode,
    creditsPaise,
    validHeldCreditsPaise,
    now,
  });

  return toPlain({
    paymentId: payment.id,
    status: payment.paymentStatus,
    planTitle:
      a?.consultation?.consultationPlan?.title ??
      a?.mentorship?.mentorshipPlan?.title ??
      a?.webinar?.webinarPlan?.title ??
      a?.class?.classPlan?.title ??
      a?.trial?.mentorshipPlan?.title ??
      "Your booking",
    currency: SETTLEMENT_CURRENCY,
    basePaise: payment.originalAmountPaise,
    discountPaise,
    discountCode: payment.discountCode?.code ?? null,
    taxPaise: payment.taxAmountPaise,
    creditsPaise,
    totalPaise: payment.amountPaise,
    currentTotalPaise,
    quoteStaleReason,
    expiresAt: payment.expiresAt,
    appointmentId: payment.appointmentId,
    learnerProfileId: payment.user.learnerProfile?.id ?? null,
  });
}
