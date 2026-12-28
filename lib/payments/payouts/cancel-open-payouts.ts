import { EarningStatus, type Prisma } from "@prisma/client";

import { recordSystemEventSafe } from "@/lib/enterprise/system-events";
import type { Tx } from "@/lib/prisma";
import { releaseClawbackRecovery } from "./clawback-recovery";

export const OPEN_PAYOUT_STATUSES = ["PENDING", "APPROVED"] as const;

/** An open payout nothing was ever sent for: never claimed, no gateway payout bound. */
const NEVER_SENT = { retryCount: 0 } as const;

/** Nothing was sent for it: open and never claimed, or claimed with its first gateway request not started. The send-start mark writes the same row, so one of the two wins. */
const UNSENT = {
  OR: [
    { status: { in: [...OPEN_PAYOUT_STATUSES] }, ...NEVER_SENT },
    {
      status: "PROCESSING",
      sendStartedAt: null,
      needsReconciliationAt: null,
      ...NEVER_SENT,
    },
  ],
} satisfies Prisma.ExpertPayoutWhereInput & Prisma.OrganizationPayoutWhereInput;

export const UNSENT_EXPERT_PAYOUT = {
  ...UNSENT,
  providerPayoutId: null,
} satisfies Prisma.ExpertPayoutWhereInput;
export const UNSENT_ORG_PAYOUT = {
  ...UNSENT,
  gatewayPayoutId: null,
} satisfies Prisma.OrganizationPayoutWhereInput;

/** The columns {@link isUnsentPayout} reads, on the expert rail and on the organisation rail. */
export const EXPERT_SEND_SELECT = {
  status: true,
  retryCount: true,
  sendStartedAt: true,
  needsReconciliationAt: true,
  providerPayoutId: true,
  processedAt: true,
  createdAt: true,
} satisfies Prisma.ExpertPayoutSelect;
export const ORG_SEND_SELECT = {
  status: true,
  retryCount: true,
  sendStartedAt: true,
  needsReconciliationAt: true,
  gatewayPayoutId: true,
  processedAt: true,
  createdAt: true,
} satisfies Prisma.OrganizationPayoutSelect;

/** The in-memory twin of the two WHEREs above; change them together. */
export const isUnsentPayout = (p: {
  status: string;
  retryCount?: number;
  sendStartedAt?: Date | null;
  needsReconciliationAt?: Date | null;
  providerPayoutId?: string | null;
  gatewayPayoutId?: string | null;
}): boolean =>
  !p.retryCount &&
  !p.providerPayoutId &&
  !p.gatewayPayoutId &&
  ((OPEN_PAYOUT_STATUSES as readonly string[]).includes(p.status) ||
    (p.status === "PROCESSING" &&
      !p.sendStartedAt &&
      !p.needsReconciliationAt));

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
 * Locks the unsettled payouts that hold these payments' shares, in id order, and answers them. Payouts are locked
 * before any earning they hold: every door that moves a payout writes it first and its earnings after.
 */
export async function lockPayoutsOf(
  tx: Pick<Tx, "$queryRaw">,
  paymentIds: readonly string[],
): Promise<{ expert: string[]; org: string[] }> {
  if (paymentIds.length === 0) return { expert: [], org: [] };
  const ids = [...new Set(paymentIds)];
  const expert = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM "ExpertPayout"
    WHERE id IN (SELECT "payoutId" FROM "ExpertEarnings" WHERE "paymentId" = ANY(${ids}::uuid[]) AND "status" = 'BATCHED')
    ORDER BY id FOR NO KEY UPDATE`;
  const org = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM "OrganizationPayout"
    WHERE id IN (SELECT "orgPayoutId" FROM "OrganizationEarnings" WHERE "paymentId" = ANY(${ids}::uuid[]) AND "status" = 'BATCHED')
    ORDER BY id FOR NO KEY UPDATE`;
  return { expert: expert.map((p) => p.id), org: org.map((p) => p.id) };
}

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
  if (paymentIds.length === 0) return { expert: [], org: [] };
  await lockPayoutsOf(tx, paymentIds);
  const ofPayments = { paymentId: { in: [...paymentIds] } };
  const open = { status: { in: [...OPEN_PAYOUT_STATUSES] } };
  const cancellable = claimedUnsent ? UNSENT : { ...open, ...NEVER_SENT };
  const read = { OR: [open, cancellable] };
  const expertPayoutIds = [
    ...new Set(
      (
        await tx.expertEarnings.findMany({
          where: {
            ...ofPayments,
            status: EarningStatus.BATCHED,
            payout: read,
          },
          select: { payoutId: true },
        })
      )
        .map((r) => r.payoutId)
        .filter((id): id is string => Boolean(id)),
    ),
  ];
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

  const orgPayoutIds = [
    ...new Set(
      (
        await tx.organizationEarnings.findMany({
          where: {
            ...ofPayments,
            status: EarningStatus.BATCHED,
            orgPayout: read,
          },
          select: { orgPayoutId: true },
        })
      )
        .map((r) => r.orgPayoutId)
        .filter((id): id is string => Boolean(id)),
    ),
  ];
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
