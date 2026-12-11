/**
 * The one purchase-order draw-down: a CAS decrement of `remainingAmountPaise`
 * that holds only while the PO is ACTIVE, unexpired, in the invoice's currency,
 * and still covers the invoice total. Shared by the manual invoice route and the rollup.
 * A credit note returns its share of the draw (`restorePurchaseOrderForCredit`);
 * a cancelled DRAFT returns all of it in the invoice PATCH route.
 */

import type { Currency, Prisma } from "@prisma/client";
import type { Tx } from "@/lib/prisma";
import { istCalendarDay } from "@/lib/compliance/ist-period";

/** A PO with no `validUntil`, or one whose IST calendar day has not yet ended. */
export const unexpiredPurchaseOrder = (now: Date) =>
  ({
    OR: [{ validUntil: null }, { validUntil: { gte: istCalendarDay(now) } }],
  }) satisfies Prisma.PurchaseOrderWhereInput;

export async function drawPurchaseOrder(
  tx: Tx,
  input: {
    purchaseOrderId: string;
    organizationId: string;
    currency: Currency;
    amountPaise: number;
    now: Date;
  },
): Promise<boolean> {
  const claim = await tx.purchaseOrder.updateMany({
    where: {
      id: input.purchaseOrderId,
      organizationId: input.organizationId,
      status: "ACTIVE",
      currency: input.currency,
      remainingAmountPaise: { gte: input.amountPaise },
      ...unexpiredPurchaseOrder(input.now),
    },
    data: { remainingAmountPaise: { decrement: input.amountPaise } },
  });
  return claim.count === 1;
}

/** Draws the oldest unexpired ACTIVE PO that covers the amount; null when none does. */
export async function drawCoveringPurchaseOrder(
  tx: Tx,
  input: {
    organizationId: string;
    currency: Currency;
    amountPaise: number;
    now: Date;
  },
): Promise<string | null> {
  const candidates = await tx.purchaseOrder.findMany({
    where: {
      organizationId: input.organizationId,
      status: "ACTIVE",
      currency: input.currency,
      remainingAmountPaise: { gte: input.amountPaise },
      ...unexpiredPurchaseOrder(input.now),
    },
    orderBy: { poDate: "asc" },
    select: { id: true },
  });
  for (const po of candidates) {
    if (await drawPurchaseOrder(tx, { ...input, purchaseOrderId: po.id })) {
      return po.id;
    }
  }
  return null;
}

/**
 * Return the share of a PO draw a credit note frees: what it took off the
 * invoice, the tax it left unreversed included. Capped at what the PO has
 * spent, so `purchase_order_amounts_coherent` holds.
 */
export async function restorePurchaseOrderForCredit(
  tx: Tx,
  input: {
    invoice: { purchaseOrderId: string | null; totalPaise: number };
    freedPaise: number;
  },
): Promise<number> {
  const { invoice, freedPaise } = input;
  if (!invoice.purchaseOrderId) return 0;
  const want = Math.min(freedPaise, invoice.totalPaise);
  if (want <= 0) return 0;
  // CAS on the balance read, so a concurrent draw or restore re-reads it.
  for (let attempt = 0; attempt < 3; attempt++) {
    const po = await tx.purchaseOrder.findUnique({
      where: { id: invoice.purchaseOrderId },
      select: { totalAmountPaise: true, remainingAmountPaise: true },
    });
    if (!po) return 0;
    const restorePaise = Math.min(
      want,
      po.totalAmountPaise - po.remainingAmountPaise,
    );
    if (restorePaise <= 0) return 0;
    const moved = await tx.purchaseOrder.updateMany({
      where: {
        id: invoice.purchaseOrderId,
        remainingAmountPaise: po.remainingAmountPaise,
      },
      data: { remainingAmountPaise: { increment: restorePaise } },
    });
    if (moved.count === 1) return restorePaise;
  }
  throw new Error(
    `PurchaseOrder ${invoice.purchaseOrderId} kept moving while a credit restored its draw`,
  );
}
