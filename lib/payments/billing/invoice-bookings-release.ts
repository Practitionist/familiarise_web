/**
 * Returns an invoice's bookings to the next rollup: the mirror of what
 * `rollupOrgInvoiceAccruals` stamps on them. Used when an invoice that billed
 * them ends without being owed: a cancelled draft, or a void to re-bill.
 */
import type { Tx } from "@/lib/prisma";
import { transitionOverage } from "./overage-transitions";

/** Run in the transaction that ends the invoice; returns the bookings released. */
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
