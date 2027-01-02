/**
 * Where an organisation's invoices stand: what each still owes, what credit it has left, and where that credit went.
 * Reads only, so a page can ask without loading what settles an invoice.
 */
import type { Prisma } from "@prisma/client";

import { istCalendarDay } from "@/lib/compliance/ist-period";
import { readGoLive } from "@/lib/payments/go-live";
import { INVOICED_FUNDING_SOURCES } from "@/lib/payments/org-funded";
import { sumPaise } from "@/lib/payments/utils/money";
import { storedCaptureTime } from "@/lib/payments/webhooks/capture-time";
import type { PrismaLike } from "@/lib/prisma";

/**
 * The one place that says where an invoice stands. Per invoice: its total, less issued credit notes, what is left of
 * its receipts and the credit it took from other invoices, plus its own credit that others used or a transfer sent
 * back. Above zero is still owed; below zero is credit nothing has used yet.
 */
async function readInvoiceBalances(
  db: PrismaLike,
  invoices: { id: string; totalPaise: number }[],
): Promise<Map<string, number>> {
  const balance = new Map(invoices.map((inv) => [inv.id, inv.totalPaise]));
  if (invoices.length === 0) return balance;
  const add = (invoiceId: string | null, paise: number) => {
    const now = invoiceId === null ? undefined : balance.get(invoiceId);
    if (invoiceId !== null && now !== undefined) {
      balance.set(invoiceId, now + paise);
    }
  };
  const ids = [...balance.keys()];
  // Aggregations bypass the money extension, hence sumPaise.
  const notes = await db.creditNote.groupBy({
    by: ["invoiceId"],
    where: { invoiceId: { in: ids }, status: "ISSUED" },
    _sum: { totalPaise: true },
  });
  for (const n of notes) add(n.invoiceId, -sumPaise(n._sum.totalPaise));
  // A gateway refund sent back the GST its commercial note could not reverse, so the invoice asks for none of it.
  const refundedGst = await db.creditNote.groupBy({
    by: ["invoiceId"],
    where: {
      invoiceId: { in: ids },
      status: "ISSUED",
      gatewayRefundId: { not: null },
    },
    _sum: { unreversedTaxPaise: true },
  });
  for (const n of refundedGst) {
    add(n.invoiceId, -sumPaise(n._sum.unreversedTaxPaise));
  }
  const receipts = await db.organizationInvoiceReceipt.groupBy({
    by: ["invoiceId"],
    where: { invoiceId: { in: ids } },
    _sum: { amountPaise: true, returnedPaise: true },
  });
  for (const { invoiceId, _sum } of receipts) {
    add(invoiceId, sumPaise(_sum.returnedPaise) - sumPaise(_sum.amountPaise));
  }
  const uses = await db.invoiceCreditUse.findMany({
    where: {
      releasedAt: null,
      OR: [{ targetInvoiceId: { in: ids } }, { sourceInvoiceId: { in: ids } }],
    },
    select: { targetInvoiceId: true, sourceInvoiceId: true, amountPaise: true },
  });
  for (const use of uses) {
    add(use.targetInvoiceId, -use.amountPaise);
    add(use.sourceInvoiceId, use.amountPaise);
  }
  return balance;
}

/** What each invoice still owes, never below zero. */
export async function outstandingPaiseByInvoice(
  db: PrismaLike,
  invoices: { id: string; totalPaise: number }[],
): Promise<Map<string, number>> {
  const balances = await readInvoiceBalances(db, invoices);
  return new Map([...balances].map(([id, paise]) => [id, Math.max(0, paise)]));
}

/** What `/pay` charges and what a capture must equal to settle the invoice. */
export async function invoiceOutstandingPaise(
  db: PrismaLike,
  invoiceId: string,
): Promise<number> {
  const invoice = await db.organizationInvoice.findUniqueOrThrow({
    where: { id: invoiceId },
    select: { id: true, totalPaise: true },
  });
  const owed = await outstandingPaiseByInvoice(db, [invoice]);
  return owed.get(invoiceId) ?? 0;
}

/**
 * Whether the gateway took this invoice payment after the go-live moment. The India day it was received on decides;
 * on the day of the moment only a later invoice or a stored signed event does, and without either it counts as before.
 */
async function takenAfterGoLive(
  db: Pick<PrismaLike, "webhookEvent">,
  receipt: {
    reference: string;
    receivedOn: Date;
    createdAt: Date;
    invoice: { createdAt: Date };
  },
  goLiveAt: Date,
): Promise<boolean> {
  if (receipt.createdAt < goLiveAt) return false;
  if (receipt.invoice.createdAt >= goLiveAt) return true;
  const goLiveDay = istCalendarDay(goLiveAt).getTime();
  const receivedDay = receipt.receivedOn.getTime();
  if (receivedDay !== goLiveDay) return receivedDay > goLiveDay;
  // The inbox files an `order.paid` under the payment it carries, so the payment's id finds both events.
  const signedAt = await storedCaptureTime(db, {
    orderId: null,
    gatewayPaymentId: receipt.reference,
    receivedSince: receipt.invoice.createdAt,
  });
  return signedAt !== undefined && signedAt >= goLiveAt;
}

/**
 * Whether real money has settled an invoice of the organisation and stayed, which is what its experts' held pay waits
 * for. One that its credit notes settled brought none; one that earlier credit paid rests on the money of that one.
 * A card payment from before the go-live moment is practice money; a bank transfer, which staff record, is always real.
 */
export async function hasPaidAnInvoice(
  db: Pick<PrismaLike, "organizationInvoiceReceipt" | "webhookEvent">,
  organizationId: string,
): Promise<boolean> {
  const receipts = await db.organizationInvoiceReceipt.findMany({
    where: { organizationId, invoice: { status: "PAID" } },
    select: {
      amountPaise: true,
      returnedPaise: true,
      method: true,
      reference: true,
      receivedOn: true,
      createdAt: true,
      invoice: { select: { createdAt: true } },
    },
  });
  const kept = receipts.filter((r) => r.amountPaise > r.returnedPaise);
  const goLive = readGoLive();
  if (goLive.state !== "set" || kept.some((r) => r.method !== "GATEWAY")) {
    return kept.length > 0;
  }
  for (const receipt of kept) {
    if (await takenAfterGoLive(db, receipt, goLive.at)) return true;
  }
  return false;
}

export interface CreditedSettlement {
  /** The money that came for the invoice and stayed. */
  receivedPaise: number;
  /** No money came and earlier credit did not cover it, so its credit notes settled it. */
  byCreditNote: boolean;
}

/** How each PAID invoice with a credit note was settled, so no page says "Paid" of one that no money came for. */
export async function readCreditedSettlements(
  db: PrismaLike,
  invoiceIds: string[],
): Promise<Map<string, CreditedSettlement>> {
  if (invoiceIds.length === 0) return new Map();
  const paid = await db.organizationInvoice.findMany({
    relationLoadStrategy: "join",
    where: {
      id: { in: invoiceIds },
      status: "PAID",
      creditNotes: { some: { status: "ISSUED" } },
    },
    select: {
      id: true,
      totalPaise: true,
      receipts: { select: { amountPaise: true, returnedPaise: true } },
      creditTaken: {
        where: { releasedAt: null },
        select: { amountPaise: true },
      },
    },
  });
  return new Map(
    paid.map(({ id, totalPaise, receipts, creditTaken }) => {
      const receivedPaise = receipts.reduce(
        (sum, r) => sum + r.amountPaise - r.returnedPaise,
        0,
      );
      const takenPaise = creditTaken.reduce((sum, u) => sum + u.amountPaise, 0);
      return [
        id,
        {
          receivedPaise,
          byCreditNote: receivedPaise === 0 && takenPaise < totalPaise,
        },
      ];
    }),
  );
}

export interface UnusedCredit {
  invoiceId: string;
  invoiceNumber: string;
  creditPaise: number;
}

/**
 * The organisation's unused credit, one part per credit note, the oldest note first. An invoice uses its own oldest
 * credit first, so what it has left is from its newest notes.
 */
export async function readUnusedCredits(
  db: PrismaLike,
  organizationId: string,
): Promise<UnusedCredit[]> {
  const notes = await db.creditNote.findMany({
    where: { organizationId, status: "ISSUED", invoiceId: { not: null } },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: {
      totalPaise: true,
      invoice: { select: { id: true, invoiceNumber: true, totalPaise: true } },
    },
  });
  const credited = notes.flatMap(({ totalPaise, invoice }) =>
    invoice ? [{ notePaise: totalPaise, invoice }] : [],
  );
  const left = await readInvoiceBalances(
    db,
    credited.map(({ invoice }) => invoice),
  );
  return credited
    .reverse()
    .flatMap(({ notePaise, invoice: { id, invoiceNumber } }) => {
      const creditPaise = Math.min(notePaise, -(left.get(id) ?? 0));
      if (creditPaise <= 0) return [];
      left.set(id, (left.get(id) ?? 0) + creditPaise);
      return [{ invoiceId: id, invoiceNumber, creditPaise }];
    })
    .reverse();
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

/** An organisation no next invoice will be made for: it is closed, or its account does not pay by invoice. */
export const NO_NEXT_INVOICE = {
  OR: [
    { status: "DEACTIVATED" },
    { deletedAt: { not: null } },
    { billingAccountId: null },
    { billingAccount: { fundingSource: { notIn: INVOICED_FUNDING_SOURCES } } },
  ],
} satisfies Prisma.OrganizationWhereInput;

/** What the organisation still owes on its issued invoices, the earliest due first. */
export async function readOpenInvoices(
  db: PrismaLike,
  organizationId: string,
): Promise<{ id: string; owedPaise: number }[]> {
  const open = await db.organizationInvoice.findMany({
    where: { organizationId, status: { in: ["ISSUED", "OVERDUE"] } },
    orderBy: [{ dueDate: "asc" }, { id: "asc" }],
    select: { id: true, totalPaise: true },
  });
  const owed = await outstandingPaiseByInvoice(db, open);
  return open.map(({ id }) => ({ id, owedPaise: owed.get(id) ?? 0 }));
}

/**
 * The credit staff send back to an organisation no next invoice will be made for: what is left once its credit has
 * paid the invoices it still owes.
 */
export async function readCreditToSend(
  db: PrismaLike,
  organizationId: string,
): Promise<{ creditPaise: number; owedPaise: number; toSendPaise: number }> {
  const creditPaise = await readUnusedCreditPaise(db, organizationId);
  const open = await readOpenInvoices(db, organizationId);
  const owedPaise = open.reduce((sum, inv) => sum + inv.owedPaise, 0);
  return {
    creditPaise,
    owedPaise,
    toSendPaise: Math.max(0, creditPaise - owedPaise),
  };
}

export interface CreditUse {
  invoiceId: string;
  invoiceNumber: string;
  amountPaise: number;
}

/** Credit of an invoice that staff sent back by bank transfer. */
export interface CreditSent {
  amountPaise: number;
  reference: string;
  /** The day staff sent it, `YYYY-MM-DD`. */
  sentOn: string;
}

export interface CreditOfInvoice {
  /** Earlier invoices' credit that paid part of it. */
  taken: CreditUse[];
  /** Its own credit that paid others. */
  given: CreditUse[];
  /** Its own credit that went back by bank transfer. */
  sent: CreditSent[];
}

/** For each invoice: the credit that paid part of it, and where its own credit went, oldest first. */
export async function readCreditUses(
  db: PrismaLike,
  invoiceIds: string[],
): Promise<(invoiceId: string) => CreditOfInvoice> {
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
            transferReference: true,
            transferredOn: true,
          },
        });
  // Two uses between the same two invoices read as one line.
  const perInvoice = (
    rows: [{ id: string; invoiceNumber: string }, number][],
  ): CreditUse[] => {
    const lines = new Map<string, CreditUse>();
    for (const [{ id, invoiceNumber }, paise] of rows) {
      const amountPaise = (lines.get(id)?.amountPaise ?? 0) + paise;
      lines.set(id, { invoiceId: id, invoiceNumber, amountPaise });
    }
    return [...lines.values()];
  };
  return (invoiceId) => {
    const own = uses.filter((u) => u.sourceInvoice.id === invoiceId);
    return {
      taken: perInvoice(
        uses
          .filter((u) => u.targetInvoice?.id === invoiceId)
          .map((u) => [u.sourceInvoice, u.amountPaise]),
      ),
      given: perInvoice(
        own.flatMap((u) =>
          u.targetInvoice ? [[u.targetInvoice, u.amountPaise]] : [],
        ),
      ),
      sent: own.flatMap(({ amountPaise, transferReference, transferredOn }) =>
        transferReference && transferredOn
          ? [
              {
                amountPaise,
                reference: transferReference,
                sentOn: transferredOn.toISOString().slice(0, 10),
              },
            ]
          : [],
      ),
    };
  };
}
