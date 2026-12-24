/**
 * Parked captures on the database tier: what UNAPPLIED_RECEIPTS holds of one capture, its reversals, the Stuck work
 * rows and findings of one gateway payment, and a ₹500 or USD capture parked through the real webhook route.
 */
import { expect } from "vitest";
import prisma from "../../../lib/prisma";
import {
  capturedOn,
  deliverSigned,
  gatewayId,
  gatewayOrders,
  SEAT_PRICE,
  storedRefundRows,
  unappliedQueueItems,
  webinarHold,
} from "./harness-webhook.vt";

const MIN = 60_000;

/** The ledger keys of a capture's parked cash and of each reversal its gateway refunds posted. */
async function parkedKeysOf(gatewayPaymentId: string) {
  const refunds = await prisma.parkedCaptureRefund.findMany({
    where: { parkedCapture: { gatewayPaymentId } },
    select: { gatewayRefundId: true },
  });
  return {
    parked: `unapplied:${gatewayPaymentId}`,
    reversals: refunds.map((r) => `unapplied-refund:${r.gatewayRefundId}`),
  };
}

/** What UNAPPLIED_RECEIPTS still holds of one capture: its parked cash less its reversals, in paise. */
export async function heldFor(gatewayPaymentId: string): Promise<number> {
  const { parked, reversals } = await parkedKeysOf(gatewayPaymentId);
  const entries = await prisma.ledgerEntry.findMany({
    where: {
      account: { kind: "UNAPPLIED_RECEIPTS" },
      transaction: { idempotencyKey: { in: [parked, ...reversals] } },
    },
    select: { direction: true, amountPaise: true },
  });
  return entries.reduce(
    (sum, e) =>
      sum +
      (e.direction === "CREDIT"
        ? Number(e.amountPaise)
        : -Number(e.amountPaise)),
    0,
  );
}

/** The reversals one capture's refunds posted. */
export async function reversalsOf(gatewayPaymentId: string): Promise<number> {
  const { reversals } = await parkedKeysOf(gatewayPaymentId);
  return prisma.ledgerTransaction.count({
    where: { idempotencyKey: { in: reversals } },
  });
}

/** Every rupee journal a capture or its refunds could post: parked cash, the gateway fee, the reversals. */
export async function rupeeJournalsOf(
  gatewayPaymentId: string,
): Promise<number> {
  const { parked, reversals } = await parkedKeysOf(gatewayPaymentId);
  return prisma.ledgerTransaction.count({
    where: {
      idempotencyKey: {
        in: [parked, `gatewayfee:${gatewayPaymentId}`, ...reversals],
      },
    },
  });
}

export const findingsOf = (gatewayPaymentId: string) =>
  prisma.systemEvent.findMany({
    where: { correlationId: `unapplied-capture:${gatewayPaymentId}` },
    orderBy: { createdAt: "asc" },
    select: { message: true, context: true },
  });

export const listedFor = async (gatewayPaymentId: string) =>
  (await unappliedQueueItems()).filter((i) => i.id === gatewayPaymentId);

/** Every stored delivery of the refund was handled: none deferred for a re-drive, none errored. */
export async function expectHandled(
  gatewayRefundId: string,
  deliveries: number,
) {
  const rows = await storedRefundRows(gatewayRefundId);
  expect(rows).toHaveLength(deliveries);
  for (const row of rows) {
    expect(row).toMatchObject({ isProcessed: true, error: null });
  }
}

/** A ₹500 capture on an order no row names, parked and listed. */
export async function parkedRupeeCapture() {
  const { payment, event } = capturedOn(gatewayId("order_unmatched"));
  await deliverSigned(event);
  expect(await heldFor(payment.id)).toBe(SEAT_PRICE);
  expect(await listedFor(payment.id)).toHaveLength(1);
  return { payment };
}

/** The finding is kept, still naming the capture it was written for. */
export async function expectFindingKept(
  gatewayPaymentId: string,
  reason: string,
) {
  const [first] = await findingsOf(gatewayPaymentId);
  expect(first?.context).toMatchObject({ gatewayPaymentId, reason });
}

/** A ₹500 webinar seat whose capture the gateway reports in USD, parked on its order. */
export async function parkedUsdCapture(
  orderStatus: "PENDING" | "EXPIRED",
  seatedOn: string[],
) {
  const seat = await webinarHold({
    startsAt: new Date(Date.now() + 120 * MIN),
    expiresAt: new Date(Date.now() + 5 * MIN),
    paymentStartedAt: new Date(Date.now() - MIN),
  });
  seatedOn.push(seat.appointmentId);
  const captured = gatewayOrders.get(seat.order.paymentIntent);
  if (!captured) throw new Error("no gateway payment for the seat");
  captured.currency = "USD";
  await deliverSigned(seat.event(new Date()));
  if (orderStatus === "EXPIRED") {
    // The abandoned sweep lapses the hold on its own clock.
    await prisma.payment.update({
      where: { id: seat.order.id },
      data: { paymentStatus: "EXPIRED" },
    });
  }
  expect(await listedFor(seat.paymentId)).toHaveLength(1);
  return { seat, captured };
}
