// What a booking billed to an organisation is metered at, read before Pay by
// the checkout payer picker through the same derivation checkout charges with.

import prisma from "@/lib/prisma";
import type { CoveredPlanType } from "@prisma/client";
import { mentorshipSessionPrice } from "@/lib/booking/allocation/commit/mentorship-cap";
import { classEnrolmentFrom } from "@/lib/booking/class-enrolment";
import {
  readOrderDiscount,
  resolveQuoteTerms,
} from "@/lib/payments/checkout/pricing";
import { deriveCheckoutAmount } from "@/lib/payments/pricing/derive-checkout-amount";
import { currentGstRegime } from "@/lib/payments/tax/gst-regime";

export interface OrgBookingQuote {
  /** Checkout's total with GST; a mentorship's sessions at their share of the list price. */
  bookingPricePaise: number;
  engagementsConsumed: number;
}

const planSelect = {
  pricePaise: true,
  expertProfile: { select: { id: true, userId: true } },
} as const;

/** A plan this org's members can book: live, and public or this org's own. */
function bookablePlan(
  organizationId: string,
  planType: CoveredPlanType,
  planId: string,
) {
  const bookable = {
    id: planId,
    archivedAt: null,
    OR: [{ visibility: { not: "ORG_ONLY" as const } }, { organizationId }],
  };
  const published = { ...bookable, status: "PUBLISHED" as const };
  switch (planType) {
    case "CONSULTATION":
      return prisma.consultationPlan.findFirst({
        where: published,
        select: planSelect,
      });
    case "MENTORSHIP":
      return prisma.mentorshipPlan.findFirst({
        where: published,
        select: { ...planSelect, totalSessions: true },
      });
    case "WEBINAR":
      return prisma.webinarPlan.findFirst({
        where: bookable,
        select: planSelect,
      });
    case "CLASS":
      return prisma.classPlan.findFirst({
        where: bookable,
        select: {
          ...planSelect,
          totalSessions: true,
          lateJoinUntilSession: true,
        },
      });
  }
}

/** The sessions a seat on this batch is sold now and their price; the whole class when no open batch is named. */
async function classSale(
  planId: string,
  plan: {
    pricePaise: number;
    totalSessions: number;
    lateJoinUntilSession: number | null;
  },
  eventId: string | undefined,
) {
  const batch = eventId
    ? await prisma.class.findFirst({
        where: { id: eventId, classPlanId: planId },
        select: { appointment: { select: { occurrences: true } } },
      })
    : null;
  const enrolment = classEnrolmentFrom({
    pricePaise: plan.pricePaise,
    N: plan.totalSessions,
    lateJoinUntilSession: plan.lateJoinUntilSession,
    sessions: batch?.appointment?.occurrences ?? [],
    now: new Date(),
  });
  return enrolment.state === "open"
    ? { basePaise: enrolment.basePaise, sessions: enrolment.remaining }
    : { basePaise: plan.pricePaise, sessions: plan.totalSessions };
}

/**
 * The price and engagements an organisation's programme meters for this booking; null when the plan is not one
 * its members can book. A mentorship is metered as its sessions are placed, each at its share of the list price
 * before GST, so its quote is every session of the plan.
 */
export async function quoteOrgBooking(input: {
  organizationId: string;
  buyerUserId: string;
  planType: CoveredPlanType;
  planId: string;
  eventId?: string;
  discountCode?: string;
  /** The signed own-link cookie, which can change the fee a code is capped by. */
  viaToken: string | null;
}): Promise<OrgBookingQuote | null> {
  const { organizationId, planType, planId } = input;
  const plan = await bookablePlan(organizationId, planType, planId);
  if (!plan) return null;

  // Exact when all sessions are placed at once; placed in parts, each is priced against what is left then.
  if (planType === "MENTORSHIP" && "totalSessions" in plan) {
    const { unitPaise, totalPlanSessions } = mentorshipSessionPrice(
      { sessionsTotal: plan.totalSessions, mentorshipPlan: plan },
      { amountPaise: plan.pricePaise, originalAmountPaise: plan.pricePaise },
    );
    return {
      bookingPricePaise: unitPaise * totalPlanSessions,
      engagementsConsumed: totalPlanSessions,
    };
  }

  const sale =
    "lateJoinUntilSession" in plan
      ? await classSale(planId, plan, input.eventId)
      : { basePaise: plan.pricePaise, sessions: 1 };
  const account = await prisma.billingAccount.findUnique({
    where: { ownerOrgId: organizationId },
    select: { fundingSource: true },
  });
  const { quoteTerms } = await resolveQuoteTerms(prisma, {
    basePaise: sale.basePaise,
    gstRegime: currentGstRegime(),
    appointmentType: planType,
    buyerUserId: input.buyerUserId,
    expert: plan.expertProfile,
    viaToken: input.viaToken,
    orgFunded: (account?.fundingSource ?? "PERSONAL") !== "PERSONAL",
    // An organisation's rails never spend the member's credits.
    useReferralCredits: false,
  });
  const code = input.discountCode
    ? await readOrderDiscount(prisma, input.discountCode)
    : null;
  const { amount } = await deriveCheckoutAmount({
    ...quoteTerms,
    discount: code && !code.lapsed ? code.discount : null,
  });
  return { bookingPricePaise: amount, engagementsConsumed: sale.sessions };
}
