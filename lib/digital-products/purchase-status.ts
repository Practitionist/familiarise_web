import type { DigitalProductPurchaseStatus } from "@prisma/client";
import type prisma from "@/lib/prisma";
import { AUTO_REFUND_MARKERS } from "@/lib/payments/webhooks/standalone-sale-capture";

/** A failed purchase whose capture was refused and refunded reads as REFUNDED to its buyer. */
export async function buyerPurchaseStatus(
  db: Pick<typeof prisma, "payment">,
  purchase: {
    status: DigitalProductPurchaseStatus;
    gatewayOrderId: string | null;
  },
): Promise<DigitalProductPurchaseStatus> {
  if (purchase.status !== "FAILED" || !purchase.gatewayOrderId) {
    return purchase.status;
  }
  const orderPayment = await db.payment.findUnique({
    where: { paymentIntent: purchase.gatewayOrderId },
    select: { description: true },
  });
  return AUTO_REFUND_MARKERS.some((prefix) =>
    orderPayment?.description?.startsWith(prefix),
  )
    ? "REFUNDED"
    : "FAILED";
}
