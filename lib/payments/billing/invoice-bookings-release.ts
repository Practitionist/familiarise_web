/**
 * What an organisation invoice still owes its bookings: whether a draft equals
 * what they accrued, and what an invoice that ends unowed (a cancelled draft, or
 * a void to re-bill) gives back.
 */
import type { PaymentLegSource } from "@prisma/client";

import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import type { Tx } from "@/lib/prisma";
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

/** Run in the transaction that ends the invoice; returns the bookings sent back to the next rollup. */
export async function releaseInvoiceBookings(
  tx: Pick<Tx, "payment" | "overageEvent">,
  invoiceId: string,
): Promise<number> {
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

/**
 * Returns a cancelled licence draft's period to the renewal job, which bills it
 * again. False when a later period has started or the contract that billed it was
 * replaced, so this one can't be billed again on its own terms.
 */
export async function releaseLicencePeriod(
  tx: Pick<Tx, "billingSubscription">,
  invoice: {
    contractId: string | null;
    billingCycleStart: Date | null;
    billingCycleEnd: Date | null;
  },
): Promise<boolean> {
  const { contractId, billingCycleStart, billingCycleEnd } = invoice;
  if (!billingCycleStart || !billingCycleEnd) return true;
  if (!contractId) return false;
  const returned = await tx.billingSubscription.updateMany({
    where: { contractId, currentCycleStart: billingCycleEnd },
    data: {
      currentCycleStart: billingCycleStart,
      currentCycleEnd: billingCycleEnd,
      nextInvoiceAt: billingCycleEnd,
    },
  });
  return returned.count === 1;
}
