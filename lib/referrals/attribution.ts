import type { PaymentAttributionSource } from "@prisma/client";

import type { PrismaLike } from "@/lib/prisma";
import { ENABLE_HOST_ORGS } from "@/lib/feature-flags";
import { practicePaymentWhere, realPaymentWhere } from "@/lib/payments/go-live";
import { isUniqueViolationOn } from "@/lib/db/unique-violation";
import {
  feeBpsForSource,
  liveFeeWaiverWhere,
  readActiveFeeSchedule,
  readRelationshipSource,
} from "@/lib/payments/pricing/platform-fee";
import { verifyExpertVia } from "./attribution-token";
import type { WelcomeDiscount } from "./promo-math";
import { isProgramLive, readReferralProgramConfig } from "./program-config";

const DAY_MS = 24 * 60 * 60 * 1000;

/** The partial unique holding one live welcome-discounted order per buyer. */
const WELCOME_DISCOUNT_SLOT = "Payment_live_welcome_discount_user_key";

/**
 * A second live welcome-discounted order becomes the typed 409 WELCOME_DISCOUNT_IN_USE (the
 * buyer finishes or abandons the open one); any other error passes through unchanged.
 */
export function asWelcomeDiscountConflict(err: unknown): unknown {
  return isUniqueViolationOn(err, WELCOME_DISCOUNT_SLOT)
    ? welcomeDiscountInUseError()
    : err;
}

const welcomeDiscountInUseError = () =>
  Object.assign(
    new Error(
      "WELCOME_DISCOUNT_IN_USE: another open order already carries this buyer's welcome discount",
    ),
    { httpStatus: 409, code: "WELCOME_DISCOUNT_IN_USE" },
  );

/**
 * Refuses while an order other than the ones being replaced holds the buyer's welcome
 * discount: the rows of the partial unique above, read before anything is released.
 */
export async function assertWelcomeDiscountFree(
  db: PrismaLike,
  buyerUserId: string,
  replacedPaymentIds: readonly string[],
): Promise<void> {
  const holder = await db.payment.findFirst({
    where: {
      userId: buyerUserId,
      id: { notIn: [...replacedPaymentIds] },
      welcomeDiscountPaise: { not: null },
      referralReleasedAt: null,
      deletedAt: null,
      OR: [
        // An order from before the go-live moment can still be paid after it.
        { paymentStatus: "PENDING" },
        { paymentStatus: "SUCCEEDED", ...realPaymentWhere() },
      ],
    },
    select: { id: true },
  });
  if (holder) throw welcomeDiscountInUseError();
}

/** A paid practice purchase gives up the one place the partial unique holds, before an order with the offer is written. */
export async function releasePracticeWelcomeDiscount(
  db: Pick<PrismaLike, "payment">,
  buyerUserId: string,
): Promise<void> {
  const practice = practicePaymentWhere();
  if (!practice) return;
  await db.payment.updateMany({
    where: {
      userId: buyerUserId,
      paymentStatus: "SUCCEEDED",
      welcomeDiscountPaise: { not: null },
      referralReleasedAt: null,
      ...practice,
    },
    data: { referralReleasedAt: new Date() },
  });
}

export interface CheckoutAttribution {
  source: PaymentAttributionSource;
  /** Set only on a referee's first purchase inside the window, which may carry the welcome discount. */
  referralId: string | null;
  platformFeeBps: number;
  welcomeDiscount: WelcomeDiscount | null;
  /** Promo may cover at most this share of the list price: min(programme cap, take rate). */
  creditCapBps: number;
  /** The take that funds platform promo (codes, welcome, credits); 0 when the take cannot. */
  promoFeeBps: number;
}

export interface AttributionInput {
  buyerUserId: string;
  expertProfileId: string | null;
  expertUserId: string | null;
  /** The `fam_via` cookie value, verified here. */
  viaToken: string | null;
  /** WALLET / INVOICE / LICENSE funding: never a consumer-referral purchase. */
  orgFunded: boolean;
  hasDiscountCode: boolean;
  now?: Date;
}

/**
 * The buyer's stored relationship source with this expert, else OWN_LINK when the token
 * verifies to this expert; null when neither applies.
 */
export async function resolveExpertSource(
  db: PrismaLike,
  input: {
    buyerUserId: string;
    expertProfileId: string;
    viaToken: string | null;
  },
): Promise<PaymentAttributionSource | null> {
  const { buyerUserId, expertProfileId } = input;
  const owned = await readRelationshipSource(db, {
    expertProfileId,
    buyerUserId,
  });
  if (owned) return owned;
  return verifyExpertVia(input.viaToken) === expertProfileId
    ? "OWN_LINK"
    : null;
}

async function resolveSource(
  db: PrismaLike,
  input: AttributionInput,
  windowDays: number | null,
  now: Date,
): Promise<{ source: PaymentAttributionSource; referralId: string | null }> {
  const marketplace = { source: "MARKETPLACE" as const, referralId: null };
  const { buyerUserId, expertProfileId, expertUserId } = input;
  if (!expertProfileId || expertUserId === buyerUserId) {
    return marketplace;
  }

  const expertSource = await resolveExpertSource(db, {
    buyerUserId,
    expertProfileId,
    viaToken: input.viaToken,
  });
  if (expertSource) return { source: expertSource, referralId: null };

  if (input.orgFunded || windowDays === null) return marketplace;
  const referral = await db.referral.findFirst({
    where: {
      referredUserId: buyerUserId,
      status: "SIGNED_UP",
      signedUpAt: { gte: new Date(now.getTime() - windowDays * DAY_MS) },
    },
    select: { id: true, referralCode: { select: { userId: true } } },
  });
  if (!referral || referral.referralCode.userId === expertUserId) {
    return marketplace;
  }
  const priorPaid = await db.payment.count({
    where: {
      userId: buyerUserId,
      paymentStatus: "SUCCEEDED",
      deletedAt: null,
      referralReleasedAt: null,
      ...realPaymentWhere(),
    },
  });
  return priorPaid === 0
    ? { source: "CONSUMER_REFERRAL", referralId: referral.id }
    : marketplace;
}

/**
 * Orders whose take may not fund promo: a live fee waiver will zero it at capture, and a
 * host-org seller's take is set by the org rate card rather than the stamped bps.
 */
async function takeCannotFundPromo(
  db: PrismaLike,
  expertProfileId: string | null,
  now: Date,
): Promise<boolean> {
  if (!expertProfileId) return false;
  const waiver = await db.expertFeeWaiver.findFirst({
    where: liveFeeWaiverWhere(expertProfileId, now),
    select: { id: true },
  });
  if (waiver) return true;
  if (!ENABLE_HOST_ORGS) return false;
  const hostMembership = await db.orgMembership.findFirst({
    where: {
      expertProfileId,
      persona: "EXPERT",
      status: "ACTIVE",
      organization: { canHost: true, status: "ACTIVE" },
    },
    select: { id: true },
  });
  return hostMembership !== null;
}

/**
 * Who brought this sale and what follows from it: the take rate, the referee's
 * welcome discount (first marketplace purchase only, never with a discount code), the
 * credit cap and the take that funds the profitability floor. Promo never exceeds the take.
 */
export async function resolveCheckoutAttribution(
  db: PrismaLike,
  input: AttributionInput,
): Promise<CheckoutAttribution> {
  const now = input.now ?? new Date();
  const schedule = await readActiveFeeSchedule(db, now);
  const cfg = await readReferralProgramConfig(db);
  // The 90% pause stops new sign-ups only; a referee already SIGNED_UP keeps the discount.
  const { source, referralId } = await resolveSource(
    db,
    input,
    isProgramLive(cfg) ? cfg.qualifyWindowDays : null,
    now,
  );
  const platformFeeBps = feeBpsForSource(schedule, source);
  if (await takeCannotFundPromo(db, input.expertProfileId, now)) {
    return {
      source,
      referralId,
      platformFeeBps,
      welcomeDiscount: null,
      creditCapBps: 0,
      promoFeeBps: 0,
    };
  }
  const welcomeBps = Math.min(cfg?.discountBps ?? 0, platformFeeBps);
  const welcomeDiscount: WelcomeDiscount | null =
    isProgramLive(cfg) && referralId && !input.hasDiscountCode && welcomeBps > 0
      ? {
          bps: welcomeBps,
          maxPaise: cfg.discountMaxPaise,
          minOrderPaise: cfg.minOrderPaise,
        }
      : null;
  return {
    source,
    referralId,
    platformFeeBps,
    welcomeDiscount,
    creditCapBps: Math.min(
      cfg?.redemptionCapBps ?? platformFeeBps,
      platformFeeBps,
    ),
    promoFeeBps: platformFeeBps,
  };
}
