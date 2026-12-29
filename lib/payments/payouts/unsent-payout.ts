/** Which payouts have sent nothing yet, and the lock on the payouts that hold a payment's shares. */
import { EarningStatus, type Prisma } from "@prisma/client";

import type { Tx } from "@/lib/prisma";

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

/**
 * Locks the unsettled payouts that hold these payments' shares, in id order, and answers them. Payouts are locked
 * before any earning they hold: every door that moves a payout writes it first and its earnings after.
 */
export async function lockPayoutsOf(
  tx: Pick<Tx, "$queryRaw" | "expertEarnings" | "organizationEarnings">,
  paymentIds: readonly string[],
): Promise<{ expert: string[]; org: string[] }> {
  if (paymentIds.length === 0) return { expert: [], org: [] };
  const batched = {
    paymentId: { in: [...new Set(paymentIds)] },
    status: EarningStatus.BATCHED,
  };
  const expert = [
    ...new Set(
      (
        await tx.expertEarnings.findMany({
          where: batched,
          select: { payoutId: true },
        })
      ).flatMap((r) => r.payoutId ?? []),
    ),
  ];
  const org = [
    ...new Set(
      (
        await tx.organizationEarnings.findMany({
          where: batched,
          select: { orgPayoutId: true },
        })
      ).flatMap((r) => r.orgPayoutId ?? []),
    ),
  ];
  if (expert.length > 0) {
    await tx.$queryRaw`SELECT id FROM "ExpertPayout" WHERE id = ANY(${expert}::uuid[]) ORDER BY id FOR NO KEY UPDATE`;
  }
  if (org.length > 0) {
    await tx.$queryRaw`SELECT id FROM "OrganizationPayout" WHERE id = ANY(${org}::uuid[]) ORDER BY id FOR NO KEY UPDATE`;
  }
  return { expert, org };
}

/** Whether the bank has, or may have, any of these payouts. Read them locked ({@link lockPayoutsOf}), so the answer stands. */
export async function anyMayBeSent(
  tx: Pick<Tx, "expertPayout" | "organizationPayout">,
  { expert, org }: { expert: string[]; org: string[] },
): Promise<boolean> {
  const id = { id: true } as const;
  const unsentExpert = await tx.expertPayout.findMany({
    where: { id: { in: expert }, ...UNSENT_EXPERT_PAYOUT },
    select: id,
  });
  const unsentOrg = await tx.organizationPayout.findMany({
    where: { id: { in: org }, ...UNSENT_ORG_PAYOUT },
    select: id,
  });
  return unsentExpert.length < expert.length || unsentOrg.length < org.length;
}
