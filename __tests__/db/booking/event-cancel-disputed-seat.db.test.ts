/**
 * One seat's payment dispute does not block cancelling a class, on real
 * Postgres. Every undisputed seat is refunded from its ledger, the disputed
 * seat's owed refund is stamped in the cancel's commit and waits, and the
 * dispute's outcome settles it: won, the retry sweep refunds the stamped
 * share; lost, the sweep clears the marker with nothing more refunded; closed
 * with no figure, the marker waits whole until the figure nets it, and a
 * person is asked after seven days.
 */
import "./harness-cancel-route";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { seedHost } from "./harness";
import {
  hostCancels,
  seatClassBuyer,
  seedClassUnderWay,
} from "./harness-class-series";
import { refundedPaise, refundOnRowsEachTest } from "./harness-refunds";

import { retryAutoRefunds } from "../../../scripts/payments/retry-auto-refunds";
import { handleDisputeUpdated } from "../../../app/api/webhooks/utils";
import { readStuckOwedRefunds } from "../../../lib/backoffice/needs-human";

/** 8 sessions for ₹8,000 a seat (₹1,000 a session), 3 already delivered. */
const SHAPE = { price: 800_000, sessions: 8, delivered: 3 };
const UNDELIVERED = (SHAPE.price / SHAPE.sessions) * 5;

refundOnRowsEachTest();

const openDispute = (paymentId: string, price = SHAPE.price) =>
  prisma.dispute.create({
    data: {
      paymentId,
      amountPaise: BigInt(price),
      reason: "fraud",
      status: "NEEDS_RESPONSE",
      disputeId: `disp_dbtier_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
    },
  });

const markerOf = (paymentId: string) =>
  prisma.payment.findUniqueOrThrow({
    where: { id: paymentId },
    select: {
      refundOwedKey: true,
      refundOwedPaise: true,
      refundOwedAttempts: true,
      refundOwedNextAt: true,
    },
  });

/** The sweep's grace has passed for this payment's marker. */
const pastGrace = (paymentId: string) =>
  prisma.payment.update({
    where: { id: paymentId },
    data: { refundOwedAt: new Date(Date.now() - 20 * 60_000) },
  });

/** A class under way with one clear seat and one disputed seat, cancelled by its host. */
async function cancelWithDisputedSeat(shape = SHAPE) {
  const host = await seedHost();
  const cls = await seedClassUnderWay(host, shape);
  const clear = await seatClassBuyer(cls, shape);
  const disputed = await seatClassBuyer(cls, shape);
  const dispute = await openDispute(disputed.paymentId, shape.price);

  const res = await hostCancels(host, cls.appointmentId);

  return { cls, clear, disputed, dispute, res };
}

describe("a class cancel with one seat under a payment dispute", () => {
  it("cancels for every seat, refunds the clear seat, and leaves the disputed seat's refund owed and waiting", async () => {
    const { cls, clear, disputed, res } = await cancelWithDisputedSeat();

    expect(res.status).toBe(200);
    const row = await prisma.class.findUniqueOrThrow({
      where: { id: cls.classId },
      select: { status: true },
    });
    expect(row.status).toBe("CANCELLED");
    expect(await refundedPaise(clear.paymentId)).toBe(UNDELIVERED);
    expect(await refundedPaise(disputed.paymentId)).toBe(0);
    expect(await markerOf(disputed.paymentId)).toMatchObject({
      refundOwedKey: `event-cancel:${cls.classId}:pay:${disputed.paymentId}`,
      refundOwedPaise: UNDELIVERED,
      refundOwedAttempts: 0,
    });

    // While the dispute is open the sweep leaves the marker alone and spends no attempt.
    await pastGrace(disputed.paymentId);
    await retryAutoRefunds({ limit: 50 });
    expect(await refundedPaise(disputed.paymentId)).toBe(0);
    expect((await markerOf(disputed.paymentId)).refundOwedAttempts).toBe(0);
  });

  it("dispute won: the sweep refunds the seat its stamped share and clears the marker", async () => {
    const { cls, disputed, dispute } = await cancelWithDisputedSeat();
    await prisma.dispute.update({
      where: { id: dispute.id },
      data: { status: "WON" },
    });
    await pastGrace(disputed.paymentId);

    await retryAutoRefunds({ limit: 50 });

    expect(await refundedPaise(disputed.paymentId)).toBe(UNDELIVERED);
    const refunds = await prisma.refund.findMany({
      where: { paymentId: disputed.paymentId },
      select: { dedupeKey: true },
    });
    expect(refunds).toMatchObject([
      { dedupeKey: `event-cancel:${cls.classId}:pay:${disputed.paymentId}` },
    ]);
    expect((await markerOf(disputed.paymentId)).refundOwedKey).toBeNull();
  });

  it("dispute lost: the bank already returned the money, so the sweep clears the marker and refunds nothing", async () => {
    const { disputed, dispute } = await cancelWithDisputedSeat();
    await prisma.dispute.update({
      where: { id: dispute.id },
      data: { status: "LOST", deductedAmountPaise: SHAPE.price },
    });
    await pastGrace(disputed.paymentId);

    await retryAutoRefunds({ limit: 50 });

    expect(await refundedPaise(disputed.paymentId)).toBe(0);
    expect(await markerOf(disputed.paymentId)).toMatchObject({
      refundOwedKey: null,
      refundOwedPaise: null,
      refundOwedAttempts: 0,
    });
  });

  it.each([
    [
      "with the whole payment deducted: nothing more is paid and the marker clears",
      SHAPE.price,
      0,
    ],
    [
      "with nothing taken, recorded as 0: the stamped refund goes out",
      0,
      UNDELIVERED,
    ],
  ])("dispute closed %s", async (_label, deductedAmountPaise, refunded) => {
    const { disputed, dispute } = await cancelWithDisputedSeat();
    await prisma.dispute.update({
      where: { id: dispute.id },
      data: { status: "CLOSED", deductedAmountPaise },
    });
    await pastGrace(disputed.paymentId);

    await retryAutoRefunds({ limit: 50 });

    expect(await refundedPaise(disputed.paymentId)).toBe(refunded);
    expect((await markerOf(disputed.paymentId)).refundOwedKey).toBeNull();
  });
});

describe("a dispute that closes with no figure: an 8,000-rupee seat, 2 of 8 delivered, 6,000 owed by the cancel", () => {
  const OWNER = { price: 800_000, sessions: 8, delivered: 2 };
  const OWED = 600_000;
  const DAY_MS = 86_400_000;

  /** The cancel's marker, then the gateway's close with no figure through the webhook handler. */
  async function closedWithoutFigure() {
    const { cls, disputed, dispute } = await cancelWithDisputedSeat(OWNER);
    await handleDisputeUpdated(dispute.disputeId, "closed", null, null, null);
    await pastGrace(disputed.paymentId);
    return {
      key: `event-cancel:${cls.classId}:pay:${disputed.paymentId}`,
      paymentId: disputed.paymentId,
      disputeId: dispute.disputeId,
    };
  }

  it("the marker survives the close whole: the sweep pays nothing, spends no attempt and rests it", async () => {
    const seat = await closedWithoutFigure();
    const before = Date.now();

    await retryAutoRefunds({ limit: 50 });
    await retryAutoRefunds({ limit: 50 });

    expect(await refundedPaise(seat.paymentId)).toBe(0);
    const marker = await markerOf(seat.paymentId);
    expect(marker).toMatchObject({
      refundOwedKey: seat.key,
      refundOwedPaise: OWED,
      refundOwedAttempts: 0,
    });
    expect(marker.refundOwedNextAt?.getTime()).toBeGreaterThan(before);
  });

  it("the figure arrives as 3,000: the 3,000 left is refunded exactly once, however often the close is replayed", async () => {
    const seat = await closedWithoutFigure();
    await retryAutoRefunds({ limit: 50 });

    await handleDisputeUpdated(seat.disputeId, "closed", null, null, 300_000);
    await handleDisputeUpdated(seat.disputeId, "closed", null, null, 300_000);
    expect(await markerOf(seat.paymentId)).toMatchObject({
      refundOwedKey: seat.key,
      refundOwedPaise: 300_000,
      refundOwedNextAt: null,
    });
    await retryAutoRefunds({ limit: 50 });
    await retryAutoRefunds({ limit: 50 });

    const refunds = await prisma.refund.findMany({
      where: { paymentId: seat.paymentId },
      select: { dedupeKey: true, amountPaise: true },
    });
    expect(refunds).toHaveLength(1);
    expect(refunds[0].dedupeKey).toBe(seat.key);
    expect(Number(refunds[0].amountPaise)).toBe(300_000);
    expect((await markerOf(seat.paymentId)).refundOwedKey).toBeNull();
  });

  it("no figure by day 7: one row for a person, raised once, and the marker is still held", async () => {
    const seat = await closedWithoutFigure();
    await retryAutoRefunds({ limit: 50 });
    const rowsAt = async (days: number) =>
      (await readStuckOwedRefunds(new Date(Date.now() + days * DAY_MS))).filter(
        (row) => row.paymentId === seat.paymentId,
      );

    expect(await rowsAt(6)).toHaveLength(0);
    const first = await rowsAt(8);
    await retryAutoRefunds({ limit: 50 });
    const again = await rowsAt(8);

    expect(first).toHaveLength(1);
    expect(again).toHaveLength(1);
    expect(again[0].id).toBe(first[0].id);
    expect(first[0].message).toContain("no figure has arrived in 7 days");
    expect(await markerOf(seat.paymentId)).toMatchObject({
      refundOwedKey: seat.key,
      refundOwedPaise: OWED,
    });
    expect(await refundedPaise(seat.paymentId)).toBe(0);
  });
});
