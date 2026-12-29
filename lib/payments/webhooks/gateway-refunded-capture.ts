import { PaymentStatus } from "@prisma/client";
import { z } from "zod";
import prisma from "@/lib/prisma";
import { reportSentryMessage } from "@/lib/observability/report";
import {
  razorpayGet,
  recordGatewayRefunds,
} from "@/lib/payments/webhooks/gateway-refund-import";
import { GatewayRefundsUnreadError } from "@/lib/payments/webhooks/capture-time";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";
import { gatewayCurrencyCode } from "@/lib/payments/validation/currency-guards";
import { gatewayCurrencySchema } from "@/schemas/webhooks/razorpay";

/** A booking capture as the gateway holds it, with what it has refunded of it already. */
export interface GatewayHeldCapture {
  paymentId: string;
  notes: Record<string, string>;
  amountPaise: number;
  currency: string | undefined;
  /** Refunded at the gateway already, for example by hand from the Razorpay dashboard. */
  refundedPaise: number;
}

// A confirm door's own read of the payment waits at most this long.
const GATEWAY_READ_MS = 8_000;

/**
 * Records a closed booking order's capture and refunds what the gateway still holds. Refunds already made at
 * the gateway are recorded first by provider id, so only the rest is refunded. Returns false when another door
 * recorded the capture first; throws when a gateway refund could not be recorded or the refund failed.
 */
export async function refundClosedOrderCapture(
  payment: { id: string; paymentIntent: string; paymentStatus: PaymentStatus },
  held: GatewayHeldCapture,
  deadlineAt: number,
): Promise<boolean> {
  // Dynamic, as Request again's re-check imports them: the capture handlers reach back into booking.
  const { handlePaymentSuccess, refundLateCapture, settleAutoRefundMarker } =
    await import("@/lib/payments/webhooks/handlers");
  const outcome = await handlePaymentSuccess(
    payment.paymentIntent,
    held.notes,
    held.amountPaise,
    held.paymentId,
    { deferLateCaptureRefund: true, currency: held.currency },
  );
  if (outcome !== "captured_after_release") return false;
  if (held.refundedPaise > 0) {
    const { pendingAtGateway } = await recordGatewayRefunds(
      payment.paymentIntent,
      held.paymentId,
      deadlineAt,
    );
    // A gateway refund still in flight may fail: the marker stays for retry-auto-refunds.
    if (pendingAtGateway) return true;
  }
  const owedPaise = held.amountPaise - held.refundedPaise;
  if (owedPaise > 0) {
    await refundLateCapture({
      paymentId: payment.id,
      amountPaise: owedPaise,
      releasedBy: `payment ${payment.paymentStatus}`,
      gatewayPaymentId: held.paymentId,
      failureReportedByCaller: true,
    });
  } else {
    await settleAutoRefundMarker(payment.id);
  }
  return true;
}

/**
 * Ends a booking capture the gateway already refunded in part or in full, before any door confirmed it: the
 * PENDING order expires with its hold released, then the capture is recorded and the rest refunded. A row
 * another door closed first with no capture recorded ends the same way. True when this call recorded the capture.
 */
export async function endGatewayRefundedCapture(
  payment: { id: string; paymentIntent: string },
  held: GatewayHeldCapture,
  deadlineAt: number,
): Promise<boolean> {
  const { expireGatewayRefundedOrder } =
    await import("@/lib/payments/webhooks/handlers");
  let paymentStatus: PaymentStatus = PaymentStatus.EXPIRED;
  if (!(await expireGatewayRefundedOrder(payment.id, payment.paymentIntent))) {
    const row = await prisma.payment.findUnique({
      where: { id: payment.id },
      select: { paymentStatus: true, capturedAt: true },
    });
    const closedUncaptured =
      !!row &&
      !row.capturedAt &&
      (row.paymentStatus === PaymentStatus.EXPIRED ||
        row.paymentStatus === PaymentStatus.FAILED);
    if (!closedUncaptured) return false;
    paymentStatus = row.paymentStatus;
  }
  return refundClosedOrderCapture(
    { ...payment, paymentStatus },
    held,
    deadlineAt,
  );
}

const gatewayPaymentSchema = z.object({
  status: z.string(),
  amount: z.number().int().positive(),
  currency: gatewayCurrencySchema,
  amount_refunded: z.number().int().nonnegative().optional(),
  captured: z.boolean().optional().catch(undefined),
});

/** Paise Razorpay has refunded of a payment (`GET /v1/payments/:id`); throws {@link GatewayRefundsUnreadError} when it cannot say. */
async function readGatewayRefundedPaise(
  gatewayPaymentId: string,
  deadlineAt: number,
): Promise<number> {
  let body: unknown;
  try {
    body = await razorpayGet(
      `payments/${encodeURIComponent(gatewayPaymentId)}`,
      deadlineAt,
    );
  } catch (cause) {
    throw new GatewayRefundsUnreadError(gatewayPaymentId, { cause });
  }
  const payment = gatewayPaymentSchema.safeParse(body);
  if (!payment.success) {
    throw new GatewayRefundsUnreadError(gatewayPaymentId, {
      cause: payment.error,
    });
  }
  const { status, amount, amount_refunded, captured } = payment.data;
  return (
    amount_refunded ?? (status === "refunded" && captured === true ? amount : 0)
  );
}

/**
 * For a confirm door that has not read the payment's refunds at Razorpay (a capture webhook carries the payment
 * as it was when captured): reads them, and ends a refunded capture through {@link endGatewayRefundedCapture}.
 * True when the capture must not be confirmed. A recorded capture's refunds are booked by the refund webhook,
 * and a mock order has no payment at Razorpay, so neither is read. A capture not in INR is left to the booking
 * writer, which parks it.
 */
export async function endIfRefundedAtGateway(capture: {
  orderId: string;
  notes: Record<string, string>;
  amountPaise: number;
  currency: string | undefined;
  gatewayPaymentId: string;
}): Promise<boolean> {
  if (gatewayCurrencyCode(capture.currency) !== SETTLEMENT_CURRENCY) {
    return false;
  }
  const row = await prisma.payment.findUnique({
    where: { paymentIntent: capture.orderId },
    select: {
      id: true,
      isMockPayment: true,
      paymentStatus: true,
      capturedAt: true,
    },
  });
  if (
    !row ||
    row.isMockPayment ||
    row.capturedAt ||
    row.paymentStatus === PaymentStatus.SUCCEEDED
  ) {
    return false;
  }
  const refundedPaise = await readGatewayRefundedPaise(
    capture.gatewayPaymentId,
    Date.now() + GATEWAY_READ_MS,
  );
  if (refundedPaise === 0) return false;
  const ended = await endGatewayRefundedCapture(
    { id: row.id, paymentIntent: capture.orderId },
    {
      paymentId: capture.gatewayPaymentId,
      notes: capture.notes,
      amountPaise: capture.amountPaise,
      currency: capture.currency,
      refundedPaise,
    },
    Date.now() + GATEWAY_READ_MS,
  );
  if (ended) reportHandRefundedCaptures("razorpay.capture", [row.id]);
  return true;
}

/** One expected warning per run or delivery naming every capture it ended refunded; an ended row never ends again. */
export function reportHandRefundedCaptures(op: string, ids: string[]): void {
  if (ids.length === 0) return;
  reportSentryMessage(
    `${op}: ${ids.length} capture(s) refunded at Razorpay before any confirmation closed as refunded, booking not confirmed`,
    {
      subsystem: "payments",
      op,
      expected: true,
      level: "warning",
      extra: { handRefunded: ids },
    },
  );
}
