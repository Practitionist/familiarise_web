/**
 * A refund whose reply was lost and that the gateway reports failed, bound by
 * the reconcile job on real Postgres: binding it runs the same failure effects
 * as every other failure. A hand refund gives back the owed refund it had
 * settled, so the earning stays held; a marker's own refund counts one failed
 * drive. A second run changes nothing.
 */
import { beforeEach, expect, it, vi } from "vitest";
import "./harness-discovery";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { HOUR_MS, seedLearner, seedHost, seedOneToOne } from "./harness";
import { quietRefundDiscovery } from "../../fixtures/quiet-discovery";

const mockListRefunds = vi.hoisted(() => vi.fn());
const mockGetRefund = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/payments", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/payments")>(
    "../../../lib/payments",
  )),
  listRefunds: (...a: unknown[]) => mockListRefunds(...a),
  getRefund: (...a: unknown[]) => mockGetRefund(...a),
}));
vi.mock("../../../lib/payments/discovery/refund-discovery", () => ({
  discoverGatewayRefunds: async () => quietRefundDiscovery(),
}));
vi.mock("../../../lib/cron/with-cron-lock", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/cron/with-cron-lock")>(
    "../../../lib/cron/with-cron-lock",
  )),
  withCronLock: (
    await vi.importActual<typeof import("../../fixtures/lock-mocks")>(
      "../../fixtures/lock-mocks",
    )
  ).runWithLease,
}));

import { reconcilePendingRefunds } from "../../../scripts/refunds/reconcile-pending-refunds";
import { handleRefundCreated } from "../../../app/api/webhooks/utils";
import { releaseEarningsFromHold } from "../../../scripts/earnings/release-earnings";

const PRICE = 150_000;
const OWED_KEY = (paymentId: string) => `dbtier-owed:${paymentId}`;

/** A delivered consultation paid by card (₹1,500 unless stated), with its expert's earning past its hold. */
async function seedDeliveredBooking(amount = PRICE) {
  const host = await seedHost();
  const buyer = await seedLearner();
  const startsAt = new Date(Date.now() - 3 * 24 * HOUR_MS);
  const booking = await seedOneToOne(
    "consultation",
    host,
    buyer,
    { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
    {
      status: "COMPLETED",
      isTentative: false,
      completionStatus: "COMPLETED",
      payment: { status: "SUCCEEDED", expiresAt: null, amount },
    },
  );
  const payment = await prisma.payment.update({
    where: { id: booking.payment!.id },
    data: { gatewayPaymentId: `pay_dbtier_${randomUUID()}` },
  });
  const earning = await prisma.expertEarnings.create({
    data: {
      expertProfileId: host.expertProfileId,
      paymentId: payment.id,
      grossAmountPaise: BigInt(PRICE),
      platformFeePaise: BigInt(30_000),
      expertSharePaise: BigInt(120_000),
      status: "PENDING",
      holdUntilAt: new Date(Date.now() - HOUR_MS),
    },
  });
  return {
    paymentId: payment.id,
    earningId: earning.id,
    orderId: payment.paymentIntent,
    gatewayPaymentId: payment.gatewayPaymentId!,
    occurrenceId: booking.occurrenceId,
  };
}

/** The ₹1,500 reservation the refund door left PENDING two hours ago when the gateway's reply was lost. */
const lostReplyReservation = (
  paymentId: string,
  extra: { dedupeKey?: string; metadata?: object } = {},
) =>
  prisma.refund.create({
    data: {
      paymentId,
      amountPaise: BigInt(PRICE),
      status: "PENDING",
      refundId: `pending_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      reason: "database tier",
      createdAt: new Date(Date.now() - 2 * HOUR_MS),
      ...(extra.dedupeKey ? { dedupeKey: extra.dedupeKey } : {}),
      ...(extra.metadata ? { metadata: extra.metadata } : {}),
    },
  });

/** The gateway's listing: the refund carrying this reservation id, failed. */
const gatewaySaysFailed = (
  reservationId: string,
  gatewayRefundId = `rfnd_dbtier_${randomUUID()}`,
) => {
  mockListRefunds.mockResolvedValue([
    {
      refundId: gatewayRefundId,
      amount: PRICE,
      currency: "INR",
      status: "FAILED",
      metadata: { reservationId },
    },
  ]);
  return gatewayRefundId;
};

const markerOf = (paymentId: string) =>
  prisma.payment.findUniqueOrThrow({
    where: { id: paymentId },
    select: {
      refundOwedKey: true,
      refundOwedPaise: true,
      refundOwedAttempts: true,
    },
  });

const refundOf = (id: string) =>
  prisma.refund.findUniqueOrThrow({
    where: { id },
    select: { status: true, refundId: true, metadata: true },
  });

const earningStatus = async (id: string) =>
  (
    await prisma.expertEarnings.findUniqueOrThrow({
      where: { id },
      select: { status: true },
    })
  ).status;

beforeEach(async () => {
  mockListRefunds.mockReset();
  mockGetRefund.mockReset();
  // Only this case's reservation is in the job's bounded read: a PENDING refund another suite left in the
  // shared database would reach this suite's gateway stand-in, which has no answer for it.
  await prisma.refund.updateMany({
    where: { status: "PENDING" },
    data: { status: "CANCELLED" },
  });
});

it("a failed hand refund that had cleared the owed marker restores it, so the earning stays held; a second run changes nothing", async () => {
  const { paymentId, earningId } = await seedDeliveredBooking();
  // The operator's ₹1,500 refund settled the ₹1,500 owed refund and cleared its marker.
  const reservation = await lostReplyReservation(paymentId, {
    metadata: {
      source: "app",
      settledOwed: {
        key: OWED_KEY(paymentId),
        reason: "database tier",
        owedPaise: PRICE,
        settledPaise: PRICE,
        stillOwedPaise: 0,
        note: "The owed ₹1500.00 is fully settled.",
      },
    },
  });
  const gatewayRefundId = gatewaySaysFailed(reservation.id);

  const run = await reconcilePendingRefunds({ limit: 10 });

  expect(run.errors).toEqual([]);
  const bound = await refundOf(reservation.id);
  expect(bound).toMatchObject({ status: "FAILED", refundId: gatewayRefundId });
  const marker = await markerOf(paymentId);
  expect(marker.refundOwedKey).toBe(
    `${OWED_KEY(paymentId)}:restored:${reservation.id}`,
  );
  expect(Number(marker.refundOwedPaise)).toBe(PRICE);

  await releaseEarningsFromHold();
  expect(await earningStatus(earningId)).toBe("PENDING");

  await reconcilePendingRefunds({ limit: 10 });
  const again = await markerOf(paymentId);
  expect(again.refundOwedKey).toBe(marker.refundOwedKey);
  expect(Number(again.refundOwedPaise)).toBe(PRICE);
  expect((await refundOf(reservation.id)).status).toBe("FAILED");
  await releaseEarningsFromHold();
  expect(await earningStatus(earningId)).toBe("PENDING");
});

it("a marker's own refund found failed counts one failed drive, once", async () => {
  const { paymentId } = await seedDeliveredBooking();
  const key = OWED_KEY(paymentId);
  await prisma.payment.update({
    where: { id: paymentId },
    data: {
      refundOwedKey: key,
      refundOwedPaise: BigInt(PRICE),
      refundOwedReason: "database tier",
      refundOwedAt: new Date(Date.now() - 3 * HOUR_MS),
      refundOwedAttempts: 0,
    },
  });
  const reservation = await lostReplyReservation(paymentId, {
    dedupeKey: key,
  });
  gatewaySaysFailed(reservation.id);

  await reconcilePendingRefunds({ limit: 10 });

  expect((await refundOf(reservation.id)).status).toBe("FAILED");
  const marker = await markerOf(paymentId);
  expect(marker.refundOwedKey).toBe(key);
  expect(marker.refundOwedAttempts).toBe(1);

  await reconcilePendingRefunds({ limit: 10 });
  expect((await markerOf(paymentId)).refundOwedAttempts).toBe(1);
});

it("a failed webhook row that wins the bind takes the hand refund's obligation and restores it once", async () => {
  // A ₹4,000 payment whose ₹1,500 owed refund an operator's hand refund settled and cleared.
  const { paymentId, earningId, orderId, gatewayPaymentId } =
    await seedDeliveredBooking(400_000);
  const reservation = await lostReplyReservation(paymentId, {
    metadata: {
      source: "app",
      settledOwed: {
        key: OWED_KEY(paymentId),
        reason: "database tier",
        owedPaise: PRICE,
        settledPaise: PRICE,
        stillOwedPaise: 0,
        note: "The owed ₹1500.00 is fully settled.",
      },
    },
  });
  // The gateway's created and failed events arrive without the reservation note.
  const gatewayRefundId = `rfnd_dbtier_${randomUUID()}`;
  const webhook = (status: string) =>
    handleRefundCreated(
      gatewayRefundId,
      orderId,
      PRICE,
      "INR",
      status,
      gatewayPaymentId,
      {},
      true,
    );
  await webhook("pending");
  await webhook("failed");
  const winner = await prisma.refund.findUniqueOrThrow({
    where: { refundId: gatewayRefundId },
    select: { id: true, status: true },
  });
  expect(winner.status).toBe("FAILED");
  // The listing names the reservation, so the bind collides with the webhook's row.
  gatewaySaysFailed(reservation.id, gatewayRefundId);

  await reconcilePendingRefunds({ limit: 10 });
  await reconcilePendingRefunds({ limit: 10 });

  const rows = await prisma.refund.findMany({
    where: { paymentId },
    select: { id: true, status: true },
  });
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ id: winner.id, status: "FAILED" });
  const marker = await markerOf(paymentId);
  expect(marker.refundOwedKey).toBe(
    `${OWED_KEY(paymentId)}:restored:${winner.id}`,
  );
  expect(Number(marker.refundOwedPaise)).toBe(PRICE);
  await releaseEarningsFromHold();
  expect(await earningStatus(earningId)).toBe("PENDING");
});

/**
 * A ₹4,000 payment whose ₹1,500 owed refund an operator's hand refund settled
 * and cleared; the refund's created and failed events arrived without the
 * reservation note, and the listing now names the reservation with `listed`.
 */
async function failedWebhookRowThenListed(listed: "processed" | "pending") {
  const { paymentId, orderId, gatewayPaymentId } =
    await seedDeliveredBooking(400_000);
  const reservation = await lostReplyReservation(paymentId, {
    metadata: {
      source: "app",
      settledOwed: {
        key: OWED_KEY(paymentId),
        reason: "database tier",
        owedPaise: PRICE,
        settledPaise: PRICE,
        stillOwedPaise: 0,
        note: "The owed ₹1500.00 is fully settled.",
      },
    },
  });
  const gatewayRefundId = `rfnd_dbtier_${randomUUID()}`;
  for (const status of ["pending", "failed"]) {
    await handleRefundCreated(
      gatewayRefundId,
      orderId,
      PRICE,
      "INR",
      status,
      gatewayPaymentId,
      {},
      true,
    );
  }
  const winner = await prisma.refund.findUniqueOrThrow({
    where: { refundId: gatewayRefundId },
    select: { id: true, status: true },
  });
  expect(winner.status).toBe("FAILED");
  const gateway = {
    refundId: gatewayRefundId,
    amount: PRICE,
    currency: "INR",
    status: listed === "processed" ? "SUCCEEDED" : "PENDING",
    metadata: { reservationId: reservation.id },
  };
  mockListRefunds.mockResolvedValue([gateway]);
  mockGetRefund.mockResolvedValue(gateway);
  return { paymentId, winnerId: winner.id };
}

const refundRowsOf = (paymentId: string) =>
  prisma.refund.findMany({
    where: { paymentId },
    select: { id: true, status: true, amountPaise: true, cascadedAt: true },
  });

it("a failed webhook row whose refund the gateway lists as processed settles once and owes nothing again", async () => {
  const { paymentId, winnerId } = await failedWebhookRowThenListed("processed");

  await reconcilePendingRefunds({ limit: 10 });
  await reconcilePendingRefunds({ limit: 10 });

  expect((await markerOf(paymentId)).refundOwedKey).toBeNull();
  const rows = await refundRowsOf(paymentId);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ id: winnerId, status: "SUCCEEDED" });
  expect(Number(rows[0].amountPaise)).toBe(PRICE);
  expect(rows[0].cascadedAt).not.toBeNull();
});

it("a failed webhook row whose refund the gateway lists as pending goes back to pending and owes nothing yet", async () => {
  const { paymentId, winnerId } = await failedWebhookRowThenListed("pending");

  await reconcilePendingRefunds({ limit: 10 });
  await reconcilePendingRefunds({ limit: 10 });

  expect((await markerOf(paymentId)).refundOwedKey).toBeNull();
  const rows = await refundRowsOf(paymentId);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ id: winnerId, status: "PENDING" });
});

it("a session's own refund whose lost reply is found failed is left to a person, once", async () => {
  const { paymentId, occurrenceId } = await seedDeliveredBooking();
  const key = `occ:${occurrenceId}:pay:${paymentId}`;
  const reservation = await lostReplyReservation(paymentId, {
    dedupeKey: key,
  });
  gatewaySaysFailed(reservation.id);

  await reconcilePendingRefunds({ limit: 10 });
  await reconcilePendingRefunds({ limit: 10 });

  expect((await refundOf(reservation.id)).status).toBe("FAILED");
  const items = await prisma.systemEvent.findMany({
    where: { correlationId: `session-refund-failed:${reservation.id}` },
    select: { message: true },
  });
  expect(items).toEqual([
    {
      message: `A ₹1,500.00 refund for one class or plan session failed at the bank after it was sent, and it is not retried automatically. Refund it by hand from the session's refund door. Refund key: ${key}`,
    },
  ]);
});
