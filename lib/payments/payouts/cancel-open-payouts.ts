import { EarningStatus, type Prisma } from "@prisma/client";

import { recordSystemEventSafe } from "@/lib/enterprise/system-events";
import type { Tx } from "@/lib/prisma";
import { releaseClawbackRecovery } from "./clawback-recovery";
import {
  lockPayoutsOf,
  NEVER_SENT,
  OPEN_PAYOUT_STATUSES,
  UNSENT,
} from "./unsent-payout";

/** A payout cancelled, or returned before it completed, withheld nothing. A FAILED one keeps its staged amounts, because the gateway may still confirm it. */
export const NOTHING_WITHHELD = {
  tdsAmountPaise: 0,
  netAmountPaise: null,
  tdsRateAppliedBps: null,
  tdsFinancialYear: null,
  tdsCatchUpFy: null,
  tdsCarryPaise: 0,
  tdsCreditPaise: 0,
} satisfies Prisma.ExpertPayoutUpdateManyMutationInput;

/** Clears what a claim and its staging wrote on a payout that is never sent. */
const EXPERT_CLAIM_UNDONE = {
  dailyCapAdmittedAt: null,
  tdsDeductedAt: null,
  debitAccountHash: null,
  sentFundAccountId: null,
  ...NOTHING_WITHHELD,
} satisfies Prisma.ExpertPayoutUpdateManyMutationInput;
const ORG_CLAIM_UNDONE = {
  tdsDeductedAt: null,
  debitAccountHash: null,
  sentFundAccountId: null,
} satisfies Prisma.OrganizationPayoutUpdateManyMutationInput;

/**
 * Cancels every PENDING or APPROVED payout that batched one of the payment's
 * earnings, so a hold can freeze them. Only a payout this CAS cancelled hands
 * its earnings back to READY. A PROCESSING payout is left untouched, and so is
 * an open one that was claimed before or carries a gateway id: it may have
 * reached the gateway, so it keeps its earnings and is reported.
 */
export async function cancelOpenPayoutsForPayment(
  tx: Tx,
  paymentId: string,
  failureReason: string,
): Promise<{ expert: string[]; org: string[] }> {
  return cancelOpenPayoutsForPayments(tx, [paymentId], failureReason);
}

/**
 * The same cancel over many payments in one pass, for a door that gates a whole roster. With `claimedUnsent` it
 * also cancels a claimed payout whose send has not started, and undoes what the claim wrote on it.
 */
export async function cancelOpenPayoutsForPayments(
  tx: Tx,
  paymentIds: readonly string[],
  failureReason: string,
  { claimedUnsent = false }: { claimedUnsent?: boolean } = {},
): Promise<{ expert: string[]; org: string[] }> {
  const { expert: expertPayoutIds, org: orgPayoutIds } = await lockPayoutsOf(
    tx,
    paymentIds,
  );
  const cancellable = claimedUnsent
    ? UNSENT
    : { status: { in: [...OPEN_PAYOUT_STATUSES] }, ...NEVER_SENT };
  const expert: string[] = [];
  for (const id of expertPayoutIds) {
    const { count } = await tx.expertPayout.updateMany({
      where: {
        id,
        ...cancellable,
        providerPayoutId: null,
      },
      data: {
        status: "CANCELLED",
        failureReason,
        ...(claimedUnsent ? EXPERT_CLAIM_UNDONE : {}),
      },
    });
    if (count === 1) expert.push(id);
  }
  if (expert.length > 0) {
    await tx.expertEarnings.updateMany({
      where: { payoutId: { in: expert }, status: EarningStatus.BATCHED },
      data: { status: EarningStatus.READY, payoutId: null },
    });
    for (const id of expert) await releaseClawbackRecovery(tx, id);
  }

  const org: string[] = [];
  for (const id of orgPayoutIds) {
    const { count } = await tx.organizationPayout.updateMany({
      where: {
        id,
        ...cancellable,
        gatewayPayoutId: null,
      },
      data: {
        status: "CANCELLED",
        failureReason,
        ...(claimedUnsent ? ORG_CLAIM_UNDONE : {}),
      },
    });
    if (count === 1) org.push(id);
  }
  if (org.length > 0) {
    await tx.organizationEarnings.updateMany({
      where: { orgPayoutId: { in: org }, status: EarningStatus.BATCHED },
      data: { status: EarningStatus.READY, orgPayoutId: null },
    });
    for (const id of org) await releaseClawbackRecovery(tx, id);
  }

  // A payout the cancel missed and that is still open was claimed before or is bound to a gateway payout: one event names them all.
  const expertMissed = expertPayoutIds.filter((id) => !expert.includes(id));
  const expertLeft =
    expertMissed.length > 0
      ? await tx.expertPayout.findMany({
          where: {
            id: { in: expertMissed },
            status: { in: [...OPEN_PAYOUT_STATUSES] },
          },
          select: { id: true },
        })
      : [];
  const orgMissed = orgPayoutIds.filter((id) => !org.includes(id));
  const orgLeft =
    orgMissed.length > 0
      ? await tx.organizationPayout.findMany({
          where: {
            id: { in: orgMissed },
            status: { in: [...OPEN_PAYOUT_STATUSES] },
          },
          select: { id: true },
        })
      : [];
  if (expertLeft.length + orgLeft.length > 0) {
    await recordSystemEventSafe({
      db: tx,
      category: "PAYOUT",
      severity: "ERROR",
      message:
        "OPEN_PAYOUT_NOT_CANCELLED_MAY_BE_IN_FLIGHT: an open payout that was claimed before or carries a gateway id was left with its earnings; its payment now holds money back",
      context: {
        paymentIds: [...paymentIds],
        expertPayoutIds: expertLeft.map((p) => p.id),
        orgPayoutIds: orgLeft.map((p) => p.id),
        cancelReason: failureReason,
      },
    });
  }
  return { expert, org };
}
