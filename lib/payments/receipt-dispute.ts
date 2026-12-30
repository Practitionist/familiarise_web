/**
 * A bank dispute on money that paid no single booking: an organisation's wallet top-up, its invoice payment, or a
 * capture held for refund. The webhook, the discovery walk, the poll and the operator's figure door all come here,
 * so one verdict settles the same way whichever arrives first. A loss is owed again by the organisation: the wallet
 * pays a lost top-up and only the rest is owed, an invoice's payment is due again. A loss never touches revenue, GST
 * or a credit note, because the bookings and the invoice stand.
 * See docs/finance/30-refunds-disputes/02-chargebacks.md.
 */
import { Prisma, type DisputeStatus } from "@prisma/client";

import prisma, { type PrismaLike, type Tx } from "@/lib/prisma";
import { withSerializableRetry } from "@/lib/db/serializable-retry";
import { AUDIT_ACTIONS } from "@/lib/enterprise/audit-actions";
import {
  DISPUTE_INACTIVE_FOR_GATING,
  TERMINAL_DISPUTE_STATUSES,
  decidedStamp,
  isLegalDisputeTransition,
  isTerminalDisputeChange,
  mapDisputeStatus,
  recordedDeductionPaise,
} from "@/lib/payments/dispute-status";
import { raiseTakenMoney } from "@/lib/payments/dispute-taken-twice";
import { gatewayCashAccount } from "@/lib/payments/ledger/gateway-account";
import {
  postLedgerTxn,
  type AccountRef,
  type Posting,
} from "@/lib/payments/ledger/post";
import { invoiceOutstandingPaise } from "@/lib/payments/billing/invoice-balance";
import { payReopenedWithCredit } from "@/lib/payments/billing/invoice-credit";
import {
  reopenInvoiceTx,
  type SettledOrgInvoice,
} from "@/lib/payments/billing/org-invoice-settlement";
import { requireGatewayCurrency } from "@/lib/payments/validation/currency-guards";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";
import { formatCurrencyAmount } from "@/utils/formatting";
import {
  attemptReceiptDisputeNotices,
  stageReceiptDisputeNotice,
  type ReceiptDisputeNotices,
} from "./receipt-dispute-notices";
import { lockOrgMoney, takeablePaise, walletHolds } from "./wallet-dispute";

/** The gateway's dispute as every reader reports it; amounts in paise. */
export interface GatewayDisputeReport {
  disputeId: string;
  status: string;
  phase: string | null;
  /** Null when the report carries none. */
  dueAt: Date | null;
  amountDeductedPaise: number | null;
  /** The gateway's evidence, stored over ours when the report carries it. */
  evidence?: Prisma.InputJsonValue;
}

/** What a caller does after the transaction: wait for the capture, or record a report nothing was done with. */
export interface ReceiptDisputeOutcome {
  /** Set when the receipt exists but is not booked yet: the event is retried. */
  deferReason: string | null;
  unadopted: {
    severity: "ERROR" | "WARN";
    dispute: {
      id: string;
      disputeId: string;
      paymentId: null;
      status: DisputeStatus;
    };
    incomingStatus: string;
    phase: string | null;
  } | null;
  /** True when the row took the reported status. */
  moved: boolean;
}

const UNCHANGED: ReceiptDisputeOutcome = {
  deferReason: null,
  unadopted: null,
  moved: false,
};

const RECEIPT_DISPUTE_SELECT = {
  id: true,
  disputeId: true,
  status: true,
  amountPaise: true,
  deductedAmountPaise: true,
  organizationId: true,
  organization: {
    select: {
      name: true,
      billingAccount: { select: { fundingSource: true } },
    },
  },
  walletTopUp: {
    select: {
      id: true,
      billingAccountId: true,
      amountPaise: true,
      returnedPaise: true,
    },
  },
  invoiceReceipt: {
    select: {
      id: true,
      invoiceId: true,
      amountPaise: true,
      returnedPaise: true,
      invoice: { select: { invoiceNumber: true } },
    },
  },
  parkedCapture: {
    select: {
      id: true,
      gatewayPaymentId: true,
      amountMinor: true,
      refundedMinor: true,
      takenBackMinor: true,
      status: true,
    },
  },
} as const satisfies Prisma.DisputeSelect;

const readReceiptDispute = (tx: Tx, disputeId: string) =>
  tx.dispute.findFirst({
    relationLoadStrategy: "join",
    where: { disputeId, paymentId: null },
    select: RECEIPT_DISPUTE_SELECT,
  });
export type ReceiptDispute = NonNullable<
  Awaited<ReturnType<typeof readReceiptDispute>>
>;

type DisputedReceipt = Pick<
  Prisma.DisputeUncheckedCreateInput,
  "walletTopUpId" | "invoiceReceiptId" | "parkedCaptureId" | "organizationId"
>;

/**
 * The receipt a captured gateway payment is booked as, read by the exact payment id: a held capture first, as its
 * refund does, then a top-up, then an invoice payment. "unbooked" is a top-up whose capture has not been credited
 * yet; null is a booking's payment, or one nobody holds.
 */
async function findDisputedReceipt(
  db: PrismaLike,
  gatewayPaymentId: string,
  currency: string | undefined,
): Promise<DisputedReceipt | "unbooked" | null> {
  const parked = await db.parkedCapture.findUnique({
    where: { gatewayPaymentId },
    select: { id: true, currency: true },
  });
  if (parked) {
    requireGatewayCurrency(currency, parked.currency);
    return { parkedCaptureId: parked.id };
  }
  const topUp = await db.walletTopUp.findUnique({
    where: { gatewayPaymentId },
    select: {
      id: true,
      status: true,
      billingAccount: { select: { ownerOrgId: true } },
    },
  });
  if (topUp) {
    return topUp.status === "CONFIRMED"
      ? {
          walletTopUpId: topUp.id,
          organizationId: topUp.billingAccount.ownerOrgId,
        }
      : "unbooked";
  }
  const receipt = await db.organizationInvoiceReceipt.findFirst({
    where: { reference: gatewayPaymentId, method: "GATEWAY" },
    select: { id: true, organizationId: true },
  });
  return receipt
    ? { invoiceReceiptId: receipt.id, organizationId: receipt.organizationId }
    : null;
}

/** The page's capture ids that an organisation's top-up, its invoice payment or a held capture is booked under. */
export async function heldReceiptCaptures(
  gatewayPaymentIds: string[],
): Promise<string[]> {
  if (gatewayPaymentIds.length === 0) return [];
  const where = { gatewayPaymentId: { in: gatewayPaymentIds } };
  const parked = await prisma.parkedCapture.findMany({
    where,
    select: { gatewayPaymentId: true },
  });
  const topUps = await prisma.walletTopUp.findMany({
    where,
    select: { gatewayPaymentId: true },
  });
  const receipts = await prisma.organizationInvoiceReceipt.findMany({
    where: { reference: { in: gatewayPaymentIds }, method: "GATEWAY" },
    select: { reference: true },
  });
  return [
    ...parked.map((p) => p.gatewayPaymentId),
    ...topUps.flatMap((t) => t.gatewayPaymentId ?? []),
    ...receipts.map((r) => r.reference),
  ];
}

const SERIALIZABLE_TX = {
  isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
  maxWait: 10_000,
  timeout: 15_000,
} as const;

/** Runs `work` in one Serializable transaction, then sends the notices its last attempt staged. */
async function settleThenNotify<T>(
  work: (tx: Tx, notices: ReceiptDisputeNotices) => Promise<T>,
): Promise<T> {
  let notices: ReceiptDisputeNotices = { bells: [], emails: [] };
  const result = await withSerializableRetry(() => {
    notices = { bells: [], emails: [] };
    return prisma.$transaction((tx) => work(tx, notices), SERIALIZABLE_TX);
  });
  await attemptReceiptDisputeNotices(notices);
  return result;
}

/**
 * Opens the case for a dispute on such a receipt, from when the wallet holds a disputed top-up's money, or settles it
 * at once when it is first seen decided. A repeat fills a missing figure and moves nothing. Null when the payment is
 * not one of these receipts.
 */
export async function recordReceiptDispute(
  report: GatewayDisputeReport & {
    gatewayPaymentId: string;
    amountPaise: number;
    currency: string | undefined;
    reason: string;
    isChargeRefundable: boolean;
  },
): Promise<ReceiptDisputeOutcome | null> {
  return settleThenNotify(async (tx, notices) => {
    const existing = await readReceiptDispute(tx, report.disputeId);
    if (existing) return adoptReport(tx, existing, report, notices, false);
    const receipt = await findDisputedReceipt(
      tx,
      report.gatewayPaymentId,
      report.currency,
    );
    if (receipt === null) return null;
    if (receipt === "unbooked") {
      return {
        ...UNCHANGED,
        deferReason: `dispute_before_receipt:${report.disputeId}`,
      };
    }
    const status = mapDisputeStatus(report.status) ?? "NEEDS_RESPONSE";
    await tx.dispute.create({
      data: {
        ...receipt,
        disputeId: report.disputeId,
        paymentGateway: "RAZORPAY",
        amountPaise: report.amountPaise,
        reason: report.reason,
        status,
        ...decidedStamp(status),
        deductedAmountPaise: recordedDeductionPaise(
          status,
          report.amountPaise,
          report.amountDeductedPaise,
        ),
        dueAt: report.dueAt,
        isChargeRefundable: report.isChargeRefundable,
      },
    });
    const dispute = await readReceiptDispute(tx, report.disputeId);
    if (!dispute) throw new Error(`Dispute ${report.disputeId} was not stored`);
    if (DISPUTE_INACTIVE_FOR_GATING.includes(status)) {
      await settleReceiptVerdictTx(
        tx,
        dispute,
        status,
        report.amountDeductedPaise,
        notices,
      );
    } else {
      const heldPaise = await placeHold(tx, dispute);
      await stageReceiptDisputeNotice(
        tx,
        dispute,
        { stage: "OPENED", heldPaise },
        notices,
      );
    }
    return { ...UNCHANGED, moved: true };
  });
}

/**
 * A later report on a dispute already recorded here. Null when the stored dispute is a booking's, or there is none.
 */
export async function updateReceiptDispute(
  report: GatewayDisputeReport,
): Promise<ReceiptDisputeOutcome | null> {
  return settleThenNotify(async (tx, notices) => {
    const dispute = await readReceiptDispute(tx, report.disputeId);
    return dispute ? adoptReport(tx, dispute, report, notices, true) : null;
  });
}

/** Moves the row by compare-and-set and settles a verdict in the same transaction; a repeat only fills a missing figure. */
async function adoptReport(
  tx: Tx,
  dispute: ReceiptDispute,
  report: GatewayDisputeReport,
  notices: ReceiptDisputeNotices,
  mayMove: boolean,
): Promise<ReceiptDisputeOutcome> {
  const next = mapDisputeStatus(report.status);
  const terminalChange = isTerminalDisputeChange(
    dispute.status,
    next,
    report.phase,
  );
  if (terminalChange || next === null) {
    return {
      ...UNCHANGED,
      unadopted: {
        severity: terminalChange ? "ERROR" : "WARN",
        dispute: {
          id: dispute.id,
          disputeId: dispute.disputeId,
          paymentId: null,
          status: dispute.status,
        },
        incomingStatus: report.status,
        phase: report.phase,
      },
    };
  }
  const facts = {
    ...(report.dueAt ? { dueAt: report.dueAt } : {}),
    ...(report.evidence === undefined ? {} : { evidence: report.evidence }),
  };
  if (next === dispute.status) {
    // Written even when nothing changed, so the poll takes the disputes it has not read lately first.
    if (mayMove) {
      await tx.dispute.updateMany({
        where: { id: dispute.id, status: dispute.status },
        data: { ...facts, updatedAt: new Date() },
      });
    }
    await fillReceiptFigureTx(tx, dispute, report.amountDeductedPaise, notices);
    return UNCHANGED;
  }
  if (!mayMove || !isLegalDisputeTransition(dispute.status, next)) {
    return UNCHANGED;
  }
  const moved = await tx.dispute.updateMany({
    where: { id: dispute.id, status: dispute.status },
    data: {
      status: next,
      ...decidedStamp(next),
      deductedAmountPaise: recordedDeductionPaise(
        next,
        dispute.amountPaise,
        report.amountDeductedPaise,
      ),
      ...facts,
    },
  });
  if (moved.count !== 1) return UNCHANGED;
  if (DISPUTE_INACTIVE_FOR_GATING.includes(next)) {
    await settleReceiptVerdictTx(
      tx,
      dispute,
      next,
      report.amountDeductedPaise,
      notices,
    );
  } else if (dispute.status === "WARNING_CLOSED") {
    // The closed warning had ended the hold; a real dispute starts it again.
    await placeHold(tx, dispute);
  }
  return { ...UNCHANGED, moved: true };
}

/** The figure a decided dispute was missing, stored once and settled on. False when there was none to fill. */
export async function fillReceiptFigureTx(
  tx: Tx,
  dispute: ReceiptDispute,
  reportedPaise: number | null,
  notices: ReceiptDisputeNotices,
): Promise<boolean> {
  if (
    !TERMINAL_DISPUTE_STATUSES.includes(dispute.status) ||
    dispute.deductedAmountPaise !== null
  ) {
    return false;
  }
  const figure = recordedDeductionPaise(
    dispute.status,
    dispute.amountPaise,
    reportedPaise,
  );
  if (figure === null) return false;
  const filled = await tx.dispute.updateMany({
    where: {
      id: dispute.id,
      status: dispute.status,
      deductedAmountPaise: null,
    },
    data: { deductedAmountPaise: figure },
  });
  if (filled.count !== 1) return false;
  await settleReceiptVerdictTx(
    tx,
    dispute,
    dispute.status,
    reportedPaise,
    notices,
  );
  return true;
}

/** An operator's figure for a decided dispute on such a receipt; null when the row is a booking's. */
export async function recordReceiptDeductionTx(
  tx: Tx,
  disputeRowId: string,
  figurePaise: number,
): Promise<{ filled: boolean; notices: ReceiptDisputeNotices } | null> {
  const row = await tx.dispute.findUnique({
    where: { id: disputeRowId },
    select: { disputeId: true },
  });
  const dispute = row && (await readReceiptDispute(tx, row.disputeId));
  if (!dispute) return null;
  const notices: ReceiptDisputeNotices = { bells: [], emails: [] };
  return {
    filled: await fillReceiptFigureTx(tx, dispute, figurePaise, notices),
    notices,
  };
}

/** Starts the hold under the wallet's row lock, so a booking being saved is counted first; answers what this dispute holds. */
async function placeHold(tx: Tx, dispute: ReceiptDispute): Promise<number> {
  const { walletTopUp, organizationId } = dispute;
  if (!walletTopUp || !organizationId) return 0;
  const balancePaise = await lockOrgMoney(tx, organizationId);
  const holds = await walletHolds(tx, organizationId, balancePaise);
  return holds.get(dispute.id) ?? 0;
}

/**
 * The money half of a verdict, in the transaction whose compare-and-set recorded it: a loss is booked once, up to what
 * is left of the receipt, and the rest is owed back by the gateway. With no figure yet nothing is booked.
 */
async function settleReceiptVerdictTx(
  tx: Tx,
  dispute: ReceiptDispute,
  verdict: DisputeStatus,
  reportedPaise: number | null,
  notices: ReceiptDisputeNotices,
): Promise<void> {
  const balancePaise = dispute.organizationId
    ? await lockOrgMoney(tx, dispute.organizationId)
    : 0;
  const figure = recordedDeductionPaise(
    verdict,
    dispute.amountPaise,
    reportedPaise,
  );
  if (figure === null || figure === 0) {
    await stageReceiptDisputeNotice(
      tx,
      dispute,
      { stage: figure === null ? "AMOUNT_UNKNOWN" : "KEPT" },
      notices,
    );
    return;
  }
  const lost = await bookLoss(tx, dispute, figure, balancePaise);
  const twicePaise = figure - lost.appliedPaise;
  if (twicePaise > 0) {
    await raiseTakenMoney(
      tx,
      dispute.id,
      twicePaise,
      `Dispute ${dispute.disputeId}: the bank took ${inr(figure)}, but only ${inr(lost.appliedPaise)} of ${receiptName(dispute)} was left after its refunds and earlier losses. Ask Razorpay to return the other ${inr(twicePaise)}, with proof of the earlier refund or loss.`,
      itemContext(dispute, twicePaise),
    );
  }
  const overPaise = (reportedPaise ?? 0) - dispute.amountPaise;
  if (overPaise > 0) {
    await raiseTakenMoney(
      tx,
      `${dispute.id}:over`,
      overPaise,
      `Dispute ${dispute.disputeId}: Razorpay deducted ${inr(reportedPaise ?? 0)} on a dispute for ${inr(dispute.amountPaise)}, ${inr(overPaise)} more than the dispute. Check it with Razorpay.`,
      itemContext(dispute, overPaise),
    );
  }
  if (lost.appliedPaise > 0) {
    await stageReceiptDisputeNotice(
      tx,
      dispute,
      { stage: "LOST", ...lost },
      notices,
    );
    notices.bells.push(...(lost.settled?.bells ?? []));
    notices.emails.push(...(lost.settled?.emails ?? []));
  }
}

const inr = (paise: number) => formatCurrencyAmount(paise, SETTLEMENT_CURRENCY);

const itemContext = (dispute: ReceiptDispute, takenTwicePaise: number) => ({
  disputeRowId: dispute.id,
  disputeId: dispute.disputeId,
  ...(dispute.organizationId ? { organizationId: dispute.organizationId } : {}),
  takenTwicePaise,
});

/** What the disputed money was, in an operator's sentence. */
function receiptName(dispute: ReceiptDispute): string {
  const of = dispute.organization ? ` from ${dispute.organization.name}` : "";
  if (dispute.walletTopUp) return `the wallet top-up${of}`;
  if (dispute.invoiceReceipt) {
    return `the payment for invoice ${dispute.invoiceReceipt.invoice.invoiceNumber}${of}`;
  }
  return "the held payment";
}

export interface BookedLoss {
  /** What of the loss the receipt could still bear. */
  appliedPaise: number;
  /** What left the wallet at once. */
  fromWalletPaise: number;
  /** What the organisation owes for it now: for an invoice, all that is left to pay on it. */
  owedPaise: number;
  /** Set when credit of other invoices paid the reopened invoice at once. */
  settled?: SettledOrgInvoice | null;
}

function bookLoss(
  tx: Tx,
  dispute: ReceiptDispute,
  figurePaise: number,
  balancePaise: number,
): Promise<BookedLoss> {
  const { walletTopUp, invoiceReceipt, parkedCapture, organizationId } =
    dispute;
  if (walletTopUp && organizationId) {
    return loseTopUp(tx, dispute, walletTopUp, {
      organizationId,
      figurePaise,
      balancePaise,
    });
  }
  if (invoiceReceipt && organizationId) {
    return loseInvoicePayment(
      tx,
      dispute,
      invoiceReceipt,
      organizationId,
      figurePaise,
    );
  }
  if (parkedCapture) {
    return loseParkedCapture(tx, dispute, parkedCapture, figurePaise);
  }
  throw new Error(`Dispute ${dispute.disputeId} names no receipt`);
}

/** Guards every running total a loss moves: a concurrent writer rolls the whole settlement back for its retry. */
function mustMoveOne(moved: { count: number }, what: string): void {
  if (moved.count !== 1) {
    throw new Error(`${what} moved while its dispute was being settled`);
  }
}

/**
 * `Dr WALLET (all it has but our credit) + Dr ORG_RECEIVABLE (the rest) / Cr GATEWAY_CLEARING` under
 * `chargeback:<dispute>`, a key the next top-up settles (`wallet-debt.ts`).
 */
async function loseTopUp(
  tx: Tx,
  dispute: ReceiptDispute,
  topUp: NonNullable<ReceiptDispute["walletTopUp"]>,
  loss: { organizationId: string; figurePaise: number; balancePaise: number },
): Promise<BookedLoss> {
  const { organizationId } = loss;
  const appliedPaise = Math.min(
    loss.figurePaise,
    topUp.amountPaise - topUp.returnedPaise,
  );
  const fromWalletPaise = Math.min(
    appliedPaise,
    await takeablePaise(tx, organizationId, loss.balancePaise),
  );
  const owedPaise = appliedPaise - fromWalletPaise;
  if (appliedPaise === 0) return { appliedPaise, fromWalletPaise, owedPaise };
  if (fromWalletPaise > 0) {
    mustMoveOne(
      await tx.billingAccount.updateMany({
        where: {
          id: topUp.billingAccountId,
          walletBalancePaise: { gte: fromWalletPaise },
        },
        data: { walletBalancePaise: { decrement: fromWalletPaise } },
      }),
      "The wallet balance",
    );
  }
  mustMoveOne(
    await tx.walletTopUp.updateMany({
      where: { id: topUp.id, returnedPaise: topUp.returnedPaise },
      data: { returnedPaise: topUp.returnedPaise + appliedPaise },
    }),
    "The top-up",
  );
  const debits: Posting[] = [
    {
      account: { kind: "WALLET", organizationId },
      direction: "DEBIT",
      amountPaise: fromWalletPaise,
    },
    {
      account: { kind: "ORG_RECEIVABLE", organizationId },
      direction: "DEBIT",
      amountPaise: owedPaise,
    },
  ];
  await postLoss(
    tx,
    `chargeback:${dispute.disputeId}`,
    debits.filter((d) => d.amountPaise > 0),
    { paise: appliedPaise, what: receiptName(dispute) },
  );
  await tx.orgAuditLog.create({
    data: {
      organizationId,
      actorOrgMembershipId: null,
      category: "WALLET",
      action: AUDIT_ACTIONS.WALLET.WALLET_TOPUP_TAKEN_BACK,
      description: `The bank took back ${inr(appliedPaise)} of a wallet top-up: ${inr(fromWalletPaise)} left the wallet and ${inr(owedPaise)} is owed`,
      details: {
        disputeId: dispute.disputeId,
        walletTopUpId: topUp.id,
        appliedPaise,
        fromWalletPaise,
        owedPaise,
      },
    },
  });
  return { appliedPaise, fromWalletPaise, owedPaise };
}

/** `Dr ORG_RECEIVABLE / Cr GATEWAY_CLEARING` under a key no top-up settles; the invoice itself collects it again. */
async function loseInvoicePayment(
  tx: Tx,
  dispute: ReceiptDispute,
  receipt: NonNullable<ReceiptDispute["invoiceReceipt"]>,
  organizationId: string,
  figurePaise: number,
): Promise<BookedLoss> {
  const appliedPaise = Math.min(
    figurePaise,
    receipt.amountPaise - receipt.returnedPaise,
  );
  if (appliedPaise === 0) {
    return { appliedPaise, fromWalletPaise: 0, owedPaise: 0 };
  }
  mustMoveOne(
    await tx.organizationInvoiceReceipt.updateMany({
      where: { id: receipt.id, returnedPaise: receipt.returnedPaise },
      data: { returnedPaise: receipt.returnedPaise + appliedPaise },
    }),
    "The invoice payment",
  );
  await postLoss(
    tx,
    `invoice-chargeback:${dispute.disputeId}`,
    [
      {
        account: { kind: "ORG_RECEIVABLE", organizationId },
        direction: "DEBIT",
        amountPaise: appliedPaise,
      },
    ],
    {
      paise: appliedPaise,
      what: receiptName(dispute),
      invoiceId: receipt.invoiceId,
    },
  );
  const { invoiceId } = receipt;
  const settled = (await reopenInvoiceTx(tx, invoiceId))
    ? await payReopenedWithCredit(tx, { organizationId, invoiceId })
    : null;
  const owedPaise = await invoiceOutstandingPaise(tx, invoiceId);
  await tx.orgAuditLog.create({
    data: {
      organizationId,
      actorOrgMembershipId: null,
      category: "INVOICE",
      action: AUDIT_ACTIONS.INVOICE.INVOICE_PAYMENT_TAKEN_BACK,
      description: `The bank took back ${inr(appliedPaise)} paid for invoice ${receipt.invoice.invoiceNumber}, ${owedPaise > 0 ? "so it is due again" : "and the organisation's credit covers it"}`,
      details: {
        disputeId: dispute.disputeId,
        invoiceId: receipt.invoiceId,
        invoiceReceiptId: receipt.id,
        appliedPaise,
        owedPaise,
      },
    },
  });
  return { appliedPaise, fromWalletPaise: 0, owedPaise, settled };
}

/** `Dr UNAPPLIED_RECEIPTS / Cr GATEWAY_CLEARING`: money we held for the payer went back to them through the bank. */
async function loseParkedCapture(
  tx: Tx,
  dispute: ReceiptDispute,
  capture: NonNullable<ReceiptDispute["parkedCapture"]>,
  figurePaise: number,
): Promise<BookedLoss> {
  const leftPaise =
    capture.amountMinor - capture.refundedMinor - capture.takenBackMinor;
  const appliedPaise = Math.min(figurePaise, leftPaise);
  const booked = { appliedPaise, fromWalletPaise: 0, owedPaise: 0 };
  if (appliedPaise === 0) return booked;
  mustMoveOne(
    await tx.parkedCapture.updateMany({
      where: {
        id: capture.id,
        status: capture.status,
        refundedMinor: capture.refundedMinor,
        takenBackMinor: capture.takenBackMinor,
      },
      data: {
        takenBackMinor: capture.takenBackMinor + appliedPaise,
        ...(appliedPaise === leftPaise
          ? {
              status: "REFUNDED",
              closedAt: new Date(),
              claimOpsActionId: null,
              claimAmountMinor: null,
              claimedAt: null,
            }
          : {}),
      },
    }),
    "The held payment",
  );
  await postLoss(
    tx,
    `unapplied-chargeback:${dispute.disputeId}`,
    [
      {
        account: { kind: "UNAPPLIED_RECEIPTS" } satisfies AccountRef,
        direction: "DEBIT",
        amountPaise: appliedPaise,
      },
    ],
    { paise: appliedPaise, what: receiptName(dispute) },
  );
  return booked;
}

/** One balanced loss journal, the gateway's side credited with all of it. */
async function postLoss(
  tx: Tx,
  idempotencyKey: string,
  debits: Posting[],
  loss: { paise: number; what: string; invoiceId?: string },
): Promise<void> {
  await postLedgerTxn(tx, {
    idempotencyKey,
    kind: "REFUND",
    invoiceId: loss.invoiceId ?? null,
    description: `The bank took back ${loss.what}`,
    postings: [
      ...debits,
      {
        account: gatewayCashAccount(),
        direction: "CREDIT",
        amountPaise: loss.paise,
      },
    ],
  });
}
