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
 * A lost chargeback did move money, via the bank rather than an app refund, so
 * it must: by the deduction recorded at the verdict, or the disputed amount
 * when none was. A dispute closed with a deduction counts the same way. A
 * dispute still under review has pulled nothing yet.
 */
import type { Prisma } from "@prisma/client";

/** Refund rows that have taken money out, or are about to. */
export const RETURNED_REFUND_STATUSES: ReadonlySet<string> = new Set([
  "SUCCEEDED",
  "PENDING",
]);

/** Dispute verdicts where the bank has already pulled the funds. */
export const RETURNED_DISPUTE_STATUSES: ReadonlySet<string> = new Set([
  "LOST",
  "CHARGE_REFUNDED",
]);

/** The dispute rows whose verdict took money: the status filter for a query that needs no amount. */
export const RETURNED_DISPUTE_WHERE = {
  OR: [
    { status: { in: ["LOST", "CHARGE_REFUNDED"] } },
    { status: "CLOSED", deductedAmountPaise: { gt: 0 } },
  ],
} satisfies Prisma.DisputeWhereInput;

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

/** What the bank took on one dispute; 0 while it is open or when it closed in the platform's favour. */
export function disputeReturnedPaise(dispute: DisputeAmount): number {
  if (RETURNED_DISPUTE_STATUSES.has(dispute.status)) {
    return dispute.deductedAmountPaise ?? dispute.amountPaise;
  }
  return dispute.status === "CLOSED" ? (dispute.deductedAmountPaise ?? 0) : 0;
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
