/**
 * Goodwill is the platform's own cost: it takes nothing from the expert or the host organisation. All refunds still
 * stop at what was paid, so goodwill can use up money a later refund owes. That part of it then counts as the money
 * owed (`Payment.goodwillCoveredPaise`), and the shares come to what the same refund takes without the goodwill.
 */
import { goodwillPaise, goodwillRoomPaise } from "@/lib/booking/plan-advances";
import {
  owedBalancePaise,
  REFUNDABLE_BALANCE_SELECT,
} from "@/lib/payments/refundable-balance";
import { postLedgerTxn, type Posting } from "@/lib/payments/ledger/post";
import { KEPT_PAY_FAMILY } from "@/lib/payments/payouts/kept-pay";
import { stopPayoutsForRefundTx } from "@/lib/payments/payouts/payment-hold";
import { takenOffPaise } from "@/lib/payments/dispute-taken-twice";
import { prorate, sumPaise } from "@/lib/payments/utils/money";
import { isPastGstCreditNoteCutoff } from "@/lib/compliance/gst-credit-note-cutoff";
import type { Tx } from "@/lib/prisma";
import type { Prisma } from "@prisma/client";
import {
  quoteBookingRefund,
  type BookingRefundQuoteInput,
} from "./cancellation-policy";
import { GOODWILL_NAME_PREFIX, sessionMissOf } from "./platform-miss";
import { returnCoveredOrgCharges } from "./refund";
import { PAYMENT_SHARES_INCLUDE, reverseShares } from "./share-reversal";

type Taken = Parameters<typeof takenOffPaise>[0];
type GoodwillPayment = {
  amountPaise: number;
  goodwillCoveredPaise: number;
  refunds: (Taken["refunds"][number] & { purpose: string | null })[];
  disputes: Taken["disputes"];
};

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
): { beforePaise: number; reversedPaise: number; coveredPaise: number } {
  const beforePaise = reversedOnSharesPaise(payment, {
    refundRowId: refund.id,
  });
  if (refund.purpose === "GOODWILL") {
    return { beforePaise, reversedPaise: beforePaise, coveredPaise: 0 };
  }
  const own = Math.min(payment.amountPaise, beforePaise + applied.paise);
  const coveredPaise =
    applied.completes && isWholeHandRefund(refund)
      ? Math.min(payment.amountPaise - own, goodwillRoomPaise(payment))
      : 0;
  return { beforePaise, reversedPaise: own + coveredPaise, coveredPaise };
}

/**
 * `coveredPaise` of goodwill as the platform bore it: its part of what the settled goodwill refunds put on
 * `PLATFORM_GOODWILL`, which leaves out only the GST they really took back. Goodwill still on its way is read by the
 * credit-note cutoff as it stands now.
 */
export async function goodwillCostPaise(
  tx: Pick<Tx, "ledgerEntry" | "refund">,
  payment: {
    id: string;
    amountPaise: number;
    taxAmountPaise: number | null;
    createdAt: Date;
  },
  coveredPaise: number,
): Promise<number> {
  if (coveredPaise <= 0) return 0;
  const settled = await tx.refund.aggregate({
    where: {
      paymentId: payment.id,
      purpose: "GOODWILL",
      cascadedAt: { not: null },
    },
    _sum: { amountPaise: true },
  });
  const givenPaise = sumPaise(settled._sum.amountPaise);
  if (givenPaise > 0) {
    const booked = await tx.ledgerEntry.aggregate({
      where: {
        transaction: {
          paymentId: payment.id,
          // Pay the platform left with its payee is its own cost, not goodwill given to the learner.
          NOT: { idempotencyKey: { startsWith: KEPT_PAY_FAMILY } },
        },
        account: { kind: "PLATFORM_GOODWILL" },
        direction: "DEBIT",
      },
      _sum: { amountPaise: true },
    });
    return prorate(sumPaise(booked._sum.amountPaise), coveredPaise, givenPaise);
  }
  return isPastGstCreditNoteCutoff(payment.createdAt)
    ? coveredPaise
    : coveredPaise -
        prorate(payment.taxAmountPaise ?? 0, coveredPaise, payment.amountPaise);
}

/** What a quoted close of a plan owes, as if no goodwill had been given: the same quote with that money still there. */
export const owedWithoutGoodwillPaise = (
  quote: BookingRefundQuoteInput,
  plan: { goodwillPaise: number; removedShortPaise: number },
): number =>
  quoteBookingRefund({
    ...quote,
    refundablePaise: quote.refundablePaise + plan.goodwillPaise,
  }).refundPaise + plan.removedShortPaise;

/**
 * The pro-rata share of the undelivered sessions of a plan that closes, less whatever this payment
 * already returned towards them; a refund marked as goodwill was on top, unless
 * it covered money owed. A dispute with no figure yet is left out: its figure
 * nets the marker later.
 */
export function undeliveredDuePaise(
  payment: {
    amountPaise: number;
    goodwillCoveredPaise: number;
    refunds: { amountPaise: number; status: string; purpose: string | null }[];
    disputes: Parameters<typeof owedBalancePaise>[1]["disputes"];
  },
  unused: number,
  total: number,
): number {
  if (unused <= 0 || total <= 0) return 0;
  const returned =
    payment.amountPaise -
    owedBalancePaise(payment.amountPaise, payment) -
    goodwillPaise(payment.refunds) +
    payment.goodwillCoveredPaise;
  const share = Math.floor(
    (payment.amountPaise * Math.min(unused, total)) / total,
  );
  return Math.max(0, share - returned);
}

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
 * rest come back here, in the close's own transaction, whether or not it sends anything. Once per `key` and payment.
 * A key that names one session takes them by that session's fault, as its refund does.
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
    /** The caller voids the session the key names as a platform problem later in this transaction. */
    lostToPlatformAt?: Date;
  },
): Promise<void> {
  const shortPaise = Math.min(
    close.owedPaise - Math.max(0, close.sendsPaise),
    close.goodwillPaise,
  );
  if (shortPaise <= 0) return;
  const key = `${close.key}:${close.paymentId}`;
  const idempotencyKey = `goodwill-covered:${key}`;
  const covered = await tx.ledgerTransaction.findUnique({
    where: { idempotencyKey },
    select: { id: true },
  });
  if (covered) return;
  await stopPayoutsForRefundTx(tx, close.paymentId);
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
      key: `${GOODWILL_NAME_PREFIX}${key}`,
      amountPaise: coveredPaise,
      reason: close.reason,
      miss: await sessionMissOf(
        tx,
        payment.id,
        close.key,
        close.lostToPlatformAt,
      ),
    },
  );
  // The organisation's own extra charge goes back for that part as well, as it does with any money owed.
  await returnCoveredOrgCharges(tx, payment.id, {
    beforePaise: payment.amountPaise - reversedOnSharesPaise(payment),
    coveredPaise,
  });
  const cost = await goodwillCostPaise(tx, payment, coveredPaise);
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
