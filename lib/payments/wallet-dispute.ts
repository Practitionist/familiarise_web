/**
 * What a bank dispute does to an organisation's wallet and to its new bookings: the part of a disputed top-up still
 * unspent is held while the dispute is open, and money owed after a loss is paid first and pauses new bookings.
 */
import type { PrismaLike, Tx } from "@/lib/prisma";
import { sumPaise } from "@/lib/payments/utils/money";

/**
 * Net operator-granted credit on the org's WALLET journal (`adjustWallet`, kind
 * WALLET_ADJUSTMENT: credits less debits), never negative. It is not top-up money.
 */
export async function grantedWalletCreditPaise(
  db: PrismaLike,
  ownerOrgId: string,
): Promise<number> {
  const rows = await db.ledgerEntry.groupBy({
    by: ["direction"],
    where: {
      account: { kind: "WALLET", organizationId: ownerOrgId },
      transaction: { kind: "WALLET_ADJUSTMENT" },
    },
    _sum: { amountPaise: true },
  });
  const net = rows.reduce(
    (sum, r) =>
      sum + (r.direction === "CREDIT" ? 1 : -1) * sumPaise(r._sum.amountPaise),
    0,
  );
  return Math.max(0, net);
}

/** Wallet money held for the organisation's open disputes, one top-up's own left out; nothing else may spend it. */
export async function heldForOpenDisputesPaise(
  db: Pick<Tx, "dispute">,
  organizationId: string,
  exceptTopUpId?: string,
): Promise<number> {
  const held = await db.dispute.aggregate({
    where: {
      organizationId,
      walletHeldPaise: { gt: 0 },
      ...(exceptTopUpId ? { walletTopUpId: { not: exceptTopUpId } } : {}),
    },
    _sum: { walletHeldPaise: true },
  });
  return sumPaise(held._sum.walletHeldPaise);
}

/**
 * What of one top-up is still in the wallet, under the wallet's row lock. Money is spent in the order it was added
 * and credit we granted last, so what later top-ups and that credit still hold is not this top-up's.
 */
export async function unspentOfTopUpPaise(
  tx: Tx,
  topUp: {
    id: string;
    billingAccountId: string;
    amountPaise: number;
    returnedPaise: number;
    confirmedAt: Date | null;
    createdAt: Date;
  },
  organizationId: string,
): Promise<number> {
  const { walletBalancePaise } = await tx.billingAccount.update({
    where: { id: topUp.billingAccountId },
    data: { walletBalancePaise: { increment: 0 } },
    select: { walletBalancePaise: true },
  });
  const balancePaise = walletBalancePaise ?? 0;
  if (balancePaise <= 0) return 0;
  const later = await tx.walletTopUp.aggregate({
    where: {
      id: { not: topUp.id },
      billingAccountId: topUp.billingAccountId,
      status: "CONFIRMED",
      confirmedAt: { gt: topUp.confirmedAt ?? topUp.createdAt },
    },
    _sum: { amountPaise: true, returnedPaise: true },
  });
  const laterPaise =
    sumPaise(later._sum.amountPaise) - sumPaise(later._sum.returnedPaise);
  const grantedPaise = await grantedWalletCreditPaise(tx, organizationId);
  const heldPaise = await heldForOpenDisputesPaise(tx, organizationId);
  return Math.max(
    0,
    Math.min(
      topUp.amountPaise - topUp.returnedPaise,
      balancePaise - laterPaise - grantedPaise,
      balancePaise - heldPaise,
    ),
  );
}

/**
 * Counts money that just paid down the organisation's shortfall against its lost top-up disputes, oldest first,
 * before any other shortfall, so new bookings start again as soon as the disputes are paid. Call it in the
 * transaction that credits ORG_RECEIVABLE, under the wallet's row lock.
 */
export async function settleWalletDisputeDebt(
  tx: Pick<Tx, "dispute">,
  organizationId: string,
  paidPaise: number,
): Promise<void> {
  if (paidPaise <= 0) return;
  const owing = await tx.dispute.findMany({
    where: { organizationId, walletOwedPaise: { gt: 0 } },
    orderBy: [{ decidedAt: "asc" }, { id: "asc" }],
    select: { id: true, walletOwedPaise: true },
  });
  let left = paidPaise;
  for (const dispute of owing) {
    if (left <= 0) return;
    const paise = Math.min(left, dispute.walletOwedPaise);
    const settled = await tx.dispute.updateMany({
      where: { id: dispute.id, walletOwedPaise: dispute.walletOwedPaise },
      data: { walletOwedPaise: dispute.walletOwedPaise - paise },
    });
    if (settled.count !== 1) {
      throw new Error(`Dispute ${dispute.id} moved while its debt was paid`);
    }
    left -= paise;
  }
}

/** What a member reads when their organisation's bookings wait for money its bank took back. */
export const DISPUTE_OWED_REFUSAL =
  "Your organisation has a payment to settle with us, so new bookings on its account are paused. Ask your organisation admin, or book this session yourself.";

/**
 * Refuses a new booking on the organisation's money while it owes a top-up or an invoice payment its bank took back
 * on a lost dispute. A booking its members pay for themselves is never refused, nor is one already made.
 */
export async function assertNoDisputedMoneyOwed(
  db: Pick<PrismaLike, "organization">,
  organizationId: string,
): Promise<void> {
  const owing = await db.organization.findFirst({
    where: {
      id: organizationId,
      billingAccount: { fundingSource: { not: "PERSONAL" } },
      OR: [
        { paymentDisputes: { some: { walletOwedPaise: { gt: 0 } } } },
        {
          invoiceReceipts: {
            some: {
              returnedPaise: { gt: 0 },
              invoice: { status: { in: ["ISSUED", "OVERDUE"] } },
            },
          },
        },
      ],
    },
    select: { id: true },
  });
  if (!owing) return;
  throw Object.assign(new Error(DISPUTE_OWED_REFUSAL), {
    httpStatus: 403,
    code: "ORG_NOT_OPERATIONAL",
  });
}

/** The money an organisation owes again after lost disputes, as its Billing page says it; null when there is none. */
export async function readDisputedMoneyOwed(
  db: PrismaLike,
  organizationId: string,
): Promise<{ walletPaise: number; invoiceNumbers: string[] } | null> {
  const wallet = await db.dispute.aggregate({
    where: { organizationId, walletOwedPaise: { gt: 0 } },
    _sum: { walletOwedPaise: true },
  });
  const invoices = await db.organizationInvoice.findMany({
    where: {
      organizationId,
      status: { in: ["ISSUED", "OVERDUE"] },
      receipts: { some: { returnedPaise: { gt: 0 } } },
    },
    orderBy: { dueDate: "asc" },
    select: { invoiceNumber: true },
  });
  const walletPaise = sumPaise(wallet._sum.walletOwedPaise);
  if (walletPaise === 0 && invoices.length === 0) return null;
  return { walletPaise, invoiceNumbers: invoices.map((i) => i.invoiceNumber) };
}
