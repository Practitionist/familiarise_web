/**
 * What a bank dispute does to an organisation's wallet and to its new bookings. The wallet pays a lost top-up first,
 * so while a dispute is open the disputed amount is held from the whole balance, except credit we granted. New
 * bookings wait while a lost dispute is still owed, or while the bank has not said how much it took.
 */
import type { PrismaLike, Tx } from "@/lib/prisma";
import {
  BOOKING_FROZEN_DISPUTE_WHERE,
  SETTLED_AGAINST,
} from "@/lib/payments/dispute-status";
import { outstandingPaiseByInvoice } from "@/lib/payments/billing/invoice-balance";
import { readWalletDebt } from "@/lib/payments/ledger/wallet-debt";
import { sumPaise } from "@/lib/payments/utils/money";
import {
  practiceWalletPaise,
  readWalletReserve,
} from "@/lib/payments/wallet-practice-money";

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

/**
 * Gives the caller's Serializable transaction a turn on the organisation's money: a booking that read it before this
 * commits conflicts and re-reads, and one already being saved is waited for. Answers the wallet balance.
 */
export async function lockOrgMoney(
  tx: Pick<Tx, "billingAccount">,
  organizationId: string,
): Promise<number> {
  await tx.billingAccount.updateMany({
    where: { ownerOrgId: organizationId },
    data: { walletBalancePaise: { increment: 0 } },
  });
  const account = await tx.billingAccount.findUnique({
    where: { ownerOrgId: organizationId },
    select: { walletBalancePaise: true },
  });
  return account?.walletBalancePaise ?? 0;
}

/** What of `balancePaise` a lost top-up may take: all of it but the credit we granted. */
export async function takeablePaise(
  db: PrismaLike,
  organizationId: string,
  balancePaise: number,
): Promise<number> {
  const granted = await grantedWalletCreditPaise(db, organizationId);
  return Math.max(0, balancePaise - granted);
}

/**
 * What each dispute the bank is still deciding about, or has not given a figure for, holds of the wallet, by dispute
 * row: the disputed part of its top-up, the oldest first, together never more than a loss could take.
 */
export async function walletHolds(
  db: PrismaLike,
  organizationId: string,
  balancePaise: number,
): Promise<Map<string, number>> {
  const holds = new Map<string, number>();
  const open = await db.dispute.findMany({
    where: {
      organizationId,
      walletTopUpId: { not: null },
      ...BOOKING_FROZEN_DISPUTE_WHERE,
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: {
      id: true,
      amountPaise: true,
      walletTopUp: {
        select: { id: true, amountPaise: true, returnedPaise: true },
      },
    },
  });
  if (open.length === 0) return holds;
  let free = await takeablePaise(db, organizationId, balancePaise);
  const leftOf = new Map<string, number>();
  for (const { id, amountPaise, walletTopUp: topUp } of open) {
    if (!topUp) continue;
    const left =
      leftOf.get(topUp.id) ?? topUp.amountPaise - topUp.returnedPaise;
    const paise = Math.min(amountPaise, left, free);
    leftOf.set(topUp.id, left - paise);
    free -= paise;
    if (paise > 0) holds.set(id, paise);
  }
  return holds;
}

/** The total of {@link walletHolds}, for the page that says why it is held. */
export async function disputeHeldPaise(
  db: PrismaLike,
  organizationId: string,
  balancePaise: number,
): Promise<number> {
  const holds = await walletHolds(db, organizationId, balancePaise);
  return [...holds.values()].reduce((sum, paise) => sum + paise, 0);
}

/**
 * What a refund of the wallet to its cards leaves in it, each paisa once: {@link disputeHeldPaise}, practice money and
 * the credit staff granted (`grantedPaise`). Credit granted before the go-live moment is part of the practice money.
 */
export async function keptFromCardRefundPaise(
  db: PrismaLike,
  organizationId: string,
  balancePaise: number,
  grantedPaise: number,
): Promise<number> {
  const disputed = await disputeHeldPaise(db, organizationId, balancePaise);
  const reserve = await readWalletReserve(db, organizationId);
  return (
    disputed +
    (reserve ? reserve.practicePaise + reserve.grantedPaise : grantedPaise)
  );
}

/** What no debit may spend: {@link disputeHeldPaise}, and practice money from before the go-live moment. */
export async function heldForOpenDisputesPaise(
  db: PrismaLike,
  organizationId: string,
  balancePaise: number,
): Promise<number> {
  return (
    (await disputeHeldPaise(db, organizationId, balancePaise)) +
    (await practiceWalletPaise(db, organizationId))
  );
}

/** What each dispute on the organisation's own money holds of its wallet, and still leaves its wallet owing, for its pages. */
export async function readDisputeFigures(
  db: PrismaLike,
  organizationId: string,
): Promise<
  (dispute: { id: string; disputeId: string }) => {
    walletHeldPaise: number;
    walletOwedPaise: number;
  }
> {
  const account = await db.billingAccount.findUnique({
    where: { ownerOrgId: organizationId },
    select: { walletBalancePaise: true },
  });
  const holds = await walletHolds(
    db,
    organizationId,
    account?.walletBalancePaise ?? 0,
  );
  const { byDispute } = await readWalletDebt(db, organizationId);
  return ({ id, disputeId }) => ({
    walletHeldPaise: holds.get(id) ?? 0,
    walletOwedPaise: byDispute.get(disputeId) ?? 0,
  });
}

export interface DisputePause {
  /** What the wallet still owes for lost disputes. */
  walletPaise: number;
  /** Invoices due again because the bank took their payment back. */
  invoiceNumbers: string[];
  /** The bank decided a dispute and has not said how much it took. */
  awaitingAmount: boolean;
}

/**
 * Whether an invoice due again still owes money its bank took: it asks for more than our own refunds since the last
 * loss put back on it, less what each refund's credit note took off.
 */
async function owesBankLoss(
  db: PrismaLike,
  invoiceId: string,
  owedPaise: number,
): Promise<boolean> {
  const loss = await db.ledgerTransaction.findFirst({
    // Posted by `loseInvoicePayment`.
    where: { invoiceId, idempotencyKey: { startsWith: "invoice-chargeback:" } },
    orderBy: { postedAt: "desc" },
    select: { postedAt: true },
  });
  if (!loss) return false;
  const refunded = await db.ledgerEntry.aggregate({
    where: {
      direction: "CREDIT",
      transaction: {
        invoiceId,
        kind: "INVOICE_REFUND",
        postedAt: { gt: loss.postedAt },
      },
    },
    _sum: { amountPaise: true },
  });
  const noted = await db.creditNote.aggregate({
    where: {
      invoiceId,
      status: "ISSUED",
      gatewayRefundId: { not: null },
      createdAt: { gt: loss.postedAt },
    },
    _sum: { totalPaise: true, unreversedTaxPaise: true },
  });
  const putBackPaise =
    sumPaise(refunded._sum.amountPaise) -
    sumPaise(noted._sum.totalPaise) -
    sumPaise(noted._sum.unreversedTaxPaise);
  return owedPaise > putBackPaise;
}

/** Why new bookings on the organisation's money wait for a lost dispute; null when none does. */
export async function readDisputePause(
  db: PrismaLike,
  organizationId: string,
): Promise<DisputePause | null> {
  const org = await db.organization.findUnique({
    relationLoadStrategy: "join",
    where: { id: organizationId },
    select: {
      paymentDisputes: {
        where: {
          status: { in: SETTLED_AGAINST },
          OR: [
            { deductedAmountPaise: null },
            { walletTopUpId: { not: null }, deductedAmountPaise: { gt: 0 } },
          ],
        },
        select: { deductedAmountPaise: true },
      },
      invoices: {
        where: {
          status: { in: ["ISSUED", "OVERDUE"] },
          receipts: {
            some: {
              returnedPaise: { gt: 0 },
              disputes: {
                some: {
                  status: { in: SETTLED_AGAINST },
                  deductedAmountPaise: { gt: 0 },
                },
              },
            },
          },
        },
        orderBy: { dueDate: "asc" },
        select: { id: true, invoiceNumber: true, totalPaise: true },
      },
    },
  });
  if (!org) return null;
  const { paymentDisputes: decided } = org;
  // A payment we refunded can make an invoice due again too, and that pauses nothing.
  const owed = await outstandingPaiseByInvoice(db, org.invoices);
  const invoices: typeof org.invoices = [];
  for (const invoice of org.invoices) {
    if (await owesBankLoss(db, invoice.id, owed.get(invoice.id) ?? 0)) {
      invoices.push(invoice);
    }
  }
  const walletPaise = decided.some((d) => d.deductedAmountPaise !== null)
    ? (await readWalletDebt(db, organizationId)).disputePaise
    : 0;
  const awaitingAmount = decided.some((d) => d.deductedAmountPaise === null);
  if (walletPaise === 0 && invoices.length === 0 && !awaitingAmount) {
    return null;
  }
  return {
    walletPaise,
    invoiceNumbers: invoices.map((i) => i.invoiceNumber),
    awaitingAmount,
  };
}

/** What a member reads when their organisation's bookings wait for a lost dispute, whether or not its amount is known. */
export const DISPUTE_PAUSE_REFUSAL =
  "New bookings on your organisation’s account are paused because of a dispute with its bank. Ask your organisation admin, or book this session yourself.";

/**
 * Refuses a new booking on the organisation's money while a lost dispute pauses them. In a booking's Serializable
 * transaction, call it after `assertFundingSourceHeld`: a loss that commits meanwhile then makes one of them retry.
 */
export async function assertNoDisputePause(
  db: PrismaLike,
  organizationId: string,
): Promise<void> {
  if (!(await readDisputePause(db, organizationId))) return;
  throw Object.assign(new Error(DISPUTE_PAUSE_REFUSAL), {
    httpStatus: 403,
    code: "ORG_NOT_OPERATIONAL",
  });
}
