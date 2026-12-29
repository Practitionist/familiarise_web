/**
 * Where an organisation's invoices stand: what each still owes, what credit it has left, and which invoices that
 * credit paid. Reads only, so a page can ask without loading what settles an invoice.
 */
import { sumPaise } from "@/lib/payments/utils/money";
import type { PrismaLike } from "@/lib/prisma";

/**
 * The one place that says where an invoice stands. Per invoice: its total, less issued credit notes, what is left of
 * its receipts and the credit it took from other invoices, plus its own credit that others used. Above zero is still
 * owed; below zero is credit nothing has used yet.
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
  return (invoiceId) => ({
    taken: perInvoice(
      uses
        .filter((u) => u.targetInvoice.id === invoiceId)
        .map((u) => [u.sourceInvoice, u.amountPaise]),
    ),
    given: perInvoice(
      uses
        .filter((u) => u.sourceInvoice.id === invoiceId)
        .map((u) => [u.targetInvoice, u.amountPaise]),
    ),
  });
}
