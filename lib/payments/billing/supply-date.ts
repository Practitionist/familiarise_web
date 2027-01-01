/**
 * The day a consumer sale counts from for GST: its tax invoice's supply date, the month whose register repairs it,
 * and until when a refund of it takes tax back.
 */
import type { Prisma } from "@prisma/client";

import { isPastGstCreditNoteCutoff } from "@/lib/compliance/gst-credit-note-cutoff";
import { saleKind, saleKindAt, type SaleKind } from "@/lib/payments/go-live";
import { storedCaptureTime } from "@/lib/payments/webhooks/capture-time";
import type { PrismaLike } from "@/lib/prisma";

export const SUPPLY_DATE_SELECT = {
  paymentIntent: true,
  gatewayPaymentId: true,
  capturedAt: true,
  createdAt: true,
} satisfies Prisma.PaymentSelect;

/** What {@link isPastConsumerGstCutoff} reads of a payment. */
export const GST_CUTOFF_SELECT = {
  ...SUPPLY_DATE_SELECT,
  consumerInvoice: { select: { suppliedAt: true } },
} satisfies Prisma.PaymentSelect;

type Sale = {
  paymentIntent: string;
  gatewayPaymentId: string | null;
  capturedAt: Date | null;
  createdAt: Date;
};
export type InvoicedSale = Sale & {
  consumerInvoice: { suppliedAt: Date } | null;
};

/** When the gateway took the money, from its signed event; else when we recorded the capture, or the order. */
export async function supplyDate(
  db: Pick<PrismaLike, "webhookEvent">,
  sale: Sale,
): Promise<Date> {
  const signedAt = sale.gatewayPaymentId
    ? await storedCaptureTime(db, {
        orderId: sale.paymentIntent,
        gatewayPaymentId: sale.gatewayPaymentId,
        receivedSince: sale.createdAt,
      })
    : undefined;
  return signedAt ?? sale.capturedAt ?? sale.createdAt;
}

/**
 * Whether the sale gets a tax document: only if neither our record nor the gateway's time puts it before the go-live
 * moment. Only an order from before the moment, recorded after it, can read two ways, so only that one reads the inbox.
 */
export async function taxSaleKind(
  db: Pick<PrismaLike, "webhookEvent">,
  sale: Sale,
): Promise<SaleKind> {
  const recorded = saleKind(sale);
  return recorded === "REAL" && saleKindAt(sale.createdAt) !== "REAL"
    ? saleKindAt(await supplyDate(db, sale))
    : recorded;
}

/** Whether a refund of this consumer sale is too late to take its GST back, by the date its tax invoice carries. */
export async function isPastConsumerGstCutoff(
  db: Pick<PrismaLike, "webhookEvent">,
  sale: InvoicedSale,
  now?: Date,
): Promise<boolean> {
  const suppliedAt =
    sale.consumerInvoice?.suppliedAt ?? (await supplyDate(db, sale));
  return isPastGstCreditNoteCutoff(suppliedAt, now);
}
