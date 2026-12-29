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
} from "@/lib/payments/billing/invoice-issued-event";
import {
  invoiceOutstandingPaise,
  readInvoiceBalances,
  settleOrgInvoicePaid,
  type SettledOrgInvoice,
} from "@/lib/payments/billing/org-invoice-settlement";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";
import type { PrismaLike, Tx } from "@/lib/prisma";
import { formatCurrencyAmount } from "@/utils/formatting";

export interface UnusedCredit {
  invoiceId: string;
  invoiceNumber: string;
  creditPaise: number;
}

/** What each of the organisation's invoices has left as credit, the oldest credit note first. */
export async function readUnusedCredits(
  db: PrismaLike,
  organizationId: string,
): Promise<UnusedCredit[]> {
  const notes = await db.creditNote.findMany({
    where: { organizationId, status: "ISSUED", invoiceId: { not: null } },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: {
      invoice: { select: { id: true, invoiceNumber: true, totalPaise: true } },
    },
  });
  const credited = [
    ...new Map(
      notes.flatMap(({ invoice }) => (invoice ? [[invoice.id, invoice]] : [])),
    ).values(),
  ];
  const balances = await readInvoiceBalances(db, credited);
  return credited.flatMap(({ id, invoiceNumber }) => {
    const creditPaise = -(balances.get(id) ?? 0);
    return creditPaise > 0
      ? [{ invoiceId: id, invoiceNumber, creditPaise }]
      : [];
  });
}

/** What the organisation has to take off its next invoice. */
export const readUnusedCreditPaise = async (
  db: PrismaLike,
  organizationId: string,
): Promise<number> =>
  (await readUnusedCredits(db, organizationId)).reduce(
    (sum, credit) => sum + credit.creditPaise,
    0,
  );

export interface CreditUse {
  invoiceId: string;
  invoiceNumber: string;
  amountPaise: number;
}

/** For each invoice: the credit that paid part of it, and its own credit that paid others, oldest first. */
export async function readCreditUses(
  db: PrismaLike,
  invoiceIds: string[],
): Promise<(invoiceId: string) => { taken: CreditUse[]; given: CreditUse[] }> {
  const named = { select: { id: true, invoiceNumber: true } };
  const uses =
    invoiceIds.length === 0
      ? []
      : await db.invoiceCreditUse.findMany({
          where: {
            releasedAt: null,
            OR: [
              { targetInvoiceId: { in: invoiceIds } },
              { sourceInvoiceId: { in: invoiceIds } },
            ],
          },
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          select: {
            amountPaise: true,
            sourceInvoice: named,
            targetInvoice: named,
          },
        });
  const other = (
    invoice: { id: string; invoiceNumber: string },
    amountPaise: number,
  ): CreditUse => ({
    invoiceId: invoice.id,
    invoiceNumber: invoice.invoiceNumber,
    amountPaise,
  });
  return (invoiceId) => ({
    taken: uses
      .filter((u) => u.targetInvoice.id === invoiceId)
      .map((u) => other(u.sourceInvoice, u.amountPaise)),
    given: uses
      .filter((u) => u.sourceInvoice.id === invoiceId)
      .map((u) => other(u.targetInvoice, u.amountPaise)),
  });
}

/** What unused credit did for an invoice that has just become due. */
export interface InvoiceCreditTaken {
  creditPaise: number;
  toPayPaise: number;
  /** Set when nothing is left to pay, so the invoice is PAID already; its notices are attempted after commit. */
  settled: SettledOrgInvoice | null;
}

const inr = (paise: number) => formatCurrencyAmount(paise, SETTLEMENT_CURRENCY);

/** Uses the credit, oldest first, never past what the invoice asks. Answers what it used and what is left to pay. */
async function useUnusedCredit(
  tx: Tx,
  { organizationId, invoiceId }: { organizationId: string; invoiceId: string },
): Promise<Pick<InvoiceCreditTaken, "creditPaise" | "toPayPaise">> {
  const usable = async () =>
    (await readUnusedCredits(tx, organizationId)).filter(
      (credit) => credit.invoiceId !== invoiceId,
    );
  let toPayPaise = await invoiceOutstandingPaise(tx, invoiceId);
  if (toPayPaise === 0) return { creditPaise: 0, toPayPaise };
  const seen = await usable();
  if (seen.length === 0) return { creditPaise: 0, toPayPaise };

  // Two invoices issued at once wait here in one order, and the second reads what the first left.
  const held = new Set<string>();
  for (const id of seen.map((credit) => credit.invoiceId).sort()) {
    const { count } = await tx.organizationInvoice.updateMany({
      where: { id, organizationId },
      data: { updatedAt: new Date() },
    });
    if (count === 1) held.add(id);
  }
  const uses: CreditUse[] = [];
  for (const credit of await usable()) {
    if (!held.has(credit.invoiceId)) continue;
    const amountPaise = Math.min(credit.creditPaise, toPayPaise);
    if (amountPaise === 0) break;
    toPayPaise -= amountPaise;
    uses.push({ ...credit, amountPaise });
  }
  if (uses.length === 0) return { creditPaise: 0, toPayPaise };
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
  return { creditPaise, toPayPaise };
}

/** Settles the invoice unused credit has just paid in full, so no order, reminder or dunning follows. */
async function settleIfCovered(
  tx: Tx,
  invoiceId: string,
  { creditPaise, toPayPaise }: { creditPaise: number; toPayPaise: number },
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
      description: `Invoice ${settled.invoiceNumber} paid with credit from earlier invoices`,
      details: { invoiceId, creditPaise },
    },
  });
  return settled;
}

/** An invoice that is due again takes the credit that is unused by then. */
export async function payReopenedWithCredit(
  tx: Tx,
  invoice: { organizationId: string; invoiceId: string },
): Promise<InvoiceCreditTaken> {
  const used = await useUnusedCredit(tx, invoice);
  return {
    ...used,
    settled: await settleIfCovered(tx, invoice.invoiceId, used),
  };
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
  const used = await useUnusedCredit(tx, { organizationId, invoiceId });
  await dispatchInvoiceIssued(tx, organizationId, { ...facts, ...used });
  return { ...used, settled: await settleIfCovered(tx, invoiceId, used) };
}

/** The credit a voided invoice used is free for the next one. */
export async function releaseInvoiceCredit(
  tx: Tx,
  invoiceId: string,
): Promise<void> {
  await tx.invoiceCreditUse.updateMany({
    where: { targetInvoiceId: invoiceId, releasedAt: null },
    data: { releasedAt: new Date() },
  });
}

/**
 * A gateway refund can return the money behind credit a later invoice has already used. A paid invoice is never made
 * due again by a refund, so a person is told what went back twice.
 */
export async function warnCreditRefundedTwice(
  tx: Tx,
  invoice: { id: string; organizationId: string; invoiceNumber: string },
  refundId: string,
): Promise<void> {
  const { given } = (await readCreditUses(tx, [invoice.id]))(invoice.id);
  if (given.length === 0) return;
  const twicePaise = Math.min(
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
