/**
 * An organisation's unused credit pays its next invoice, and staff send back what no next invoice will use. Credit is
 * what an invoice's credit notes and receipts leave past its total; each use names the invoice it came from, and the
 * one it paid or the bank transfer (`InvoiceCreditUse`). Paying an invoice moves no journal: ORG_RECEIVABLE is one
 * account for the organisation, and the credit note already lowered it. A transfer raises it again, against CASH.
 */
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import { newId } from "@/lib/ids/new-id";
import { AUDIT_ACTIONS } from "@/lib/enterprise/audit-actions";
import {
  dispatchInvoiceIssued,
  type InvoiceIssuedFacts,
  type IssueCredit,
} from "@/lib/payments/billing/invoice-issued-event";
import {
  type CreditUse,
  invoiceOutstandingPaise,
  readCreditToSend,
  readCreditUses,
  readOpenInvoices,
  readUnusedCreditPaise,
  readUnusedCredits,
  type UnusedCredit,
} from "@/lib/payments/billing/invoice-balance";
import {
  lockPayableInvoice,
  settleOrgInvoicePaid,
  type SettledOrgInvoice,
} from "@/lib/payments/billing/org-invoice-settlement";
import { postLedgerTxn } from "@/lib/payments/ledger/post";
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

/** The organisation's unused credit, oldest first, each invoice it came from held until this transaction ends. */
async function holdUnusedCredits(
  tx: Tx,
  organizationId: string,
  exceptInvoiceId?: string,
): Promise<UnusedCredit[]> {
  const usable = async () =>
    (await readUnusedCredits(tx, organizationId)).filter(
      (credit) => credit.invoiceId !== exceptInvoiceId,
    );
  const seen = await usable();
  if (seen.length === 0) return [];
  // Whoever spends credit at the same moment waits here in one order, and reads what the first left.
  const held = new Set<string>();
  const inOrder = [...new Set(seen.map((credit) => credit.invoiceId))].sort(
    (a, b) => a.localeCompare(b),
  );
  for (const id of inOrder) {
    const { count } = await tx.organizationInvoice.updateMany({
      where: { id, organizationId },
      data: { updatedAt: new Date() },
    });
    if (count === 1) held.add(id);
  }
  return (await usable()).filter((credit) => held.has(credit.invoiceId));
}

/** What `paise` takes of each invoice's credit, the oldest first, in one use per invoice. */
function spendCredit(credits: UnusedCredit[], paise: number): CreditUse[] {
  const uses = new Map<string, CreditUse>();
  let left = paise;
  for (const { invoiceId, invoiceNumber, creditPaise } of credits) {
    const amountPaise = Math.min(creditPaise, left);
    if (amountPaise === 0) break;
    left -= amountPaise;
    uses.set(invoiceId, {
      invoiceId,
      invoiceNumber,
      amountPaise: amountPaise + (uses.get(invoiceId)?.amountPaise ?? 0),
    });
  }
  return [...uses.values()];
}

const totalOf = (uses: { amountPaise: number }[]) =>
  uses.reduce((sum, use) => sum + use.amountPaise, 0);

/** Uses the credit, oldest first, never past what the invoice asks. Null when there is none to use. */
async function takeUnusedCredit(
  tx: Tx,
  { organizationId, invoiceId }: { organizationId: string; invoiceId: string },
): Promise<Omit<InvoiceCreditTaken, "settled"> | null> {
  const credits = await holdUnusedCredits(tx, organizationId, invoiceId);
  if (credits.length === 0) return null;
  const askedPaise = await invoiceOutstandingPaise(tx, invoiceId);
  const uses = spendCredit(credits, askedPaise);
  if (uses.length === 0) return null;
  const creditPaise = totalOf(uses);
  const toPayPaise = askedPaise - creditPaise;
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
 * Unused credit pays the invoices the organisation still owes, the earliest due first: for one no next invoice will be
 * made for. Answers the invoices it paid in full, whose notices are attempted after commit.
 */
export async function payOpenInvoicesWithCredit(
  tx: Tx,
  organizationId: string,
): Promise<SettledOrgInvoice[]> {
  const settled: SettledOrgInvoice[] = [];
  if ((await readUnusedCreditPaise(tx, organizationId)) === 0) return settled;
  for (const { id: invoiceId } of await readOpenInvoices(tx, organizationId)) {
    if (!(await lockPayableInvoice(tx, invoiceId))) continue;
    const paid = await payReopenedWithCredit(tx, { organizationId, invoiceId });
    if (paid) settled.push(paid);
  }
  return settled;
}

/** One bank transfer per organisation and reference. */
const creditSentKey = (organizationId: string, reference: string) =>
  `invoice-credit-sent:${organizationId}:${reference}`;

export interface CreditTransferRecorded {
  status: "recorded" | "replayed";
  /** What is still left to send. */
  toSendPaise: number;
  /** The organisation's own invoices its credit paid first; their notices are attempted after commit. */
  settled: SettledOrgInvoice[];
}

/**
 * Staff's own transfer of credit no next invoice will use: `Dr ORG_RECEIVABLE / Cr CASH`, once per bank reference and
 * never above what is left after the organisation's own open invoices. The oldest credit goes first.
 */
export async function recordCreditSentTx(
  tx: Tx,
  sent: {
    organizationId: string;
    amountPaise: number;
    bankReference: string;
    sentOn: string;
    reason: string;
  },
): Promise<CreditTransferRecorded> {
  const { organizationId, amountPaise, sentOn } = sent;
  const reference = sent.bankReference.trim().toUpperCase();
  const known = await tx.invoiceCreditUse.findMany({
    where: { organizationId, transferReference: reference },
    select: { amountPaise: true },
  });
  if (known.length > 0) {
    if (totalOf(known) !== amountPaise) {
      throw new OpsRefusal(
        "REFERENCE_REUSED",
        "This bank reference is already recorded for a different amount.",
      );
    }
    const { toSendPaise } = await readCreditToSend(tx, organizationId);
    return { status: "replayed", toSendPaise, settled: [] };
  }
  const settled = await payOpenInvoicesWithCredit(tx, organizationId);
  const credits = await holdUnusedCredits(tx, organizationId);
  const leftPaise = credits.reduce((sum, c) => sum + c.creditPaise, 0);
  if (leftPaise === 0) {
    throw new OpsRefusal(
      "NOTHING_TO_SEND",
      "No credit is left to send. Someone may have recorded it already, or an invoice used it.",
    );
  }
  if (amountPaise > leftPaise) {
    throw new OpsRefusal(
      "EXCEEDS_CREDIT",
      `Only ${inr(leftPaise)} of credit is left to send. Refresh the list before you record this.`,
    );
  }
  const uses = spendCredit(credits, amountPaise);
  await tx.invoiceCreditUse.createMany({
    data: uses.map((use) => ({
      id: newId(),
      organizationId,
      sourceInvoiceId: use.invoiceId,
      transferReference: reference,
      transferredOn: new Date(`${sentOn}T00:00:00Z`),
      amountPaise: use.amountPaise,
    })),
  });
  await postLedgerTxn(tx, {
    idempotencyKey: creditSentKey(organizationId, reference),
    kind: "INVOICE_REFUND",
    description: `Credit from ${uses.map((use) => use.invoiceNumber).join(", ")} sent back by bank transfer ${reference} on ${sentOn}`,
    postings: [
      {
        account: { kind: "ORG_RECEIVABLE", organizationId },
        direction: "DEBIT",
        amountPaise,
      },
      { account: { kind: "CASH" }, direction: "CREDIT", amountPaise },
    ],
  });
  await tx.orgAuditLog.create({
    data: {
      organizationId,
      actorOrgMembershipId: null,
      category: "INVOICE",
      action: AUDIT_ACTIONS.INVOICE.INVOICE_CREDIT_SENT,
      description: `${inr(amountPaise)} of credit from ${uses.map((use) => use.invoiceNumber).join(", ")} sent back by bank transfer`,
      details: {
        amountPaise,
        bankReference: reference,
        sentOn,
        reason: sent.reason,
        sources: uses.map((use) => ({
          sourceInvoiceId: use.invoiceId,
          amountPaise: use.amountPaise,
        })),
      },
    },
  });
  return { status: "recorded", toSendPaise: leftPaise - amountPaise, settled };
}
