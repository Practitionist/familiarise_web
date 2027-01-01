/**
 * The one ISSUED/OVERDUE → PAID transition of an org invoice.
 * The gateway webhook and the admin bank-transfer door both settle through
 * `settleOrgInvoicePaid`, so the downstream of a paid invoice cannot drift.
 */
import { Prisma } from "@prisma/client";

import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import { istCalendarDay } from "@/lib/compliance/ist-period";
import { AUDIT_ACTIONS } from "@/lib/enterprise/audit-actions";
import { formatCurrencyAmount } from "@/utils/formatting";
import { dispatchWebhookEvent } from "@/lib/enterprise/outbound-webhooks/dispatch";
import { recordSystemEventSafe } from "@/lib/enterprise/system-events";
import { EMAIL_BUDGET_MS } from "@/lib/email/config";
import {
  MONEY_EMAIL_TYPES,
  stageOrgBillingEmail,
} from "@/lib/email/senders/money";
import {
  attemptStaged,
  type StagedRecipientEmail,
} from "@/lib/email/send-to-recipients";
import { billingNoticeUrl } from "@/lib/payments/billing/credit-notices";
import { attemptTrigger, type StagedTrigger } from "@/lib/novu";
import { notifyOrgInvoicePaid } from "@/lib/novu/org-workflows";
import {
  hasPaidAnInvoice,
  invoiceOutstandingPaise,
  outstandingPaiseByInvoice,
  readCreditUses,
} from "@/lib/payments/billing/invoice-balance";
import { isEndedTestInvoice } from "@/lib/payments/billing/test-documents";
import type { Tx } from "@/lib/prisma";
import { raiseTakenMoney } from "@/lib/payments/dispute-taken-twice";
import { gatewayCashAccount } from "@/lib/payments/ledger/gateway-account";
import { walletDebtRepaymentKey } from "@/lib/payments/ledger/wallet-debt";
import { postLedgerTxn } from "@/lib/payments/ledger/post";
import {
  hasUnappliedReceipt,
  postUnappliedInvoiceReceipt,
} from "@/lib/payments/ledger/unapplied-receipts";
import { sumPaise } from "@/lib/payments/utils/money";
import {
  captureInstant,
  captureStamp,
  type CaptureTimeEvidence,
} from "@/lib/payments/webhooks/capture-time";
import { unappliedCaptureKey } from "@/lib/payments/webhooks/unapplied-capture";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";

const PAYABLE_STATUSES = ["ISSUED", "OVERDUE"] as const;

/** Row-locks a payable invoice; false when it is no longer ISSUED or OVERDUE. */
export async function lockPayableInvoice(
  tx: Tx,
  invoiceId: string,
): Promise<boolean> {
  const locked = await tx.organizationInvoice.updateMany({
    where: { id: invoiceId, status: { in: [...PAYABLE_STATUSES] } },
    // A row lock must not erase the only reference to an unobserved capture.
    data: { updatedAt: new Date() },
  });
  return locked.count === 1;
}

export interface SettledOrgInvoice {
  organizationId: string;
  invoiceNumber: string;
  bells: StagedTrigger[];
  emails: StagedRecipientEmail[];
}

/**
 * ISSUED/OVERDUE → PAID with its downstream: the invoice.paid webhook, the
 * owners' bell and email (staged on `tx`), CHARGE_ORG overages → CHARGED and
 * the PENDING_TRUST release. Leaving OVERDUE lifts the dunning gate. Null when
 * another writer already moved the invoice.
 */
export async function settleOrgInvoicePaid(
  tx: Tx,
  args: {
    invoiceId: string;
    paidAt: Date;
    /** The gateway `pay_…` id, stamped on the invoice for its refunds. */
    providerPaymentId: string | null;
    /** What the invoice.paid webhook names as the payment. */
    paymentRef: string;
    /** Its credit notes took off the last of it, so no notice says that money arrived. */
    byCreditNote?: boolean;
  },
): Promise<SettledOrgInvoice | null> {
  const { invoiceId, paidAt, byCreditNote = false } = args;
  const claimed = await tx.organizationInvoice.updateMany({
    where: { id: invoiceId, status: { in: [...PAYABLE_STATUSES] } },
    data: {
      status: "PAID",
      paidAt,
      // The next GET …/pdf regenerates, so it no longer reads as unpaid.
      pdfStoragePath: null,
      pdfGeneratedAt: null,
      ...(args.providerPaymentId
        ? {
            providerPaymentId: args.providerPaymentId,
            providerPaymentOrderId: null,
          }
        : {}),
    },
  });
  if (claimed.count === 0) return null;

  const invoice = await tx.organizationInvoice.findUniqueOrThrow({
    where: { id: invoiceId },
    select: {
      id: true,
      invoiceNumber: true,
      totalPaise: true,
      organizationId: true,
      organization: { select: { name: true, status: true } },
    },
  });
  const organizationId = invoice.organizationId;
  const received = await tx.organizationInvoiceReceipt.aggregate({
    where: { invoiceId },
    _sum: { amountPaise: true, returnedPaise: true },
  });
  const receivedPaise =
    sumPaise(received._sum.amountPaise) - sumPaise(received._sum.returnedPaise);
  const { taken: creditTaken } = (await readCreditUses(tx, [invoiceId]))(
    invoiceId,
  );
  const credited = await tx.creditNote.aggregate({
    where: { invoiceId, status: "ISSUED" },
    _sum: { totalPaise: true },
  });

  await dispatchWebhookEvent({
    prisma: tx,
    organizationId,
    eventType: "invoice.paid",
    payload: {
      invoiceId,
      invoiceNumber: invoice.invoiceNumber,
      paidPaise: receivedPaise,
      creditPaise: creditTaken.reduce((sum, use) => sum + use.amountPaise, 0),
      creditNotePaise: sumPaise(credited._sum.totalPaise),
      currency: SETTLEMENT_CURRENCY,
      paymentId: args.paymentRef,
      settledAt: paidAt.toISOString(),
    },
  });

  const orgName = invoice.organization.name;
  const dashboardUrl = billingNoticeUrl(
    organizationId,
    invoice.organization.status,
    `/invoices/${invoiceId}`,
  );
  const bells =
    (await notifyOrgInvoicePaid(
      organizationId,
      {
        invoiceNumber: invoice.invoiceNumber,
        orgName,
        totalPaise: invoice.totalPaise,
        currency: SETTLEMENT_CURRENCY,
        paidAt: paidAt.toISOString(),
        ...(byCreditNote && { byCreditNote, receivedPaise }),
        dashboardUrl,
      },
      { tx, entityRef: `orgInvoice:${invoiceId}` },
    )) ?? [];
  const owners = await tx.orgMembership.findMany({
    where: { organizationId, status: "ACTIVE", role: "OWNER" },
    select: { userId: true },
  });
  const emails =
    owners.length > 0
      ? await stageOrgBillingEmail(tx, {
          recipientUserIds: owners.map((o) => o.userId),
          organizationId,
          orgName,
          kind: "INVOICE_PAID",
          amountPaise: invoice.totalPaise,
          receivedPaise,
          creditTaken,
          settledByCreditNote: byCreditNote,
          currency: SETTLEMENT_CURRENCY,
          invoiceId,
          invoiceNumber: invoice.invoiceNumber,
          dashboardUrl,
        })
      : [];

  await tx.overageEvent.updateMany({
    where: {
      overageBehavior: "CHARGE_ORG",
      chargeStatus: "ACCRUED",
      invoiceLineItem: { invoiceId },
    },
    data: { chargeStatus: "CHARGED" },
  });
  // Real money on any paid invoice releases the pay of everything not billed or already paid for. An invoice that
  // credit notes alone settled releases its own pay; one that practice money covered releases none.
  const realMoney = await hasPaidAnInvoice(tx, organizationId);
  const byNotesAlone = receivedPaise <= 0 && creditTaken.length === 0;
  const trustReleaseWhere = {
    payment: {
      organizationId,
      OR: [
        ...(realMoney || byNotesAlone
          ? [{ billableToOrgInvoiceId: invoiceId }]
          : []),
        ...(realMoney
          ? [
              { billableToOrgInvoiceId: null },
              { billableToOrgInvoice: { status: "PAID" as const } },
            ]
          : []),
      ],
    },
    status: "PENDING_TRUST" as const,
  };
  await tx.organizationEarnings.updateMany({
    where: trustReleaseWhere,
    data: { status: "PENDING" },
  });
  await tx.expertEarnings.updateMany({
    where: trustReleaseWhere,
    data: { status: "PENDING" },
  });

  return {
    organizationId,
    invoiceNumber: invoice.invoiceNumber,
    bells,
    emails,
  };
}

/**
 * Settles every unpaid invoice of the organisation whose credit notes leave nothing to pay. The last step of a
 * transaction that can credit an issued invoice, once its charges and journals are written. The outbox relays send
 * the notices.
 */
export async function settleCreditedInvoices(
  tx: Tx,
  organizationId: string | null,
): Promise<void> {
  if (!organizationId) return;
  const credited = await tx.organizationInvoice.findMany({
    where: {
      organizationId,
      status: { in: [...PAYABLE_STATUSES] },
      creditNotes: { some: { status: "ISSUED" } },
    },
    orderBy: { id: "asc" },
    select: { id: true, totalPaise: true },
  });
  const owed = await outstandingPaiseByInvoice(tx, credited);
  for (const { id: invoiceId } of credited) {
    // Read again once held: a payment or a bank's loss may have moved it meanwhile.
    if (
      owed.get(invoiceId) !== 0 ||
      !(await lockPayableInvoice(tx, invoiceId)) ||
      (await invoiceOutstandingPaise(tx, invoiceId)) > 0
    ) {
      continue;
    }
    const settled = await settleOrgInvoicePaid(tx, {
      invoiceId,
      paidAt: new Date(),
      providerPaymentId: null,
      paymentRef: `credit-note:${invoiceId}`,
      byCreditNote: true,
    });
    if (!settled)
      throw new Error(`Invoice ${invoiceId} left PAYABLE under lock`);
    await tx.orgAuditLog.create({
      data: {
        organizationId,
        actorOrgMembershipId: null,
        category: "INVOICE",
        action: AUDIT_ACTIONS.INVOICE.INVOICE_SETTLED_BY_CREDIT_NOTE,
        description: `Invoice ${settled.invoiceNumber} settled by credit note: nothing is left to pay`,
        details: { invoiceId },
      },
    });
  }
}

/** The same for the organisation a booking's payment names. */
export async function settleInvoicesCreditedFor(
  tx: Tx,
  paymentId: string,
): Promise<void> {
  const { organizationId } = await tx.payment.findUniqueOrThrow({
    where: { id: paymentId },
    select: { organizationId: true },
  });
  await settleCreditedInvoices(tx, organizationId);
}

/**
 * PAID → ISSUED: the bank took back a payment on a lost dispute, so the invoice
 * is due again under its own due date, and dunning starts from its first notice.
 * Its overage charges are owed with it; experts' pay already released stays
 * released. An invoice still owed for another reason keeps its state. Answers whether it is due again.
 */
export async function reopenInvoiceTx(
  tx: Tx,
  invoiceId: string,
): Promise<boolean> {
  // Held first, so an invoice issued now can't take credit this one is about to need.
  const held = await tx.organizationInvoice.updateMany({
    where: { id: invoiceId, status: "PAID" },
    data: { updatedAt: new Date() },
  });
  // Its own unused credit can cover what the bank took; then nothing is due.
  if (
    held.count === 0 ||
    (await invoiceOutstandingPaise(tx, invoiceId)) === 0
  ) {
    return false;
  }
  const reopened = await tx.organizationInvoice.updateMany({
    where: { id: invoiceId, status: "PAID" },
    data: {
      status: "ISSUED",
      paidAt: null,
      markedOverdueAt: null,
      dunningReminderCount: 0,
      lastDunningReminderAt: null,
      dunningSuspendedAt: null,
      // The next GET …/pdf regenerates, so it no longer reads as paid.
      pdfStoragePath: null,
      pdfGeneratedAt: null,
    },
  });
  if (reopened.count === 0) return false;
  await tx.overageEvent.updateMany({
    where: {
      overageBehavior: "CHARGE_ORG",
      chargeStatus: "CHARGED",
      invoiceLineItem: { invoiceId },
    },
    data: { chargeStatus: "ACCRUED" },
  });
  return true;
}

/** After commit: attempt the paid invoice's staged bell and owner email. */
export async function attemptSettledInvoiceNotices(
  settled: SettledOrgInvoice,
  budgetMs: number = EMAIL_BUDGET_MS.WEBHOOK,
): Promise<void> {
  await Promise.allSettled([
    ...settled.bells.map((bell) => attemptTrigger(bell)),
    attemptStaged(
      settled.emails,
      MONEY_EMAIL_TYPES.ORG_BILLING_RECEIPT,
      budgetMs,
    ),
  ]);
}

/**
 * Counts one booked gateway refund against the invoice payment it returned, up to what a lost dispute has left of it.
 * The rest was paid twice and is owed back by the gateway. Answers what the refund still books; a payment with no
 * receipt books all of it.
 */
export async function takeInvoiceRefundTx(
  tx: Tx,
  refund: { gatewayPaymentId: string; refundId: string; amountPaise: number },
): Promise<number> {
  const receipt = await tx.organizationInvoiceReceipt.findFirst({
    where: { reference: refund.gatewayPaymentId, method: "GATEWAY" },
    select: {
      id: true,
      invoiceId: true,
      amountPaise: true,
      returnedPaise: true,
    },
  });
  if (!receipt) return refund.amountPaise;
  const bookedPaise = Math.min(
    refund.amountPaise,
    receipt.amountPaise - receipt.returnedPaise,
  );
  if (bookedPaise > 0) {
    const counted = await tx.organizationInvoiceReceipt.updateMany({
      where: { id: receipt.id, returnedPaise: receipt.returnedPaise },
      data: { returnedPaise: receipt.returnedPaise + bookedPaise },
    });
    if (counted.count !== 1) {
      throw new Error(`Receipt ${receipt.id} moved while its refund booked`);
    }
  }
  const twicePaise = refund.amountPaise - bookedPaise;
  if (twicePaise > 0) {
    const twice = formatCurrencyAmount(twicePaise, SETTLEMENT_CURRENCY);
    await raiseTakenMoney(
      tx,
      refund.refundId,
      twicePaise,
      `${twice} of gateway refund ${refund.refundId} went out after the bank had already taken this invoice payment back, so the organisation has that ${twice} twice. Ask Razorpay to return it, with proof of the refund and of the dispute.`,
      {
        invoiceId: receipt.invoiceId,
        refundId: refund.refundId,
        takenTwicePaise: twicePaise,
      },
    );
  }
  return bookedPaise;
}

export type InvoiceCaptureOutcome =
  | { kind: "PAID"; settled: SettledOrgInvoice }
  | { kind: "ALREADY_APPLIED" }
  | {
      kind: "UNAPPLIED";
      reason:
        | "INVOICE_NOT_FOUND"
        | "INVOICE_NOT_PAYABLE"
        | "AMOUNT_MISMATCH"
        | "ALREADY_UNAPPLIED";
    };

/**
 * A gateway capture against an org invoice. It settles the invoice only when
 * it equals the outstanding amount; any other capture is parked in
 * UNAPPLIED_RECEIPTS with its ParkedCapture row and one finding, never auto-refunded.
 */
export async function applyOrgInvoiceCapture(
  tx: Tx,
  args: {
    invoiceId: string;
    gatewayPaymentId: string;
    /** The gateway order the capture was taken on; null when the caller holds none. */
    gatewayOrderId: string | null;
    capturedPaise: number;
    /** What the caller knows of when the gateway took the money; it dates the receipt. */
    captureTime: CaptureTimeEvidence;
    notesOrganizationId: string | null;
  },
): Promise<InvoiceCaptureOutcome> {
  const { invoiceId, gatewayPaymentId, gatewayOrderId, capturedPaise } = args;
  const invoice = await tx.organizationInvoice.findUnique({
    where: { id: invoiceId },
    select: {
      id: true,
      organizationId: true,
      status: true,
      providerPaymentId: true,
      createdAt: true,
    },
  });

  const park = async (
    reason: "INVOICE_NOT_FOUND" | "INVOICE_NOT_PAYABLE" | "AMOUNT_MISMATCH",
    detail: Record<string, unknown>,
  ): Promise<InvoiceCaptureOutcome> => {
    const parked = await postUnappliedInvoiceReceipt(tx, {
      gatewayPaymentId,
      invoiceId: invoice ? invoiceId : null,
      capturedPaise,
    });
    if (parked) {
      // The row is what the refund handler and the refund-to-source door resolve the capture by.
      await tx.parkedCapture.createMany({
        data: [
          {
            gatewayPaymentId,
            gatewayOrderId: gatewayOrderId || null,
            paymentId: null,
            reason: "INVOICE_UNSETTLED",
            currency: SETTLEMENT_CURRENCY,
            amountMinor: BigInt(capturedPaise),
          },
        ],
        skipDuplicates: true,
      });
      // Context keys match the booking park's finding, which the ParkedCapture backfill reads.
      await recordSystemEventSafe({
        db: tx,
        organizationId: invoice?.organizationId ?? args.notesOrganizationId,
        category: "INVOICE",
        severity: "ERROR",
        message: `ORG_INVOICE_CAPTURE_UNAPPLIED: ${capturedPaise}p captured as ${gatewayPaymentId} could not settle invoice ${invoiceId} (${reason}); parked in UNAPPLIED_RECEIPTS. Refund it to source from System health, Backlog.`,
        correlationId: unappliedCaptureKey(gatewayPaymentId),
        context: {
          invoiceId,
          gatewayPaymentId,
          orderId: gatewayOrderId ?? "",
          paymentId: null,
          amount: capturedPaise,
          currency: SETTLEMENT_CURRENCY,
          reason: "INVOICE_UNSETTLED",
          invoiceReason: reason,
          ...detail,
        },
      });
    }
    return { kind: "UNAPPLIED", reason };
  };

  if (!invoice) return park("INVOICE_NOT_FOUND", {});
  const organizationId = invoice.organizationId;
  const alreadyApplied = async (): Promise<boolean> => {
    const current = await tx.organizationInvoice.findUniqueOrThrow({
      where: { id: invoiceId },
      select: { providerPaymentId: true },
    });
    const receipt = await tx.organizationInvoiceReceipt.findUnique({
      where: {
        organizationId_reference: {
          organizationId,
          reference: gatewayPaymentId,
        },
      },
      select: { id: true },
    });
    return receipt !== null || current.providerPaymentId === gatewayPaymentId;
  };
  if (await alreadyApplied()) return { kind: "ALREADY_APPLIED" };
  // A parked capture belongs to operator recovery until its liability is released.
  if (await hasUnappliedReceipt(tx, gatewayPaymentId)) {
    return { kind: "UNAPPLIED", reason: "ALREADY_UNAPPLIED" };
  }
  // Lock without invalidating a current checkout when this capture cannot settle.
  const locked = await tx.organizationInvoice.updateMany({
    where: { id: invoiceId, status: { in: [...PAYABLE_STATUSES] } },
    data: { updatedAt: new Date() },
  });
  if (locked.count !== 1) {
    // A concurrent delivery of this capture may have settled it while we waited on the lock.
    if (await alreadyApplied()) return { kind: "ALREADY_APPLIED" };
    return park("INVOICE_NOT_PAYABLE", { status: invoice.status });
  }
  const outstandingPaise = await invoiceOutstandingPaise(tx, invoiceId);
  if (capturedPaise !== outstandingPaise) {
    return park("AMOUNT_MISMATCH", { outstandingPaise });
  }

  const paidAt = new Date();
  const capturedAt = await captureInstant(tx, {
    evidence: args.captureTime,
    orderId: gatewayOrderId,
    gatewayPaymentId,
    payableSince: invoice.createdAt,
  });
  // Also tells staff of a payment that may be from before the go-live moment and is not proven.
  const stampedAt = await captureStamp(tx, {
    evidence: args.captureTime,
    orderId: gatewayOrderId,
    gatewayPaymentId,
    payable: invoice,
    now: paidAt,
  });
  await tx.organizationInvoiceReceipt.create({
    data: {
      organizationId: invoice.organizationId,
      invoiceId,
      amountPaise: capturedPaise,
      method: "GATEWAY",
      reference: gatewayPaymentId,
      // The India day the gateway took the money, as UTC midnight for the DATE column;
      // without one, the settlement day, never after the go-live moment when it may be from before it.
      receivedOn: istCalendarDay(capturedAt ?? stampedAt),
    },
  });
  // An invoice paid again after a lost dispute has its first payment's journal already.
  const firstPayment = await tx.ledgerTransaction.findUnique({
    where: { idempotencyKey: `invoicepaid:${invoiceId}` },
    select: { id: true },
  });
  await postLedgerTxn(tx, {
    idempotencyKey: firstPayment
      ? `invoicepaid:${invoiceId}:${gatewayPaymentId}`
      : `invoicepaid:${invoiceId}`,
    kind: "INVOICE_PAID",
    invoiceId,
    postings: [
      {
        account: gatewayCashAccount(),
        direction: "DEBIT",
        amountPaise: capturedPaise,
      },
      {
        account: {
          kind: "ORG_RECEIVABLE",
          organizationId: invoice.organizationId,
        },
        direction: "CREDIT",
        amountPaise: capturedPaise,
      },
    ],
  });
  const settled = await settleOrgInvoicePaid(tx, {
    invoiceId,
    paidAt,
    providerPaymentId: gatewayPaymentId,
    paymentRef: gatewayPaymentId,
  });
  if (!settled) throw new Error(`Invoice ${invoiceId} left PAYABLE under lock`);
  return { kind: "PAID", settled };
}

export interface RecordedBankTransfer {
  receiptId: string;
  invoiceNumber: string;
  amountPaise: number;
  outstandingAfterPaise: number;
  settled: SettledOrgInvoice | null;
}

/**
 * Record a bank transfer against an ISSUED/OVERDUE invoice: one receipt row,
 * `Dr CASH / Cr ORG_RECEIVABLE`, and PAID once the outstanding reaches zero.
 * A part-payment leaves the invoice ISSUED or OVERDUE.
 */
export async function recordBankTransferReceipt(
  tx: Tx,
  args: {
    organizationId: string;
    invoiceId: string;
    utr: string;
    amountPaise: number;
    receivedOn: Date;
    recordedById: string;
    actorOrgMembershipId: string;
  },
): Promise<RecordedBankTransfer> {
  const { organizationId, invoiceId, utr, amountPaise } = args;
  const invoice = await tx.organizationInvoice.findFirst({
    where: { id: invoiceId, organizationId },
    select: { id: true, status: true, invoiceNumber: true, issuedAt: true },
  });
  if (!invoice) {
    throw new OpsRefusal(
      "INVOICE_NOT_FOUND",
      "No such invoice for this organisation.",
      404,
    );
  }
  if (invoice.status === "PAID" || invoice.status === "REFUNDED") {
    throw new OpsRefusal(
      "INVOICE_ALREADY_PAID",
      "Nothing is left to pay on this invoice.",
    );
  }
  if (isEndedTestInvoice(invoice)) {
    throw new OpsRefusal(
      "INVOICE_IS_A_TEST",
      "This is a test invoice from before we took real payments. Send the transfer back.",
    );
  }
  const duplicate = await tx.organizationInvoiceReceipt.findUnique({
    where: { organizationId_reference: { organizationId, reference: utr } },
    select: { invoiceId: true },
  });
  // A transfer staff recorded for a lost top-up is spent as well.
  const paidDebt = await tx.ledgerTransaction.findUnique({
    where: { idempotencyKey: walletDebtRepaymentKey(utr) },
    select: { id: true },
  });
  if (duplicate || paidDebt) {
    throw new OpsRefusal(
      "RECEIPT_DUPLICATE_UTR",
      "This UTR is already recorded for this organisation.",
    );
  }
  if (!(await lockPayableInvoice(tx, invoiceId))) {
    throw new OpsRefusal(
      "INVOICE_NOT_PAYABLE",
      `Only an issued or overdue invoice takes a payment; this one is ${invoice.status}.`,
    );
  }
  const outstandingPaise = await invoiceOutstandingPaise(tx, invoiceId);
  if (amountPaise > outstandingPaise) {
    throw new OpsRefusal(
      "RECEIPT_EXCEEDS_OUTSTANDING",
      `The invoice has ${outstandingPaise} paise outstanding; record at most that.`,
    );
  }

  let receiptId: string;
  try {
    receiptId = (
      await tx.organizationInvoiceReceipt.create({
        data: {
          organizationId,
          invoiceId,
          amountPaise,
          method: "BANK_TRANSFER",
          reference: utr,
          receivedOn: args.receivedOn,
          recordedById: args.recordedById,
        },
        select: { id: true },
      })
    ).id;
  } catch (err) {
    if (
      err instanceof Prisma.PrismaClientKnownRequestError &&
      err.code === "P2002"
    ) {
      throw new OpsRefusal(
        "RECEIPT_DUPLICATE_UTR",
        "This UTR is already recorded for this organisation.",
      );
    }
    throw err;
  }
  await postLedgerTxn(tx, {
    idempotencyKey: `invoicereceipt:${receiptId}`,
    kind: "INVOICE_PAID",
    invoiceId,
    description: "Bank transfer received against an org invoice",
    postings: [
      { account: { kind: "CASH" }, direction: "DEBIT", amountPaise },
      {
        account: { kind: "ORG_RECEIVABLE", organizationId },
        direction: "CREDIT",
        amountPaise,
      },
    ],
  });
  await tx.orgAuditLog.create({
    data: {
      organizationId,
      actorOrgMembershipId: args.actorOrgMembershipId,
      category: "INVOICE",
      action: AUDIT_ACTIONS.INVOICE.INVOICE_RECEIPT_RECORDED,
      description: `Bank transfer ${utr} of ${formatCurrencyAmount(amountPaise, "INR")} recorded against invoice ${invoice.invoiceNumber}`,
      details: { invoiceId, receiptId, utr, amountPaise },
    },
  });

  const outstandingAfterPaise = outstandingPaise - amountPaise;
  const settled =
    outstandingAfterPaise === 0
      ? await settleOrgInvoicePaid(tx, {
          invoiceId,
          paidAt: new Date(),
          providerPaymentId: null,
          paymentRef: utr,
        })
      : null;
  if (settled) {
    await tx.orgAuditLog.create({
      data: {
        organizationId,
        actorOrgMembershipId: args.actorOrgMembershipId,
        category: "INVOICE",
        action: AUDIT_ACTIONS.INVOICE.INVOICE_PAID,
        description: `Invoice ${invoice.invoiceNumber} paid by bank transfer`,
        details: { invoiceId, receiptId, utr },
      },
    });
  }
  return {
    receiptId,
    invoiceNumber: invoice.invoiceNumber,
    amountPaise,
    outstandingAfterPaise,
    settled,
  };
}
