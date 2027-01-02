/**
 * What an organisation invoice still owes its bookings: whether a draft equals
 * what they accrued, and what an invoice that ends unowed (a cancelled draft, or
 * a void to re-bill) gives back.
 */
import type { ContractStatus, PaymentLegSource, Prisma } from "@prisma/client";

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

/** A contract whose licence is in force at `now`: active and in term. */
export function billableLicenceContractWhere(
  now: Date,
): Prisma.ContractWhereInput {
  return {
    status: "ACTIVE",
    OR: [{ effectiveTo: null }, { effectiveTo: { gt: now } }],
  };
}

/** What {@link licenceEnd} reads. */
export const LICENCE_END_SELECT = {
  endsAt: true,
  contract: { select: { status: true, effectiveTo: true } },
} satisfies Prisma.BillingSubscriptionSelect;

/** When a licence that is over at `now` ended: with its term, or earlier when its contract was ended by hand; else null. */
export function licenceEnd(
  sub: {
    endsAt: Date | null;
    contract: { status: ContractStatus; effectiveTo: Date | null };
  },
  now: Date,
): Date | null {
  const { status, effectiveTo } = sub.contract;
  // Ending a contract by hand stamps the licence and leaves the term as signed.
  const byHand =
    status === "TERMINATED" || status === "EXPIRED" ? sub.endsAt : null;
  const end =
    byHand && (!effectiveTo || byHand < effectiveTo) ? byHand : effectiveTo;
  return end && end <= now ? end : null;
}
