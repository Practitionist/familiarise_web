/**
 * How much of a captured payment is still refundable (#1003).
 *
 * Every caller that tiers a refund needs this, and every caller that skips it
 * computes an amount `refundPayment` will reject outright with
 * `AMOUNT_EXCEEDS_REFUNDABLE` — which the callers then swallow as "refunded 0",
 * so a buyer owed the remainder of a partly-refunded payment gets nothing at
 * all. Three call sites derived it independently or not at all; this is the one
 * implementation, mirroring the refund operation's own balance maths.
 *
 * A FAILED or CANCELLED refund moved no money and must not reduce the balance.
 * A dispute that ended lost, charge-refunded or closed did move money, via the
 * bank rather than an app refund, so it must: by the deduction recorded with
 * the status, 0 included, or by the whole disputed amount while no figure is
 * recorded, so a refund is never too large. A dispute won, or still under
 * review, has pulled nothing.
 */
import type { Prisma } from "@prisma/client";

/** Refund rows that have taken money out, or are about to. */
export const RETURNED_REFUND_STATUSES: ReadonlySet<string> = new Set([
  "SUCCEEDED",
  "PENDING",
]);

/** Dispute endings where the bank may have pulled funds: the recorded deduction says how much. */
export const RETURNED_DISPUTE_STATUSES: ReadonlySet<string> = new Set([
  "LOST",
  "CHARGE_REFUNDED",
  "CLOSED",
]);

/**
 * The dispute rows that count as money taken, for a query that needs no
 * amount: those endings, except a row recorded as nothing taken.
 */
export const RETURNED_DISPUTE_WHERE = {
  status: { in: ["LOST", "CHARGE_REFUNDED", "CLOSED"] },
  OR: [{ deductedAmountPaise: null }, { deductedAmountPaise: { gt: 0 } }],
} satisfies Prisma.DisputeWhereInput;

/**
 * A dispute settled against the platform whose figure is not recorded yet: a
 * refund owed on its payment waits for that figure, which then nets it.
 */
export const AWAITING_FIGURE_DISPUTE_WHERE = {
  status: { in: ["LOST", "CHARGE_REFUNDED", "CLOSED"] },
  deductedAmountPaise: null,
} satisfies Prisma.DisputeWhereInput;

/** The row form of {@link AWAITING_FIGURE_DISPUTE_WHERE}; the caller must select the figure. */
export function disputeAwaitsFigure(dispute: {
  status: string;
  deductedAmountPaise: number | null;
}): boolean {
  return (
    RETURNED_DISPUTE_STATUSES.has(dispute.status) &&
    dispute.deductedAmountPaise === null
  );
}

type AmountWithStatus = { amountPaise: number; status: string };
type DisputeAmount = AmountWithStatus & {
  /** Absent on a caller's row that never selected it: read as not recorded. */
  deductedAmountPaise?: number | null;
};

/** The select every caller needs; keeps the query shape with the maths. */
export const REFUNDABLE_BALANCE_SELECT = {
  refunds: { select: { amountPaise: true, status: true } },
  disputes: {
    select: { amountPaise: true, status: true, deductedAmountPaise: true },
  },
} as const;

/**
 * What the bank took on one dispute: the recorded deduction, or the whole
 * disputed amount while none is recorded; 0 while it is open or once it is won.
 */
export function disputeReturnedPaise(dispute: DisputeAmount): number {
  return RETURNED_DISPUTE_STATUSES.has(dispute.status)
    ? (dispute.deductedAmountPaise ?? dispute.amountPaise)
    : 0;
}

/**
 * What a dispute has taken off the sale: its recorded figure once decided, the
 * whole amount on a row decided before figures were stored (`decidedAt` null),
 * and nothing while it is open, won, or decided and still waiting for its figure.
 */
export function settledLossPaise(dispute: {
  status: string;
  amountPaise: number;
  /** Absent on a row that never selected it: read as not recorded, as `disputeReturnedPaise` does. */
  deductedAmountPaise?: number | null;
  decidedAt?: Date | null;
}): number {
  if (!RETURNED_DISPUTE_STATUSES.has(dispute.status)) return 0;
  const figure = dispute.deductedAmountPaise ?? null;
  if (figure !== null) return figure;
  return (dispute.decidedAt ?? null) === null ? dispute.amountPaise : 0;
}

export function refundableBalancePaise(
  grossPaise: number,
  rows: { refunds: AmountWithStatus[]; disputes: DisputeAmount[] },
): number {
  const alreadyReturned =
    rows.refunds
      .filter((r) => RETURNED_REFUND_STATUSES.has(r.status))
      .reduce((a, r) => a + r.amountPaise, 0) +
    rows.disputes.reduce((a, d) => a + disputeReturnedPaise(d), 0);
  return Math.max(0, grossPaise - alreadyReturned);
}

/**
 * The balance an owed refund is stamped on: a dispute still waiting for its
 * figure is left out, so the marker waits whole and the figure nets it once.
 */
export function owedBalancePaise(
  grossPaise: number,
  rows: {
    refunds: AmountWithStatus[];
    disputes: (AmountWithStatus & { deductedAmountPaise: number | null })[];
  },
): number {
  return refundableBalancePaise(grossPaise, {
    refunds: rows.refunds,
    disputes: rows.disputes.filter((d) => !disputeAwaitsFigure(d)),
  });
}
