import type { Prisma, RefundStatus } from "@prisma/client";
import prisma, { type Tx } from "@/lib/prisma";
import { settleRefundSeatTx, type SeatDecision } from "./refund-seat";
import {
  countOwedDriveFailure,
  reportFailedSessionRefund,
  restoreOwedOnFailedRefund,
} from "./owed-refund-failure";
import { holdReleaseForRevivedRefundTx } from "./revived-refund-hold";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";
import {
  giveBackSessionReturnsTx,
  moveSessionReturnsTx,
} from "@/lib/booking/session-returns";

function jsonObject(value: Prisma.JsonValue | null): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value
    : {};
}

/** What the gateway says now about the refund a webhook row records; the stored status alone decides nothing. */
export type GatewayRefundAnswer = "processed" | "failed" | "pending";

/**
 * Retires a `pending_` placeholder whose gateway refund id a webhook row already holds, re-pointing a bound support
 * recommendation first (its FK is Restrict) and moving the class sessions it holds to that row. A winner already SUCCEEDED decides its seat here, from the inherited intent.
 * A winner stored FAILED follows the gateway: failed gives back the owed refund the placeholder settled and counts the
 * failed drive; pending or processed revives it to PENDING by CAS (one row per refund), so a later webhook or the
 * reconcile pass settles it, and for processed `settlesLate` asks the caller to run {@link settleAdoptedLateSuccess}
 * after this commits.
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
  // The class sessions the reservation holds move to the row that survives it, or go back when that refund failed.
  if (winner.status === "FAILED" && gatewaySays === "failed") {
    await giveBackSessionReturnsTx(tx, placeholder.id);
  } else {
    await moveSessionReturnsTx(tx, placeholder.id, winnerId);
  }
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
  let status = winner.status;
  let revivedFromFailed = false;
  if (winner.status === "FAILED") {
    if (gatewaySays === "failed") {
      // The winner now carries the placeholder's owed-refund claim: given back, and the drive counted.
      await restoreOwedOnFailedRefund(tx, winnerId);
      await countOwedDriveFailure(tx, winnerId);
      await reportFailedSessionRefund(tx, winnerId);
    } else {
      // The webhook's revival of a failed reservation the gateway still has in flight or processed.
      const revived = await tx.refund.updateMany({
        where: { id: winnerId, status: "FAILED" },
        data: { status: "PENDING", updatedAt: new Date() },
      });
      revivedFromFailed = revived.count === 1;
      if (revivedFromFailed) {
        status = "PENDING";
        await holdReleaseForRevivedRefundTx(tx, winnerId);
      }
    }
  }
  // Runs in the caller's Serializable transaction; a PENDING winner is decided by its own settle.
  return {
    status,
    seat: await settleRefundSeatTx(tx, winnerId),
    settlesLate: revivedFromFailed && gatewaySays === "processed",
  };
}

/**
 * A revived winner whose refund the gateway processed settles through the webhook's own path, in its own transaction:
 * once (`cascadedAt`), taking any given-back owed refund off again, and deciding the seat.
 */
export async function settleAdoptedLateSuccess(
  winnerId: string,
  gatewayRefundId: string,
): Promise<void> {
  const winner = await prisma.refund.findUniqueOrThrow({
    where: { id: winnerId },
    select: {
      amountPaise: true,
      payment: { select: { paymentIntent: true, gatewayPaymentId: true } },
    },
  });
  const { handleRefundCreated } = await import("@/app/api/webhooks/utils");
  await handleRefundCreated(
    gatewayRefundId,
    winner.payment.paymentIntent,
    winner.amountPaise,
    SETTLEMENT_CURRENCY,
    "processed",
    winner.payment.gatewayPaymentId ?? undefined,
  );
}
