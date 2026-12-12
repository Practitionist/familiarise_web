/**
 * The risk gates a minted expert payout passes before it is approved without a
 * person. Each gate that holds is recorded on the payout, in this order; a payout
 * any gate holds is minted PENDING. The facts are read through the mint's own
 * transaction.
 */
import { PayoutHoldGate, PayoutStatus } from "@prisma/client";

import type { Tx } from "@/lib/prisma";
import { sumPaise } from "@/lib/payments/utils/money";
import { PAYOUT_CONSTANTS } from "./constants";
import { ORG_PAYOUT_ACCOUNT_CHANGE_REVIEW_MS } from "./payout-requirements";

export interface PayoutGateFacts {
  amountPaise: number;
  autoApproveLimitPaise: number;
  /** The expert's earlier payouts that reached their account. */
  completedPayouts: number;
  largestCompletedPaise: number | null;
  /** When the destination account last changed, in epoch ms; null when never stamped. */
  accountChangedAtMs: number | null;
  mintedAt: Date;
  /** The payout is above the cap per payout: one earning larger than the cap. */
  overPayoutCap: boolean;
}

export function payoutHoldGates(f: PayoutGateFacts): PayoutHoldGate[] {
  const gates: PayoutHoldGate[] = [];
  if (f.completedPayouts === 0) gates.push(PayoutHoldGate.FIRST_PAYOUT);
  if (
    f.accountChangedAtMs !== null &&
    f.mintedAt.getTime() - f.accountChangedAtMs <
      ORG_PAYOUT_ACCOUNT_CHANGE_REVIEW_MS
  ) {
    gates.push(PayoutHoldGate.ACCOUNT_CHANGED);
  }
  if (f.amountPaise > f.autoApproveLimitPaise) {
    gates.push(PayoutHoldGate.ABOVE_AUTO_LIMIT);
  }
  if (
    f.completedPayouts > 0 &&
    f.largestCompletedPaise !== null &&
    f.amountPaise >
      PAYOUT_CONSTANTS.LARGEST_COMPLETED_MULTIPLE * f.largestCompletedPaise
  ) {
    gates.push(PayoutHoldGate.THREE_TIMES_LARGEST);
  }
  if (f.overPayoutCap) gates.push(PayoutHoldGate.ABOVE_PAYOUT_CAP);
  return gates;
}

/** How many of the expert's payouts completed, and the largest; a reversed, failed or cancelled payout never counts. */
export async function readCompletedPayoutFacts(
  tx: Pick<Tx, "expertPayout">,
  expertProfileId: string,
): Promise<
  Pick<PayoutGateFacts, "completedPayouts" | "largestCompletedPaise">
> {
  const agg = await tx.expertPayout.aggregate({
    where: { expertProfileId, status: PayoutStatus.COMPLETED },
    _count: { _all: true },
    _max: { amountPaise: true },
  });
  return {
    completedPayouts: agg._count._all,
    largestCompletedPaise:
      agg._max.amountPaise === null ? null : sumPaise(agg._max.amountPaise),
  };
}

/**
 * The earnings one payout takes under the cap per payout, oldest first: the
 * longest prefix that fits. When that prefix is below the payout minimum, the
 * next earning is taken too and the payout is above the cap, so a person
 * decides it; the rest wait for a later payout.
 */
export function earningsWithinPayoutCap<E extends { netPaise: number }>(
  oldestFirst: readonly E[],
  capPaise: number | null,
): { chosen: E[]; amountPaise: number; overPayoutCap: boolean } {
  const total = (rows: readonly E[]) =>
    rows.reduce((sum, e) => sum + e.netPaise, 0);
  if (capPaise === null) {
    return {
      chosen: [...oldestFirst],
      amountPaise: total(oldestFirst),
      overPayoutCap: false,
    };
  }
  let fit = 0;
  let amount = 0;
  while (
    fit < oldestFirst.length &&
    amount + oldestFirst[fit].netPaise <= capPaise
  ) {
    amount += oldestFirst[fit].netPaise;
    fit += 1;
  }
  if (
    amount < PAYOUT_CONSTANTS.MINIMUM_PAYOUT_AMOUNT &&
    fit < oldestFirst.length
  ) {
    const chosen = oldestFirst.slice(0, fit + 1);
    return { chosen, amountPaise: total(chosen), overPayoutCap: true };
  }
  return {
    chosen: oldestFirst.slice(0, fit),
    amountPaise: amount,
    overPayoutCap: false,
  };
}
