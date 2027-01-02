// The one price derivation: plan gates, discount, GST, referral credits and
// the buyer country, read in its own transaction before any lock.

import { seatHoldingParticipant } from "@/utils/scheduling-engine/occupancyPolicy";
import prisma, { type PrismaLike } from "@/lib/prisma";
import type { CheckoutInput } from "@/schemas/checkout";
import {
  type BookingMode,
  type ExpertVerificationStatus,
  type OfferingPlanStatus,
  type OrgPlanVisibility,
} from "@prisma/client";
import { ensureLearnerProfile } from "@/lib/profiles/ensure-learner-profile";
import { getClassCapacity, getWebinarCapacity } from "@/lib/events/capacity";
import { resolveSchedulingTimezone } from "@/lib/scheduling/schedulingTimezone";
import { getUserCredits } from "@/lib/referrals/service";
import { resolveCheckoutAttribution } from "@/lib/referrals/attribution";
import {
  assertChargeableTotal,
  deriveCheckoutAmount,
  type CheckoutDiscountInput,
  type CheckoutQuoteTerms,
} from "@/lib/payments/pricing/derive-checkout-amount";
import { appointmentTypeToServiceType } from "@/lib/payments/tax/tax-engine";
import {
  currentGstRegime,
  type GstRegime,
} from "@/lib/payments/tax/gst-regime";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";
import { DiscountExhaustedError } from "@/lib/payments/pricing/discount-exhausted-error";
import { normalizeDiscountCode } from "@/lib/payments/pricing/discount-code";
import { planSaleRefusal } from "@/lib/api/plans/visibility";
import { classEnrolmentFrom } from "@/lib/booking/class-enrolment";
import {
  assertEventPublished,
  BookingRuleError,
  assertExpertTakesDirectCheckout,
  assertExpertVerified,
  assertPlanOnSale,
} from "@/lib/booking/booking-rule-error";
import { assertWindowMatchesPlanDuration } from "@/lib/booking/slot-validation";
import {
  holdsSettledSeat,
  alreadyHeldSeatError,
  findPriorSeatPayment,
  assertSeatRemintable,
  assertClassEnrolmentOpen,
  refusesBeforeReuse,
} from "@/lib/payments/checkout/seats";
import { resolveMentorshipCheckoutPeriod } from "@/lib/payments/checkout/renewal";
import { validateSlotAvailability } from "@/lib/payments/checkout/occupancy-validate";
import {
  openOrderTargetOf,
  ownOpenOrderHolds,
} from "@/lib/payments/checkout/order-reuse";
import { CHECKOUT_PRE_COMMIT_TX_OPTIONS } from "@/lib/payments/checkout/request-deadline";

/** A discount code as an order is priced with it: null when unknown, `lapsed` once it was turned off or ran out of time. */
export async function readOrderDiscount(
  db: Pick<PrismaLike, "discountCode">,
  code: string,
) {
  const discount = await db.discountCode.findUnique({
    where: { code: normalizeDiscountCode(code) },
  });
  if (!discount) return null;
  const lapsed =
    !discount.isActive ||
    (discount.expiresAt !== null && new Date() > discount.expiresAt);
  return { discount, lapsed };
}

/**
 * Who brought this sale, and everything its amount is derived from except the code and the credit balance.
 * The welcome terms are read as for an order with no code: the derivation drops them while a code applies.
 */
export async function resolveQuoteTerms(
  db: PrismaLike,
  order: {
    basePaise: number;
    gstRegime: GstRegime;
    appointmentType: Parameters<typeof appointmentTypeToServiceType>[0];
    buyerUserId: string;
    expert: { id: string; userId: string } | null;
    /** The signed own-link cookie. */
    viaToken: string | null;
    orgFunded: boolean;
    useReferralCredits: boolean;
  },
) {
  const attribution = await resolveCheckoutAttribution(db, {
    buyerUserId: order.buyerUserId,
    expertProfileId: order.expert?.id ?? null,
    expertUserId: order.expert?.userId ?? null,
    viaToken: order.viaToken,
    orgFunded: order.orgFunded,
    hasDiscountCode: false,
  });
  const quoteTerms: CheckoutQuoteTerms = {
    basePaise: order.basePaise,
    gstRegime: order.gstRegime,
    serviceType: appointmentTypeToServiceType(order.appointmentType),
    welcomeDiscount: attribution.welcomeDiscount,
    creditCapBps: attribution.creditCapBps,
    promoFeeBps: attribution.promoFeeBps,
    useReferralCredits: order.useReferralCredits,
  };
  return { attribution, quoteTerms };
}

/**
 * Calculate final amount with discount and validate plan availability
 * Does NOT create any appointment records - only validates
 */
export async function calculateAmountAndValidate(
  validatedData: CheckoutInput,
  userId: string,
  /**
   * #1465-triage — the org scope `handleCheckout` already resolved (membership
   * verified) before it calls this. Only reaches the slot-availability gate,
   * where it scopes the self-hold exclusion to holds this request could
   * actually resume. Null default keeps every non-org caller personal.
   */
  organizationId: string | null = null,
  /** The signed own-link cookie and whether an org funds this booking; null for neither. */
  referral: { viaToken: string | null; orgFunded: boolean } | null = null,
  /** This transaction's limits, shrunk by checkout to the request's time left. */
  txOptions: {
    maxWait: number;
    timeout: number;
  } = CHECKOUT_PRE_COMMIT_TX_OPTIONS,
) {
  // Refuses before any read when PLATFORM_GSTIN is set but unusable.
  const gstRegime = currentGstRegime();
  return await prisma.$transaction(async (tx) => {
    let amount = 0;
    let plan;
    let classSessionsQuoted: number | null = null;
    /** The session numbers a class seat sold now would store; null for any other type. */
    let classSessionsOnSale: number[] | null = null;
    let mentorshipSchedulingPeriod: { startsAt: Date; endsAt: Date } | null =
      null;

    // Lazy-create LearnerProfile if this is the user's first
    // consumer action. ORG_OPERATOR / EXPERT users who also book
    // personal sessions (valid, if rare) would hit "User profile not
    // found" before this helper existed — now we seed the profile on
    // demand inside the checkout tx.
    await ensureLearnerProfile(tx, userId);
    const user = await tx.user.findUnique({
      where: { id: userId },
      include: {
        learnerProfile: true,
      },
    });

    if (!user?.learnerProfile) {
      throw new Error("User profile not found");
    }

    // Get plan and validate availability without creating records
    // E2E-audit P1 fix — purchase-path storefront gates. Detail pages hide
    // unverified experts' profiles and archived (withdrawn-from-sale)
    // plans, but this transaction looked rows up by bare id, so a stale or
    // hand-built URL could still pay an unverified seller or buy a pulled
    // plan. Mirror lib/data/expert-detail.ts's VERIFIED rule and
    // eventPlanDiscoverableWhere's archivedAt/marketplace rules here, inside
    // the lock. Non-marketplace (ORG_ONLY) plans stay purchasable only via
    // the org-sponsored path — whose membership/assignment/contract gates
    // run below and inside revalidateInsideLock.
    const assertPlanPurchasable = (
      p: {
        archivedAt: Date | null;
        visibility: OrgPlanVisibility;
        organizationId: string | null;
        status?: OfferingPlanStatus | null;
        expertProfile: {
          verificationStatus: ExpertVerificationStatus;
          isAcceptingRequests: boolean;
          bookingMode: BookingMode;
        } | null;
      },
      label: string,
    ) => {
      // Webinar and class seats keep selling; approved pay links are minted elsewhere.
      assertExpertTakesDirectCheckout(
        validatedData.appointmentType,
        p.expertProfile,
      );
      // #1527 Q4 — new sales only. Pay-links minted for approved requests
      // (approval-payment.ts) deliberately skip this, so unpublishing a plan
      // never strands a booking the expert already accepted.
      if (planSaleRefusal(p)) {
        throw new BookingRuleError(
          "PLAN_NOT_PUBLISHED",
          `${label} isn't available to book right now.`,
        );
      }
      assertExpertVerified(p.expertProfile, label);
      // A non-marketplace plan sells only to its own org's sponsored buyers.
      assertPlanOnSale(p, label, validatedData.organizationId);
    };

    switch (validatedData.appointmentType) {
      case "CONSULTATION":
        plan = await tx.consultationPlan.findUnique({
          where: { id: validatedData.planId },
          include: {
            expertProfile: {
              include: { user: true },
            },
          },
        });

        if (!plan) {
          throw new Error("Consultation plan not found");
        }

        // #781 §B — soft-deleted expert is not bookable
        if (plan.expertProfile?.deletedAt) {
          throw new Error("Consultation plan not found");
        }

        assertPlanPurchasable(plan, "This consultation");
        if (!validatedData.startsAt || !validatedData.endsAt) {
          throw new BookingRuleError(
            "WINDOW_DURATION_MISMATCH",
            "Choose a start and end time for this consultation.",
            400,
          );
        }
        assertWindowMatchesPlanDuration(
          plan,
          validatedData.startsAt,
          validatedData.endsAt,
        );

        // The buyer's User id, not their LearnerProfile id: the
        // duplicate-hold step compares it to `Payment.userId`.
        await validateSlotAvailability(
          tx,
          validatedData,
          userId,
          plan.expertProfile.user.id, // FIX: Pass expert user ID to filter by expert
          organizationId,
          plan.expertProfile.id,
        );
        amount = plan.pricePaise;
        break;

      case "MENTORSHIP":
        plan = await tx.mentorshipPlan.findUnique({
          where: { id: validatedData.planId },
          include: {
            expertProfile: {
              include: { user: true },
            },
          },
        });

        if (!plan) {
          throw new Error("Mentorship plan not found");
        }

        // #781 §B — soft-deleted expert is not bookable
        if (plan.expertProfile?.deletedAt) {
          throw new Error("Mentorship plan not found");
        }

        assertPlanPurchasable(plan, "This mentorship");

        // The buyer's User id; see the consultation arm above.
        await validateSlotAvailability(
          tx,
          validatedData,
          userId,
          plan.expertProfile.user.id, // FIX: Pass expert user ID to filter by expert
          organizationId,
          plan.expertProfile.id,
        );
        mentorshipSchedulingPeriod = await resolveMentorshipCheckoutPeriod(tx, {
          schedulingPeriodStartsAt: validatedData.schedulingPeriodStartsAt,
          renewsMentorshipId: validatedData.renewsMentorshipId,
          learnerProfileId: user.learnerProfile.id,
          plan,
          schedulingTimezone: resolveSchedulingTimezone(
            plan.expertProfile?.user?.timezone,
          ),
        });
        amount = plan.pricePaise;
        break;

      case "WEBINAR": {
        if (!validatedData.eventId) {
          throw new Error("Event ID is required for webinar");
        }
        const webinar = await tx.webinar.findUnique({
          where: { id: validatedData.eventId },
          relationLoadStrategy: "join",
          include: {
            webinarPlan: {
              include: {
                expertProfile: true,
              },
            },
            appointment: {
              include: {
                occurrences: true,
                // A lapsed seat hold holds no place (the seat twin of a dead hold).
                participants: {
                  where: seatHoldingParticipant(new Date()),
                  select: { userId: true, status: true },
                },
              },
            },
          },
        });

        if (!webinar) {
          throw new Error("Webinar not found");
        }

        plan = webinar.webinarPlan;

        // #781 §B — soft-deleted expert is not bookable
        if (plan.expertProfile?.deletedAt) {
          throw new Error("Webinar not found");
        }

        assertPlanPurchasable(plan, "This webinar");
        assertEventPublished(webinar.status, "This webinar");

        const expertUserId = plan.expertProfile?.userId;
        const webinarCapacity = getWebinarCapacity({
          webinar,
          plan: webinar.webinarPlan,
          excludeUserIds: expertUserId ? [expertUserId] : [],
        });

        if (webinarCapacity.isFull) {
          // #1757 — a coded refusal (EVENT_FULL, 409), not a fault; the tx
          // catch rethrows registered codes unchanged.
          throw Object.assign(new Error("Webinar is full"), {
            httpStatus: 409,
            code: "EVENT_FULL",
          });
        }

        // A settled or removed seat fails fast before any gateway order; a HELD one may still be resumed below.
        const priorWebinarSeat = webinar.appointment
          ? await findPriorSeatPayment(tx, userId, webinar.appointment.id)
          : null;
        if (priorWebinarSeat && refusesBeforeReuse(priorWebinarSeat)) {
          assertSeatRemintable(priorWebinarSeat, "WEBINAR");
        }
        if (holdsSettledSeat(webinar.appointment, userId)) {
          throw alreadyHeldSeatError("WEBINAR");
        }

        amount = plan.pricePaise;
        break;
      }

      case "CLASS": {
        if (!validatedData.eventId) {
          throw new Error("Event ID is required for class");
        }
        const classInstance = await tx.class.findUnique({
          where: { id: validatedData.eventId },
          relationLoadStrategy: "join",
          include: {
            classPlan: {
              include: { expertProfile: true },
            },
            appointment: {
              include: {
                occurrences: true,
                // A lapsed seat hold holds no place (the seat twin of a dead hold).
                participants: {
                  where: seatHoldingParticipant(new Date()),
                  select: { userId: true, status: true },
                },
              },
            },
          },
        });

        if (!classInstance) {
          throw new Error("Class not found");
        }

        plan = classInstance.classPlan;

        // #781 §B — soft-deleted expert is not bookable
        if (plan.expertProfile?.deletedAt) {
          throw new Error("Class not found");
        }

        assertPlanPurchasable(plan, "This class");
        assertEventPublished(classInstance.status, "This class");

        const classExpertUserId = plan.expertProfile?.userId;
        const classCapacity = getClassCapacity({
          classInstance,
          plan: classInstance.classPlan,
          excludeUserIds: classExpertUserId ? [classExpertUserId] : [],
        });

        if (classCapacity.isFull) {
          // #1757 — a coded refusal (EVENT_FULL, 409), not a fault; the tx
          // catch rethrows registered codes unchanged.
          throw Object.assign(new Error("Class is full"), {
            httpStatus: 409,
            code: "EVENT_FULL",
          });
        }

        // A settled or removed seat fails fast before any gateway order; a HELD one may still be resumed below.
        const priorClassSeat = classInstance.appointment
          ? await findPriorSeatPayment(tx, userId, classInstance.appointment.id)
          : null;
        if (priorClassSeat && refusesBeforeReuse(priorClassSeat)) {
          assertSeatRemintable(priorClassSeat, "CLASS");
        }
        if (holdsSettledSeat(classInstance.appointment, userId)) {
          throw alreadyHeldSeatError("CLASS");
        }

        // #1819 — a late joiner pays for the sessions left; the tx re-derives this.
        const enrolment = assertClassEnrolmentOpen(
          classEnrolmentFrom({
            pricePaise: plan.pricePaise,
            N: plan.totalSessions,
            lateJoinUntilSession: plan.lateJoinUntilSession,
            sessions: classInstance.appointment?.occurrences ?? [],
            now: new Date(),
          }),
        );
        amount = enrolment.basePaise;
        classSessionsQuoted = enrolment.remaining;
        classSessionsOnSale = enrolment.soldOrdinals;
        break;
      }

      default:
        throw new Error("Invalid appointment type");
    }

    // Priced as if the buyer's own open order for this item were released, so a reload or second tab
    // prices like the first; releaseSupersededHolds returns its holds before the commit consumes them.
    const target = openOrderTargetOf(
      validatedData,
      userId,
      organizationId,
      mentorshipSchedulingPeriod,
    );
    let ownHolds: ReturnType<typeof ownOpenOrderHolds> | null = null;
    const readOwnHolds = () =>
      target
        ? (ownHolds ??= ownOpenOrderHolds(tx, target))
        : Promise.resolve({ creditsPaise: 0, discountCodeIds: [] });

    // Apply discount if provided - with full backend re-validation
    let discountCodeId = null;
    let appliedDiscount: CheckoutDiscountInput | null = null;
    // A known code that was turned off or ran out of time is priced as no code; the checkout
    // then refuses with that total, so the buyer confirms it before any order exists.
    let discountDropped = false;
    if (validatedData.discountCode) {
      const found = await readOrderDiscount(tx, validatedData.discountCode);
      const discount = found?.discount;

      if (found?.lapsed) {
        discountDropped = true;
      } else if (discount) {
        if (
          discount.maxUses !== null &&
          discount.currentUses >= discount.maxUses
        ) {
          const ownUses = (await readOwnHolds()).discountCodeIds.filter(
            (id) => id === discount.id,
          ).length;
          if (discount.currentUses - ownUses >= discount.maxUses) {
            throw new DiscountExhaustedError(
              discount.currentUses,
              discount.maxUses,
            );
          }
        }

        discountCodeId = discount.id;

        appliedDiscount = {
          discountType: discount.discountType,
          percentBps: discount.percentBps,
          amountPaise: discount.amountPaise,
          maxDiscountPaise: discount.maxDiscountPaise,
        };

        // NOTE: currentUses increment is done in the payment transaction
        // to ensure count only increases when payment is successfully created
      } else {
        // #1592 A-P1-05 — an unknown code used to fall through to full price
        // with no word to the buyer. A coded 400 the classifier answers.
        throw Object.assign(
          new Error("That discount code is not valid for this purchase"),
          { httpStatus: 400, code: "DISCOUNT_CODE_INVALID" },
        );
      }
    }

    // #1319 — list price, then discount, then GST on the discounted base, then
    // referral credits against the tax-inclusive total. That sequence is now a
    // single pure function the parity suite imports instead of transcribing.
    // The credit balance is still read lazily, only once the order clears the
    // redemption floor, so orders that cannot spend a credit keep it out of the
    // transaction's read set.
    // The commit needs the welcome terms to quote the order without its code.
    const { attribution, quoteTerms } = await resolveQuoteTerms(tx, {
      basePaise: amount,
      gstRegime,
      appointmentType: validatedData.appointmentType,
      buyerUserId: userId,
      expert: plan.expertProfile ?? null,
      viaToken: referral?.viaToken ?? null,
      orgFunded: referral?.orgFunded ?? false,
      useReferralCredits: validatedData.useReferralCredits === true,
    });
    const derived = await deriveCheckoutAmount({
      ...quoteTerms,
      discount: appliedDiscount,
      resolveAvailableCreditsPaise: async () =>
        (await getUserCredits(userId, tx)).totalAvailable +
        (await readOwnHolds()).creditsPaise,
    });
    // A code on an order whose take cannot fund promo (a fee waiver, a host org) is refused,
    // before commit, so no redemption is spent.
    if (appliedDiscount && derived.platformFundedCapPaise === 0) {
      throw Object.assign(
        new Error(
          `Discount code refused: no platform-funded promo on this order (promoFeeBps=${attribution.promoFeeBps})`,
        ),
        { httpStatus: 409, code: "DISCOUNT_NOT_APPLICABLE" },
      );
    }
    // Original plan price before any discounts/credits, used for expert
    // earnings — discounts are platform-funded, not expert-funded.
    const { originalAmount, taxAmount, creditsApplied } = derived;
    amount = derived.amount;

    // A total of 1 to 99 paise is refused; exactly 0 goes on to the zero-amount path.
    assertChargeableTotal(amount);

    return {
      amount,
      originalAmount,
      taxAmount,
      currency: SETTLEMENT_CURRENCY,
      discountCodeId,
      discountDropped,
      learnerProfileId: user.learnerProfile.id,
      // #1365 — the buyer's remembered GST state, resolved in the same lookup
      // that resolves the learner so the invoice mint needs no extra read.
      learnerBillingStateCode: user.learnerProfile.billingStateCode,
      creditsApplied,
      classSessionsQuoted,
      classSessionsOnSale,
      mentorshipSchedulingPeriod,
      attributionSource: attribution.source,
      attributionReferralId: attribution.referralId,
      platformFeeBps: attribution.platformFeeBps,
      welcomeDiscountPaise: derived.welcomeDiscountPaise,
      gstRegime,
      // What this order was derived from apart from its code and the credit balance, so
      // the commit can quote it again with the same derivation.
      quoteTerms,
      // A booking confirmed at checkout names its buyer in the notice its commit stages.
      buyerName: user.name,
    };
  }, txOptions);
}
