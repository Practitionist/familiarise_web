import { Prisma, type ParkedCaptureReason } from "@prisma/client";
import type { Tx } from "@/lib/prisma";
import { recordSystemEvent } from "@/lib/enterprise/system-events";
import { postUnappliedCaptureReceipt } from "@/lib/payments/ledger/unapplied-receipts";
import { MANUAL_RECOVERY_PREFIX } from "@/lib/payments/webhooks/auto-refund-marker";
import {
  BOOKING_CAPTURE_CURRENCY,
  capturedAmountText,
} from "@/lib/payments/captured-amount";

/** A parked capture's one operator finding is keyed on its gateway payment id. */
export const UNAPPLIED_CAPTURE_PREFIX = "unapplied-capture:";

export const unappliedCaptureKey = (gatewayPaymentId: string): string =>
  `${UNAPPLIED_CAPTURE_PREFIX}${gatewayPaymentId}`;

/** A booking order whose capture was not in INR; its money stays parked while its hold lapses on its own clock. */
export const NOT_INR_CAPTURE_MARKER = `${MANUAL_RECOVERY_PREFIX} NOT_INR_CAPTURE_PARKED`;

/** What parking did with a capture: its INR cash posted to UNAPPLIED_RECEIPTS, or kept off the INR ledger. */
export type ParkedCaptureOutcome = "parked_unapplied" | "parked_not_inr";

export const isParkedOutcome = (
  outcome: unknown,
): outcome is ParkedCaptureOutcome =>
  outcome === "parked_unapplied" || outcome === "parked_not_inr";

/** True once this gateway payment's capture has its ParkedCapture row. */
export async function isCaptureParked(
  tx: Tx,
  gatewayPaymentId: string,
  only: { notInr?: true } = {},
): Promise<boolean> {
  const found = await tx.parkedCapture.findUnique({
    where: { gatewayPaymentId, ...(only.notInr && { reason: "NOT_INR" }) },
    select: { id: true },
  });
  return found !== null;
}

/**
 * True when every capture parked on this gateway order went back to its payer in full, by refunds the gateway
 * processed. Razorpay keeps such an order `paid`, so only the parked rows prove that it holds no money.
 */
export async function orderCapturesRefundedInFull(
  db: Pick<Tx, "parkedCapture">,
  gatewayOrderId: string,
): Promise<boolean> {
  const parked = await db.parkedCapture.findMany({
    where: { gatewayOrderId },
    select: { status: true },
  });
  return parked.length > 0 && parked.every((p) => p.status === "REFUNDED");
}

export const isParkedNotInrCapture = (
  description: string | null | undefined,
): boolean => description?.startsWith(NOT_INR_CAPTURE_MARKER) ?? false;

/** The gateway payment a non-INR marker names; null when the description carries no such marker. */
export function notInrMarkerPayment(
  description: string | null | undefined,
): string | null {
  if (!isParkedNotInrCapture(description)) return null;
  return (
    /; capture (pay_[A-Za-z0-9]+) was taken in /.exec(description ?? "")?.[1] ??
    null
  );
}

/**
 * Gives each capture parked before the ParkedCapture table existed its row, from its finding, in the caller's
 * transaction; a payment that already has a row is left as it is. The go-live backfill is the same insert.
 */
export async function materialiseParkedCaptures(
  tx: Pick<Tx, "$executeRaw">,
  gatewayPaymentIds: readonly string[],
): Promise<void> {
  const keys = [...new Set(gatewayPaymentIds)].map(unappliedCaptureKey);
  if (keys.length === 0) return;
  await tx.$executeRaw`
    INSERT INTO "ParkedCapture" ("id","gatewayPaymentId","gatewayOrderId","paymentId","reason","currency","amountMinor","createdAt","updatedAt")
    SELECT DISTINCT ON (e."correlationId") uuidv7(),
      substring(e."correlationId" FROM ${Prisma.raw(String(UNAPPLIED_CAPTURE_PREFIX.length + 1))}),
      NULLIF(e."context"->>'orderId', ''), (e."context"->>'paymentId')::uuid,
      (e."context"->>'reason')::"ParkedCaptureReason", e."context"->>'currency',
      (e."context"->>'amount')::bigint, e."createdAt", now()
    FROM "SystemEvent" e
    WHERE e."correlationId" IN (${Prisma.join(keys)}) AND e."context"->>'reason' IS NOT NULL
    ORDER BY e."correlationId", e."createdAt"
    ON CONFLICT ("gatewayPaymentId") DO NOTHING`;
}

/** What the Backlog says of each parked capture. */
export const UNAPPLIED_CAPTURE_STATE: Readonly<
  Record<ParkedCaptureReason, string>
> = {
  NO_MATCHING_ORDER: "No order matches this capture",
  NOT_INR: "Captured in a currency other than INR",
  INVOICE_UNSETTLED:
    "Settles no organisation invoice: none found, no longer payable, or a different amount",
};

/**
 * Parks a capture no booking can take, once per gateway payment and never refunded by itself: an INR capture's
 * cash goes to UNAPPLIED_RECEIPTS, its ParkedCapture row holds it for the operator's refund to source, one PAYMENT
 * finding records it, and its unconfirmed order row leaves the reconcile pass.
 */
export async function parkUnappliedCapture(
  tx: Tx,
  capture: {
    gatewayPaymentId: string;
    orderId: string;
    /** In the minor units of `currency`. */
    amount: number;
    currency: string;
    /** The booking order the capture names; null when no row names it. */
    order: { id: string; description: string | null } | null;
    /** Set when a rail that is not a booking's parks a foreign capture: its order is real but no Payment row names it. */
    reason?: ParkedCaptureReason;
  },
): Promise<ParkedCaptureOutcome> {
  const { gatewayPaymentId, amount, currency, order } = capture;
  const reason: ParkedCaptureReason =
    capture.reason ?? (order ? "NOT_INR" : "NO_MATCHING_ORDER");
  // The ledger holds INR paise only; a foreign capture's INR value is not known here.
  if (currency === BOOKING_CAPTURE_CURRENCY) {
    await postUnappliedCaptureReceipt(tx, {
      gatewayPaymentId,
      capturedPaise: amount,
    });
  }
  if (order) {
    const was = order.description ? ` Was: ${order.description}` : "";
    // Reconcile's cohorts exclude the marker; the abandoned sweep still lapses the hold on its clock.
    await tx.payment.updateMany({
      where: {
        id: order.id,
        paymentStatus: { not: "SUCCEEDED" },
        OR: [
          { description: null },
          { NOT: { description: { startsWith: MANUAL_RECOVERY_PREFIX } } },
        ],
      },
      data: {
        description: `${NOT_INR_CAPTURE_MARKER}; capture ${gatewayPaymentId} was taken in ${currency}, not INR; parked for an operator, booking not confirmed.${was}`,
      },
    });
  }
  const outcome: ParkedCaptureOutcome =
    currency === BOOKING_CAPTURE_CURRENCY
      ? "parked_unapplied"
      : "parked_not_inr";
  const { count } = await tx.parkedCapture.createMany({
    data: [
      {
        gatewayPaymentId,
        gatewayOrderId: capture.orderId || null,
        paymentId: order?.id ?? null,
        reason,
        currency,
        amountMinor: BigInt(amount),
      },
    ],
    skipDuplicates: true,
  });
  if (count === 0) return outcome;
  // A capture parked before its row existed already has its finding.
  const recorded = await tx.systemEvent.findFirst({
    where: { correlationId: unappliedCaptureKey(gatewayPaymentId) },
    select: { id: true },
  });
  if (recorded) return outcome;
  const onPayment = order ? `, on booking payment ${order.id}` : "";
  const why =
    reason === "NOT_INR"
      ? `was taken in ${currency}, not INR${onPayment}`
      : "matches no booking order";
  const parked =
    currency === BOOKING_CAPTURE_CURRENCY
      ? "parked in UNAPPLIED_RECEIPTS"
      : "not posted to the INR ledger";
  await recordSystemEvent({
    db: tx,
    category: "PAYMENT",
    severity: "ERROR",
    message: `GATEWAY_CAPTURE_UNAPPLIED: ${capturedAmountText(amount, currency)} captured as ${gatewayPaymentId} on order ${capture.orderId || "(none)"} ${why}; ${parked}. Refund it to source from System health, Backlog.`,
    correlationId: unappliedCaptureKey(gatewayPaymentId),
    context: {
      gatewayPaymentId,
      orderId: capture.orderId,
      paymentId: order?.id ?? null,
      amount,
      currency,
      reason,
    },
  });
  return outcome;
}
