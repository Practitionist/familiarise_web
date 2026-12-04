/**
 * Parked captures on the database tier: what UNAPPLIED_RECEIPTS holds, the reversals since a moment, the Stuck work
 * rows and findings of one gateway payment, and a ₹500 or USD capture parked through the real webhook route.
 */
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
} from "./harness-webhook";

const MIN = 60_000;

/** What UNAPPLIED_RECEIPTS holds across every capture: credits less debits, in paise. */
export async function unappliedHeldPaise(): Promise<number> {
  const sums = await prisma.ledgerEntry.groupBy({
    by: ["direction"],
    where: { account: { kind: "UNAPPLIED_RECEIPTS" } },
    _sum: { amountPaise: true },
  });
  const of = (direction: "CREDIT" | "DEBIT") =>
    Number(sums.find((s) => s.direction === direction)?._sum.amountPaise ?? 0);
  return of("CREDIT") - of("DEBIT");
}

/** Journals posted since `since` that take money out of UNAPPLIED_RECEIPTS. */
export const reversalsSince = (since: Date) =>
  prisma.ledgerTransaction.count({
    where: {
      postedAt: { gte: since },
      entries: {
        some: {
          direction: "DEBIT",
          account: { kind: "UNAPPLIED_RECEIPTS" },
        },
      },
    },
  });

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
    expect(row).toMatchObject({ processed: true, error: null });
  }
}

/** A ₹500 capture on an order no row names, parked and listed; `held` is what UNAPPLIED_RECEIPTS held before it. */
export async function parkedRupeeCapture() {
  const held = await unappliedHeldPaise();
  const { payment, event } = capturedOn(gatewayId("order_unmatched"));
  await deliverSigned(event);
  expect(await unappliedHeldPaise()).toBe(held + SEAT_PRICE);
  expect(await listedFor(payment.id)).toHaveLength(1);
  return { payment, held };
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
