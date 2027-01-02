/**
 * Which rail a gateway order belongs to, read from the rows the app wrote
 * when it minted that order. The gateway's notes never select a rail the
 * app's own rows can name.
 */
import type { PrismaLike } from "@/lib/prisma";
import type { TopUpNotes } from "@/schemas/top-up-notes";

export type CaptureRail =
  | { rail: "booking" }
  | { rail: "overage" }
  | { rail: "digital_product_purchase" }
  /** `notes` are the organisation handlers' inputs, built from the row. */
  | { rail: "wallet_top_up"; notes: Record<string, string> }
  | { rail: "org_invoice"; notes: Record<string, string> }
  /** No row names this order. */
  | { rail: "unknown" };

export type CaptureRailName = CaptureRail["rail"];

/** The rail an order's `notes.type` names, for the cross-check and for an order no row names. */
const RAIL_OF_NOTE_TYPE: Readonly<Record<string, CaptureRailName>> = {
  credit_purchase: "wallet_top_up",
  invoice_payment: "org_invoice",
  overage_member: "overage",
  digital_product_purchase: "digital_product_purchase",
};

/** The rail the notes claim; null when they carry no type, which claims nothing. */
export function railNamedByNotes(
  notes: Record<string, string>,
): CaptureRailName | null {
  if (!notes.type) return null;
  return RAIL_OF_NOTE_TYPE[notes.type] ?? null;
}

/**
 * Resolve an order id against every table that stores one. The standalone
 * sales are read before `Payment` because their capture writes a Payment row
 * under the same order id.
 */
export async function resolveCaptureRail(
  db: PrismaLike,
  orderId: string,
): Promise<CaptureRail> {
  if (!orderId) return { rail: "unknown" };

  const digital = await db.digitalProductPurchase.findUnique({
    where: { gatewayOrderId: orderId },
    select: { id: true },
  });
  if (digital) return { rail: "digital_product_purchase" };

  const payment = await db.payment.findUnique({
    where: { paymentIntent: orderId },
    select: { parentPaymentId: true },
  });
  if (payment) {
    // A side payment names its booking payment; a replaced order's tombstone names none.
    return { rail: payment.parentPaymentId ? "overage" : "booking" };
  }

  const invoice = await db.organizationInvoice.findUnique({
    where: { providerPaymentOrderId: orderId },
    select: { id: true, organizationId: true },
  });
  if (invoice) {
    return {
      rail: "org_invoice",
      notes: {
        type: "invoice_payment",
        invoiceId: invoice.id,
        organizationId: invoice.organizationId,
      },
    };
  }

  const topUp = await db.walletTopUp.findUnique({
    where: { gatewayOrderId: orderId },
    select: {
      clientIdempotencyKey: true,
      amountPaise: true,
      billingAccountId: true,
      billingAccount: { select: { ownerOrgId: true } },
    },
  });
  if (topUp) {
    return {
      rail: "wallet_top_up",
      notes: {
        type: "credit_purchase",
        walletEntryOrderId: topUp.clientIdempotencyKey,
        organizationId: topUp.billingAccount.ownerOrgId,
        billingAccountId: topUp.billingAccountId,
        amountPaise: String(topUp.amountPaise),
      } satisfies TopUpNotes,
    };
  }

  return { rail: "unknown" };
}
