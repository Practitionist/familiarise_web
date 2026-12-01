import type { Prisma, RefundStatus } from "@prisma/client";
import prisma, { type Tx } from "@/lib/prisma";
import { settleRefundSeatTx, type SeatDecision } from "./refund-seat";
import {
  countOwedDriveFailure,
  restoreOwedOnFailedRefund,
} from "./owed-refund-failure";

function jsonObject(value: Prisma.JsonValue | null): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value
    : {};
}

/** What the gateway says now about the refund a webhook row records; the stored status alone decides nothing. */
export type GatewayRefundAnswer = "processed" | "failed" | "pending";

/**
 * Retires a `pending_` placeholder whose gateway refund id a webhook row already holds, re-pointing a bound support
 * recommendation first (its FK is Restrict). A winner already SUCCEEDED decides its seat here, from the inherited intent.
 * A winner stored FAILED gives back the owed refund the placeholder settled, and counts the failed drive, only when the
 * gateway says failed; when it says processed, `settlesLate` asks the caller to run {@link settleAdoptedLateSuccess}
 * after this commits; when it says pending, nothing is given back and a later webhook or pass settles the row.
 */
export async function retireSupersededPlaceholderTx(
  tx: Tx,
  placeholder: {
    id: string;
    dedupeKey: string | null;
    metadata: Prisma.JsonValue | null;
  },
  winnerId: string,
  gatewaySays: GatewayRefundAnswer,
): Promise<{
  status: RefundStatus;
  seat: SeatDecision;
  settlesLate: boolean;
} | null> {
  const winner = await tx.refund.findUniqueOrThrow({
    where: { id: winnerId },
    select: { metadata: true, status: true },
  });
  await tx.supportFinancialRecommendation.updateMany({
    where: { refundId: placeholder.id },
    data: { refundId: winnerId },
  });
  const retired = await tx.refund.deleteMany({
    where: { id: placeholder.id, status: "PENDING", cascadedAt: null },
  });
  if (retired.count === 0) {
    // A concurrent retirement already removed it; a surviving row changed state and must not be dropped.
    const still = await tx.refund.findUnique({
      where: { id: placeholder.id },
      select: { id: true },
    });
    if (!still) return null;
    throw new Error(
      `Refund placeholder ${placeholder.id} is no longer a pending, uncascaded reservation; refusing to retire it`,
    );
  }
  await tx.refund.update({
    where: { id: winnerId },
    data: {
      ...(placeholder.dedupeKey ? { dedupeKey: placeholder.dedupeKey } : {}),
      metadata: {
        ...jsonObject(winner.metadata),
        ...jsonObject(placeholder.metadata),
      } as Prisma.InputJsonValue,
    },
  });
  // A winner stored FAILED now carries the placeholder's owed-refund claim: given back only on the gateway's own failure.
  if (winner.status === "FAILED" && gatewaySays === "failed") {
    await restoreOwedOnFailedRefund(tx, winnerId);
    await countOwedDriveFailure(tx, winnerId);
  }
  // Runs in the caller's Serializable transaction; a PENDING winner is decided by its own settle.
  return {
    status: winner.status,
    seat: await settleRefundSeatTx(tx, winnerId),
    settlesLate: winner.status === "FAILED" && gatewaySays === "processed",
  };
}

/**
 * A winner stored FAILED whose refund the gateway processed takes the webhook's late success, in its own transaction:
 * it settles once (`cascadedAt`), takes any given-back owed refund off again, and decides the seat.
 */
export async function settleAdoptedLateSuccess(
  winnerId: string,
  gatewayRefundId: string,
): Promise<void> {
  const winner = await prisma.refund.findUniqueOrThrow({
    where: { id: winnerId },
    select: {
      amountPaise: true,
      currency: true,
      payment: { select: { paymentIntent: true, gatewayPaymentId: true } },
    },
  });
  const { handleRefundCreated } = await import("@/app/api/webhooks/utils");
  await handleRefundCreated(
    gatewayRefundId,
    winner.payment.paymentIntent,
    winner.amountPaise,
    winner.currency,
    "processed",
    winner.payment.gatewayPaymentId ?? undefined,
  );
}
