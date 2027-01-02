import type { RefundParams, RefundSpeed } from "@/lib/payments/core/types";

/**
 * What one reserved refund sends the gateway, built from its stored row alone: a request sent again under a seen
 * key must be the same bytes. The row id is the key, and rides the notes so a webhook finds its reservation.
 */
export const reservedRefundRequest = (reserved: {
  id: string;
  amountPaise: number;
  reason: string | null;
  gatewayReceipt?: string;
  speedRequested?: RefundSpeed;
}): Pick<
  RefundParams,
  "amount" | "reason" | "idempotencyKey" | "receipt" | "speed" | "metadata"
> => ({
  amount: reserved.amountPaise,
  reason: reserved.reason ?? undefined,
  idempotencyKey: reserved.id,
  ...(reserved.gatewayReceipt ? { receipt: reserved.gatewayReceipt } : {}),
  ...(reserved.speedRequested ? { speed: reserved.speedRequested } : {}),
  metadata: { reservationId: reserved.id },
});
