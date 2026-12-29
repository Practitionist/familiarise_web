import { EarningStatus, type Prisma } from "@prisma/client";

import { recordSystemEventSafe } from "@/lib/enterprise/system-events";
import type { Tx } from "@/lib/prisma";
import {
  type ClawbackPayee,
  clawbackRecoveredByPayout,
  releaseClawbackRecovery,
} from "./clawback-recovery";
import {
  lockPayoutsOf,
  OPEN_PAYOUT_STATUSES,
  UNSENT_EXPERT_PAYOUT,
  UNSENT_ORG_PAYOUT,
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

type LockedPayouts = { expert: string[]; org: string[] };

/** {@link cancelOpenPayoutsForPayments} for one payment. */
export async function cancelOpenPayoutsForPayment(
  tx: Tx,
  paymentId: string,
  failureReason: string,
): Promise<{ expert: string[]; org: string[] }> {
  return cancelOpenPayoutsForPayments(tx, [paymentId], failureReason);
}

/**
 * Cancels every payout of these payments whose send has not started, claimed or not, and undoes what its claim wrote.
 * Only a payout this compare-and-set cancelled hands its earnings back to READY; one whose send started keeps them.
 * An open payout that was claimed before or carries a gateway id may have reached the bank: it is left and reported.
 */
export async function cancelOpenPayoutsForPayments(
  tx: Tx,
  paymentIds: readonly string[],
  failureReason: string,
): Promise<{ expert: string[]; org: string[] }> {
  const locked = await lockPayoutsOf(tx, paymentIds);
  return cancelLockedPayouts(tx, locked, failureReason, paymentIds);
}

/** {@link cancelOpenPayoutsForPayments} for payouts the caller has locked in id order. */
async function cancelLockedPayouts(
  tx: Tx,
  { expert: expertPayoutIds, org: orgPayoutIds }: LockedPayouts,
  failureReason: string,
  paymentIds: readonly string[] = [],
): Promise<LockedPayouts> {
  const expert: string[] = [];
  for (const id of expertPayoutIds) {
    const { count } = await tx.expertPayout.updateMany({
      where: { id, ...UNSENT_EXPERT_PAYOUT },
      data: { status: "CANCELLED", failureReason, ...EXPERT_CLAIM_UNDONE },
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
      where: { id, ...UNSENT_ORG_PAYOUT },
      data: { status: "CANCELLED", failureReason, ...ORG_CLAIM_UNDONE },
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

/**
 * Cancels the payee's payouts that hold back part of their debt and whose send has not started, so money that never
 * left is not sent back by hand. The caller holds the payments it changes, which are locked before any payout.
 */
export async function cancelUnsentRecoveries(
  tx: Tx,
  payee: ClawbackPayee,
  failureReason: string,
): Promise<void> {
  const expertRail = payee.rail === "EXPERT";
  const open = expertRail
    ? await tx.expertPayout.findMany({
        where: {
          expertProfileId: payee.expertProfileId,
          ...UNSENT_EXPERT_PAYOUT,
        },
        select: { id: true },
      })
    : await tx.organizationPayout.findMany({
        where: { organizationId: payee.organizationId, ...UNSENT_ORG_PAYOUT },
        select: { id: true },
      });
  const recovered = await clawbackRecoveredByPayout(
    tx,
    open.map((p) => p.id),
  );
  const ids = [...recovered].flatMap(([id, paise]) => (paise > 0 ? [id] : []));
  if (ids.length === 0) return;
  if (expertRail) {
    await tx.$queryRaw`SELECT id FROM "ExpertPayout" WHERE id = ANY(${ids}::uuid[]) ORDER BY id FOR NO KEY UPDATE`;
  } else {
    await tx.$queryRaw`SELECT id FROM "OrganizationPayout" WHERE id = ANY(${ids}::uuid[]) ORDER BY id FOR NO KEY UPDATE`;
  }
  await cancelLockedPayouts(
    tx,
    { expert: expertRail ? ids : [], org: expertRail ? [] : ids },
    failureReason,
  );
}
