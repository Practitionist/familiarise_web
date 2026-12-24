/**
 * What an organisation invoice still owes its bookings: whether a draft equals
 * what they accrued, and what an invoice that ends unowed (a cancelled draft, or
 * a void to re-bill) gives back.
 */
import type { PaymentLegSource, Prisma } from "@prisma/client";

import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import type { Tx } from "@/lib/prisma";
import { sumPaise } from "@/lib/payments/utils/money";
import { carveAccrualLeg } from "./overage-base-carve";
import { transitionOverage } from "./overage-transitions";

/** The legs an organisation's invoice bills, with the reversals that net them down. */
export const INVOICE_ACCRUAL_SOURCES: PaymentLegSource[] = [
  "INVOICE_ACCRUAL",
  "OVERAGE_INVOICE_ACCRUAL",
  "INVOICE_ACCRUAL_REVERSAL",
  "OVERAGE_INVOICE_ACCRUAL_REVERSAL",
];

/** Refuses a draft one of whose lines no longer equals what its booking accrued, as after a refund. */
export async function assertDraftEqualsBookings(
  tx: Pick<Tx, "invoiceLineItem">,
  invoiceId: string,
): Promise<void> {
  const lines = await tx.invoiceLineItem.findMany({
    where: { invoiceId, paymentId: { not: null } },
    select: {
      quantity: true,
      unitPricePaise: true,
      taxPaise: true,
      payment: {
        select: {
          legs: {
            where: { source: { in: INVOICE_ACCRUAL_SOURCES } },
            select: { amountPaise: true },
          },
        },
      },
    },
  });
  const changed = lines.some((line) => {
    const billed = line.quantity * line.unitPricePaise + (line.taxPaise ?? 0);
    const accrued = line.payment?.legs.reduce((s, l) => s + l.amountPaise, 0);
    return billed !== accrued;
  });
  if (changed) {
    throw new OpsRefusal(
      "INVOICE_BOOKINGS_CHANGED",
      "A booking on this draft has been refunded or adjusted since it was drafted. Cancel the draft and generate the invoice again.",
    );
  }
}

type ReleaseTx = Pick<
  Tx,
  "payment" | "paymentLeg" | "overageEvent" | "creditNote"
>;

/**
 * Takes off each booking's accrual the overage bases members paid after the
 * invoice was issued, which only its credit notes recorded. A booking already
 * off the invoice is left alone, and none goes below what it still accrues.
 */
async function carveMemberPaidBases(
  tx: ReleaseTx,
  invoiceId: string,
): Promise<void> {
  const notes = await tx.creditNote.findMany({
    where: { invoiceId, overageEventId: { not: null } },
    select: {
      totalPaise: true,
      overageEvent: {
        select: { payment: { select: { parentPaymentId: true } } },
      },
    },
  });
  for (const note of notes) {
    const bookingId = note.overageEvent?.payment?.parentPaymentId;
    if (!bookingId) continue;
    const accrued = await tx.paymentLeg.aggregate({
      where: {
        paymentId: bookingId,
        source: { in: INVOICE_ACCRUAL_SOURCES },
      },
      _sum: { amountPaise: true },
    });
    const paise = Math.min(note.totalPaise, sumPaise(accrued._sum.amountPaise));
    if (paise <= 0) continue;
    const cut = await tx.payment.updateMany({
      where: { id: bookingId, billableToOrgInvoiceId: invoiceId },
      data: { amountPaise: { decrement: paise } },
    });
    if (cut.count > 0) await carveAccrualLeg(tx, bookingId, paise);
  }
}

/** Run in the transaction that ends the invoice; returns the bookings sent back to the next rollup. */
export async function releaseInvoiceBookings(
  tx: ReleaseTx,
  invoiceId: string,
): Promise<number> {
  await carveMemberPaidBases(tx, invoiceId);
  const released = await tx.payment.updateMany({
    where: { billableToOrgInvoiceId: invoiceId },
    data: { billableToOrgInvoiceId: null },
  });
  await transitionOverage(
    tx,
    { overageBehavior: "CHARGE_ORG", invoiceLineItem: { invoiceId } },
    "PENDING",
    { invoiceLineItemId: null, settledAt: null },
    { fromIn: ["ACCRUED"] },
  );
  return released.count;
}

/** A contract the licence renewal job still bills at `now`: active and in term. */
export function billableLicenceContractWhere(
  now: Date,
): Prisma.ContractWhereInput {
  return {
    status: "ACTIVE",
    OR: [{ effectiveTo: null }, { effectiveTo: { gt: now } }],
  };
}

/**
 * Returns a cancelled licence draft's period to the renewal job, which bills it
 * again. False when a later period has started, or the contract that billed it was
 * replaced or has ended, so the job would never bill this period again.
 */
export async function releaseLicencePeriod(
  tx: Pick<Tx, "billingSubscription">,
  invoice: {
    contractId: string | null;
    billingCycleStart: Date | null;
    billingCycleEnd: Date | null;
  },
  now: Date,
): Promise<boolean> {
  const { contractId, billingCycleStart, billingCycleEnd } = invoice;
  if (!billingCycleStart || !billingCycleEnd) return true;
  if (!contractId) return false;
  const returned = await tx.billingSubscription.updateMany({
    where: {
      contractId,
      currentCycleStart: billingCycleEnd,
      contract: billableLicenceContractWhere(now),
    },
    data: {
      currentCycleStart: billingCycleStart,
      currentCycleEnd: billingCycleEnd,
      nextInvoiceAt: billingCycleEnd,
    },
  });
  return returned.count === 1;
}
