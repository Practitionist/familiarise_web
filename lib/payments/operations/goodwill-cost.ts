/**
 * Goodwill is the platform's own cost: it takes nothing from the expert or the host organisation. All refunds still
 * stop at what was paid, so goodwill can use up money a later refund owes. That part of it then counts as the money
 * owed (`Payment.goodwillCoveredPaise`), and the shares come to what the same refund takes without the goodwill.
 */
import { goodwillPaise } from "@/lib/booking/plan-advances";
import { REFUNDABLE_BALANCE_SELECT } from "@/lib/payments/refundable-balance";
import { postLedgerTxn, type Posting } from "@/lib/payments/ledger/post";
import { takenOffPaise } from "@/lib/payments/dispute-taken-twice";
import { prorate } from "@/lib/payments/utils/money";
import type { Tx } from "@/lib/prisma";
import type { Prisma } from "@prisma/client";
import {
  quoteBookingRefund,
  type BookingRefundQuoteInput,
} from "./cancellation-policy";
import { PAYMENT_SHARES_INCLUDE, reverseShares } from "./share-reversal";

type Taken = Parameters<typeof takenOffPaise>[0];
type GoodwillPayment = {
  amountPaise: number;
  goodwillCoveredPaise: number;
  refunds: (Taken["refunds"][number] & { purpose: string | null })[];
  disputes: Taken["disputes"];
};

/** Goodwill given on the payment, sent or on its way, that has not covered money owed yet; 0 on a payment without any. */
export function goodwillRoomPaise(
  payment: Pick<GoodwillPayment, "goodwillCoveredPaise"> & {
    refunds: Parameters<typeof goodwillPaise>[0];
  },
): number {
  const given = goodwillPaise(payment.refunds);
  return given > 0 ? Math.max(0, given - payment.goodwillCoveredPaise) : 0;
}

/** The sale reversed on the shares so far: settled refunds but goodwill, settled losses, and the goodwill that covered money owed. */
export function reversedOnSharesPaise(
  payment: GoodwillPayment,
  except: Parameters<typeof takenOffPaise>[1] = {},
): number {
  const refunds = payment.refunds.filter((r) => r.purpose !== "GOODWILL");
  const covered =
    refunds.length < payment.refunds.length ? payment.goodwillCoveredPaise : 0;
  return Math.min(
    payment.amountPaise,
    takenOffPaise({ refunds, disputes: payment.disputes }, except) + covered,
  );
}

/** A person's refund of everything left: it names no purpose, and undoes the whole sale. */
const isWholeHandRefund = (refund: {
  dedupeKey: string | null;
  purpose: string | null;
}) =>
  refund.purpose === null &&
  /^(ops|admin-refund):/.test(refund.dedupeKey ?? "");

/** The sale reversed on the shares once `refund` lands, and how much of the goodwill that covers. */
export function sharesAfterRefund(
  payment: GoodwillPayment,
  refund: { id: string; dedupeKey: string | null; purpose: string | null },
  applied: { paise: number; completes: boolean },
): { reversedPaise: number; coveredPaise: number } {
  const before = reversedOnSharesPaise(payment, { refundRowId: refund.id });
  if (refund.purpose === "GOODWILL") {
    return { reversedPaise: before, coveredPaise: 0 };
  }
  const own = Math.min(payment.amountPaise, before + applied.paise);
  const coveredPaise =
    applied.completes && isWholeHandRefund(refund)
      ? Math.min(payment.amountPaise - own, goodwillRoomPaise(payment))
      : 0;
  return { reversedPaise: own + coveredPaise, coveredPaise };
}

/** `coveredPaise` of goodwill as the platform bore it: without the GST its credit note took back. */
export const goodwillCostPaise = (
  payment: { amountPaise: number; taxAmountPaise: number | null },
  coveredPaise: number,
): number =>
  coveredPaise > 0
    ? coveredPaise -
      prorate(payment.taxAmountPaise ?? 0, coveredPaise, payment.amountPaise)
    : 0;

/** What a quoted close of a plan owes, as if no goodwill had been given: the same quote with that money still there. */
export const owedWithoutGoodwillPaise = (
  quote: BookingRefundQuoteInput,
  plan: { goodwillPaise: number; removedShortPaise: number },
): number =>
  quoteBookingRefund({
    ...quote,
    refundablePaise: quote.refundablePaise + plan.goodwillPaise,
  }).refundPaise + plan.removedShortPaise;

const COVER_INCLUDE = {
  ...PAYMENT_SHARES_INCLUDE,
  refunds: {
    select: {
      id: true,
      status: true,
      amountPaise: true,
      cascadedAt: true,
      deletedAt: true,
      metadata: true,
      purpose: true,
    },
  },
  disputes: {
    select: { ...REFUNDABLE_BALANCE_SELECT.disputes.select, id: true },
  },
} satisfies Prisma.PaymentInclude;

/**
 * A close owed `owedPaise` and can send only `sendsPaise`, because goodwill used up the rest: the shares of that
 * rest come back here, in the close's own transaction, whether or not it sends anything. Once per `key`.
 */
export async function coverWithGoodwill(
  tx: Tx,
  close: {
    paymentId: string;
    owedPaise: number;
    sendsPaise: number;
    /** `goodwillRoomPaise` of the payment; with none there is nothing to cover. */
    goodwillPaise: number;
    key: string;
    reason: string;
  },
): Promise<void> {
  const shortPaise = Math.min(
    close.owedPaise - Math.max(0, close.sendsPaise),
    close.goodwillPaise,
  );
  if (shortPaise <= 0) return;
  const idempotencyKey = `goodwill-covered:${close.key}`;
  const covered = await tx.ledgerTransaction.findUnique({
    where: { idempotencyKey },
    select: { id: true },
  });
  if (covered) return;
  const payment = await tx.payment.findUniqueOrThrow({
    relationLoadStrategy: "join",
    where: { id: close.paymentId },
    include: COVER_INCLUDE,
  });
  const coveredPaise = Math.min(shortPaise, goodwillRoomPaise(payment));
  if (coveredPaise <= 0) return;
  await tx.payment.update({
    where: { id: payment.id },
    data: { goodwillCoveredPaise: { increment: coveredPaise } },
  });
  const { appliedByEarning, appliedByOrgEarning } = await reverseShares(
    tx,
    payment,
    Math.min(
      payment.amountPaise,
      reversedOnSharesPaise(payment) + coveredPaise,
    ),
    {
      source: { cause: "GOODWILL_COVERED" },
      key: `goodwill:${close.key}`,
      amountPaise: coveredPaise,
      reason: close.reason,
    },
  );
  const cost = goodwillCostPaise(payment, coveredPaise);
  const shares: Posting[] = [
    ...payment.earnings.map((e) => ({
      account: {
        kind: "EXPERT_PAYABLE" as const,
        expertProfileId: e.expertProfileId,
      },
      direction: "DEBIT" as const,
      amountPaise: appliedByEarning.get(e.id) ?? 0,
    })),
    ...payment.organizationEarnings.map((o) => ({
      account: {
        kind: "ORG_PAYABLE" as const,
        organizationId: o.organizationId,
      },
      direction: "DEBIT" as const,
      amountPaise: appliedByOrgEarning.get(o.id) ?? 0,
    })),
  ].filter((p) => p.amountPaise > 0);
  // The platform's own fee on that part goes back too.
  const fee = cost - shares.reduce((sum, p) => sum + p.amountPaise, 0);
  await postLedgerTxn(tx, {
    idempotencyKey,
    kind: "REFUND",
    paymentId: payment.id,
    postings: [
      ...shares,
      {
        account: { kind: "PLATFORM_GOODWILL" as const },
        direction: "CREDIT" as const,
        amountPaise: cost,
      },
      {
        account: { kind: "PLATFORM_FEE" as const },
        direction: fee > 0 ? ("DEBIT" as const) : ("CREDIT" as const),
        amountPaise: Math.abs(fee),
      },
    ].filter((p) => p.amountPaise > 0),
  });
}
