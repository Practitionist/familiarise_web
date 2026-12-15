import type { PaymentAttributionSource, Prisma } from "@prisma/client";

import type { PrismaLike, Tx } from "@/lib/prisma";
import { PAYOUT_CONSTANTS } from "@/lib/payments/payouts/constants";
import { prorate } from "@/lib/payments/utils/money";

/** Used only while no approved schedule exists: both rails at the marketplace rate. */
const FALLBACK_BPS = PAYOUT_CONSTANTS.PLATFORM_FEE_PERCENTAGE * 100;

export interface ActiveFeeSchedule {
  id: string | null;
  marketplaceBps: number;
  ownLinkBps: number;
}

/** The latest approved schedule already in effect at `at`. */
export async function readActiveFeeSchedule(
  db: PrismaLike,
  at: Date = new Date(),
): Promise<ActiveFeeSchedule> {
  const row = await db.platformFeeSchedule.findFirst({
    where: { approvedAt: { not: null }, effectiveFrom: { lte: at } },
    orderBy: [{ effectiveFrom: "desc" }, { approvedAt: "desc" }],
    select: { id: true, marketplaceBps: true, ownLinkBps: true },
  });
  return (
    row ?? { id: null, marketplaceBps: FALLBACK_BPS, ownLinkBps: FALLBACK_BPS }
  );
}

/** Plain-language fee figures for public copy, from the schedule's basis points. */
export function describeFeeRates(
  schedule: Pick<ActiveFeeSchedule, "marketplaceBps" | "ownLinkBps">,
): {
  marketplaceFeePct: string;
  ownLinkFeePct: string;
  /** What an expert keeps: one figure when the rates match, else "80–90". */
  keepPct: string;
} {
  const pct = (bps: number) => String(bps / 100);
  const keeps = [schedule.marketplaceBps, schedule.ownLinkBps].map(
    (bps) => 100 - bps / 100,
  );
  const low = Math.min(...keeps);
  const high = Math.max(...keeps);
  return {
    marketplaceFeePct: pct(schedule.marketplaceBps),
    ownLinkFeePct: pct(schedule.ownLinkBps),
    keepPct: low === high ? String(low) : `${low}–${high}`,
  };
}

export function feeBpsForSource(
  schedule: ActiveFeeSchedule,
  source: PaymentAttributionSource | null,
): number {
  return source === "OWN_LINK" ? schedule.ownLinkBps : schedule.marketplaceBps;
}

/** A waiver that would zero this expert's fee on a capture at `now`. */
export function liveFeeWaiverWhere(
  consultantProfileId: string,
  now: Date,
): Prisma.ExpertFeeWaiverWhereInput {
  return {
    expertProfileId: consultantProfileId,
    sessionsRemaining: { gt: 0 },
    expiresAt: { gt: now },
  };
}

/**
 * True when the order carries platform-funded promo: a welcome discount, a credit leg, or a
 * code that took something off the list price (list + GST − charged − credits).
 */
async function carriesPromo(tx: Tx, paymentId: string): Promise<boolean> {
  const payment = await tx.payment.findUnique({
    where: { id: paymentId },
    select: {
      amountPaise: true,
      originalAmountPaise: true,
      taxAmountPaise: true,
      discountCodeId: true,
      welcomeDiscountPaise: true,
      legs: {
        where: { source: "REFERRAL_CREDIT" },
        select: { amountPaise: true },
      },
    },
  });
  if (!payment) return false;
  if ((payment.welcomeDiscountPaise ?? 0) > 0 || payment.legs.length > 0) {
    return true;
  }
  return (
    payment.discountCodeId !== null &&
    payment.originalAmountPaise + payment.taxAmountPaise - payment.amountPaise >
      0
  );
}

/**
 * Spends one waived session by CAS on this payment's capture; false when none is live or
 * the payment carries promo, which the take must fund.
 */
export async function consumeFeeWaiver(
  tx: Tx,
  consultantProfileId: string,
  paymentId: string,
  now: Date = new Date(),
): Promise<boolean> {
  const live = liveFeeWaiverWhere(consultantProfileId, now);
  const waiver = await tx.expertFeeWaiver.findFirst({
    where: live,
    orderBy: { expiresAt: "asc" },
    select: { id: true },
  });
  if (!waiver || (await carriesPromo(tx, paymentId))) return false;
  const claimed = await tx.expertFeeWaiver.updateMany({
    where: { id: waiver.id, ...live },
    data: { sessionsRemaining: { decrement: 1 } },
  });
  return claimed.count === 1;
}

type FeePayment = {
  id: string;
  userId: string;
  platformFeeBps: number | null;
  attributionSource: PaymentAttributionSource | null;
};

/** Stamped source, else the buyer's stored relationship with this expert, else marketplace. */
async function resolveSource(
  db: PrismaLike,
  payment: FeePayment,
  consultantProfileId: string,
): Promise<PaymentAttributionSource> {
  if (payment.attributionSource) return payment.attributionSource;
  const owned = await db.expertCustomerRelationship.findUnique({
    where: {
      expertProfileId_buyerUserId: {
        expertProfileId: consultantProfileId,
        buyerUserId: payment.userId,
      },
    },
    select: { source: true },
  });
  return owned?.source ?? "MARKETPLACE";
}

/** The platform's take on `grossPaise` at `bps`, rounded down as every settlement rounds it. */
export function platformFeePaise(grossPaise: number, bps: number): number {
  return prorate(grossPaise, bps, 10_000);
}

/** Pre-transaction estimate of the B2C platform fee (no waiver is spent here). */
export async function planB2cPlatformFeePaise(
  db: PrismaLike,
  payment: FeePayment,
  consultantProfileId: string,
  grossAmount: number,
): Promise<number> {
  const bps =
    payment.platformFeeBps ??
    feeBpsForSource(
      await readActiveFeeSchedule(db),
      await resolveSource(db, payment, consultantProfileId),
    );
  return platformFeePaise(grossAmount, bps);
}

/**
 * The B2C platform fee for the earnings write, inside the capture transaction: a live
 * fee waiver makes it 0 unless the order carries promo (which the take must fund),
 * otherwise the stamped bps or the active schedule's rate for the sale's source. The
 * bps actually charged is stamped back on the Payment.
 */
export async function settleB2cPlatformFeePaise(
  tx: Tx,
  payment: FeePayment,
  consultantProfileId: string,
  grossAmount: number,
  opts: { allowWaiver: boolean },
): Promise<number> {
  const source = await resolveSource(tx, payment, consultantProfileId);
  const waived =
    opts.allowWaiver &&
    (await consumeFeeWaiver(tx, consultantProfileId, payment.id));
  const bps = waived
    ? 0
    : (payment.platformFeeBps ??
      feeBpsForSource(await readActiveFeeSchedule(tx), source));
  if (bps !== payment.platformFeeBps || !payment.attributionSource) {
    // CAS on the bps read, so a concurrent settle cannot be silently restamped.
    const stamped = await tx.payment.updateMany({
      where: { id: payment.id, platformFeeBps: payment.platformFeeBps },
      data: { platformFeeBps: bps, attributionSource: source },
    });
    if (stamped.count !== 1) {
      throw new Error(
        `PLATFORM_FEE_RACED: payment ${payment.id} fee stamp changed during settlement`,
      );
    }
  }
  return platformFeePaise(grossAmount, bps);
}

/** A sole ADMIN may approve their own fee schedule once it has stood this long. */
export const SELF_APPROVAL_WAIT_MS = 24 * 60 * 60 * 1000;

/**
 * Why this checker may not approve this schedule now, or null when they may: a different
 * ADMIN always may; the maker may only while they are the one active ADMIN and only once
 * the schedule is SELF_APPROVAL_WAIT_MS old.
 */
export function feeScheduleApprovalRefusal(input: {
  makerUserId: string;
  checkerUserId: string;
  createdAt: Date;
  activeAdmins: number;
  now: Date;
}): "SAME_PERSON" | "SELF_APPROVAL_TOO_SOON" | null {
  if (input.makerUserId !== input.checkerUserId) return null;
  if (input.activeAdmins !== 1) return "SAME_PERSON";
  return input.now.getTime() - input.createdAt.getTime() < SELF_APPROVAL_WAIT_MS
    ? "SELF_APPROVAL_TOO_SOON"
    : null;
}
