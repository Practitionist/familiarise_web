/**
 * An organisation's unused credit pays its next invoice. Credit is what an invoice's credit notes and receipts leave
 * past its total; each use names the invoice it came from and the one it paid (`InvoiceCreditUse`). No journal moves:
 * ORG_RECEIVABLE is one account for the organisation, and the credit note already lowered it.
 */
import { newId } from "@/lib/ids/new-id";
import { AUDIT_ACTIONS } from "@/lib/enterprise/audit-actions";
import { recordSystemEventSafe } from "@/lib/enterprise/system-events";
import {
  dispatchInvoiceIssued,
  type InvoiceIssuedFacts,
  type IssueCredit,
} from "@/lib/payments/billing/invoice-issued-event";
import {
  type CreditUse,
  invoiceOutstandingPaise,
  readCreditUses,
  readUnusedCredits,
} from "@/lib/payments/billing/invoice-balance";
import {
  lockPayableInvoice,
  settleOrgInvoicePaid,
  type SettledOrgInvoice,
} from "@/lib/payments/billing/org-invoice-settlement";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";
import type { Tx } from "@/lib/prisma";
import { formatCurrencyAmount } from "@/utils/formatting";

/** What unused credit did for an invoice that has just become due. */
export interface InvoiceCreditTaken extends IssueCredit {
  /** Which invoices the credit came from. */
  taken: CreditUse[];
  /** Set when nothing is left to pay, so the invoice is PAID already; its notices are attempted after commit. */
  settled: SettledOrgInvoice | null;
}

const inr = (paise: number) => formatCurrencyAmount(paise, SETTLEMENT_CURRENCY);

/** Uses the credit, oldest first, never past what the invoice asks. Null when there is none to use. */
async function takeUnusedCredit(
  tx: Tx,
  { organizationId, invoiceId }: { organizationId: string; invoiceId: string },
): Promise<Omit<InvoiceCreditTaken, "settled"> | null> {
  const usable = async () =>
    (await readUnusedCredits(tx, organizationId)).filter(
      (credit) => credit.invoiceId !== invoiceId,
    );
  const seen = await usable();
  if (seen.length === 0) return null;

  // Two invoices issued at once wait here in one order, and the second reads what the first left.
  const held = new Set<string>();
  const inOrder = seen
    .map((credit) => credit.invoiceId)
    .sort((a, b) => a.localeCompare(b));
  for (const id of inOrder) {
    const { count } = await tx.organizationInvoice.updateMany({
      where: { id, organizationId },
      data: { updatedAt: new Date() },
    });
    if (count === 1) held.add(id);
  }
  const uses: CreditUse[] = [];
  let toPayPaise = await invoiceOutstandingPaise(tx, invoiceId);
  for (const credit of await usable()) {
    if (!held.has(credit.invoiceId)) continue;
    const amountPaise = Math.min(credit.creditPaise, toPayPaise);
    if (amountPaise === 0) break;
    toPayPaise -= amountPaise;
    const { invoiceId: sourceId, invoiceNumber } = credit;
    uses.push({ invoiceId: sourceId, invoiceNumber, amountPaise });
  }
  if (uses.length === 0) return null;
  await tx.invoiceCreditUse.createMany({
    data: uses.map((use) => ({
      id: newId(),
      organizationId,
      sourceInvoiceId: use.invoiceId,
      targetInvoiceId: invoiceId,
      amountPaise: use.amountPaise,
    })),
  });
  const { invoiceNumber } = await tx.organizationInvoice.findUniqueOrThrow({
    where: { id: invoiceId },
    select: { invoiceNumber: true },
  });
  const creditPaise = uses.reduce((sum, use) => sum + use.amountPaise, 0);
  await tx.orgAuditLog.create({
    data: {
      organizationId,
      actorOrgMembershipId: null,
      category: "INVOICE",
      action: AUDIT_ACTIONS.INVOICE.INVOICE_CREDIT_USED,
      description: `${inr(creditPaise)} of credit from ${uses.map((use) => use.invoiceNumber).join(", ")} used on invoice ${invoiceNumber}`,
      details: {
        invoiceId,
        creditPaise,
        toPayPaise,
        sources: uses.map(({ invoiceId: sourceInvoiceId, amountPaise }) => ({
          sourceInvoiceId,
          amountPaise,
        })),
      },
    },
  });
  return { creditPaise, toPayPaise, taken: uses };
}

/** Settles the invoice unused credit has just paid in full, so no order, reminder or dunning follows. */
async function settleIfCovered(
  tx: Tx,
  invoiceId: string,
  { creditPaise, toPayPaise }: IssueCredit,
): Promise<SettledOrgInvoice | null> {
  if (creditPaise === 0 || toPayPaise > 0) return null;
  const settled = await settleOrgInvoicePaid(tx, {
    invoiceId,
    paidAt: new Date(),
    providerPaymentId: null,
    paymentRef: `credit:${invoiceId}`,
  });
  if (!settled) throw new Error(`Invoice ${invoiceId} was covered but not due`);
  await tx.orgAuditLog.create({
    data: {
      organizationId: settled.organizationId,
      actorOrgMembershipId: null,
      category: "INVOICE",
      action: AUDIT_ACTIONS.INVOICE.INVOICE_PAID,
      description: `Invoice ${settled.invoiceNumber} paid with credit`,
      details: { invoiceId, creditPaise },
    },
  });
  return settled;
}

/** An invoice that is due again takes the credit that is unused by then. Answers the settlement when that pays it. */
export async function payReopenedWithCredit(
  tx: Tx,
  invoice: { organizationId: string; invoiceId: string },
): Promise<SettledOrgInvoice | null> {
  const used = await takeUnusedCredit(tx, invoice);
  return used && settleIfCovered(tx, invoice.invoiceId, used);
}

/**
 * The last step of every issue, in its own transaction, once the invoice's journal and charges are written: unused
 * credit pays what it can, `invoice.issued` goes out, and an invoice with nothing left to pay is settled.
 */
export async function completeInvoiceIssue(
  tx: Tx,
  organizationId: string,
  facts: InvoiceIssuedFacts,
): Promise<InvoiceCreditTaken> {
  const { invoiceId } = facts;
  const used = (await takeUnusedCredit(tx, { organizationId, invoiceId })) ?? {
    creditPaise: 0,
    toPayPaise: facts.totalPaise,
    taken: [],
  };
  await dispatchInvoiceIssued(tx, organizationId, { ...facts, ...used });
  return { ...used, settled: await settleIfCovered(tx, invoiceId, used) };
}

/**
 * The credit a voided invoice used is free again: for the next one, or for the invoice that lent it when that is due
 * again. Answers each of those this pays in full; their notices are attempted after commit.
 */
export async function releaseInvoiceCredit(
  tx: Tx,
  invoiceId: string,
): Promise<SettledOrgInvoice[]> {
  const { taken } = (await readCreditUses(tx, [invoiceId]))(invoiceId);
  await tx.invoiceCreditUse.updateMany({
    where: { targetInvoiceId: invoiceId, releasedAt: null },
    data: { releasedAt: new Date() },
  });
  const settled: SettledOrgInvoice[] = [];
  const inOrder = taken.toSorted((a, b) =>
    a.invoiceId.localeCompare(b.invoiceId),
  );
  for (const { invoiceId: lenderId, amountPaise } of inOrder) {
    if (!(await lockPayableInvoice(tx, lenderId))) continue;
    const toPayPaise = await invoiceOutstandingPaise(tx, lenderId);
    const paid = await settleIfCovered(tx, lenderId, {
      creditPaise: amountPaise,
      toPayPaise,
    });
    if (paid) settled.push(paid);
  }
  return settled;
}

/**
 * A gateway refund can return the money behind credit a later invoice has already used. A paid invoice is never made
 * due again by a refund, so a person is told what went back twice.
 */
export async function warnCreditRefundedTwice(
  tx: Tx,
  invoice: { id: string; organizationId: string; invoiceNumber: string },
  refund: { refundId: string; amountPaise: number },
): Promise<void> {
  const { refundId } = refund;
  const { given } = (await readCreditUses(tx, [invoice.id]))(invoice.id);
  if (given.length === 0) return;
  const twicePaise = Math.min(
    refund.amountPaise,
    await invoiceOutstandingPaise(tx, invoice.id),
    given.reduce((sum, use) => sum + use.amountPaise, 0),
  );
  if (twicePaise === 0) return;
  const paid = given.map((use) => use.invoiceNumber).join(", ");
  await recordSystemEventSafe({
    db: tx,
    organizationId: invoice.organizationId,
    category: "INVOICE",
    severity: "WARN",
    message: `INVOICE_CREDIT_REFUNDED_TWICE: refund ${refundId} of invoice ${invoice.invoiceNumber} returned ${inr(twicePaise)} that had already paid invoice ${paid} as credit; ask the organisation for it back`,
    context: { invoiceId: invoice.id, refundId, twicePaise },
  });
}
