/**
 * The refund door's bind race on real Postgres: a hand refund of ₹1,500 settles
 * the ₹1,500 owed on a ₹4,000 payment, and the gateway's webhook row for that
 * refund is already stored FAILED when the door binds. What the door does with
 * the owed refund follows what the gateway answered the door, not the stored
 * status:
 *  - processed: the refund went out, so it settles once and nothing is owed again;
 *  - failed: the owed refund is given back once, and the sweep pays it once;
 *  - pending: the row is revived to PENDING and nothing is given back, so the
 *    gateway's later answer settles it: failed gives the owed refund back
 *    once, processed settles it once;
 *  - processed with a crash before the settle: the revived row stays PENDING
 *    for the webhook or the reconcile pass.
 * Each answer is replayed by its webhook, then swept twice.
 */
import { describe, expect, it, vi } from "vitest";
import "./harness-cancel-route.vt";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { seedHost } from "./harness";
import { seatClassBuyer, seedClassUnderWay } from "./harness-class-series.vt";
import { refundOnRowsEachTest } from "./harness-refunds.vt";

type GatewayStatus = "SUCCEEDED" | "FAILED" | "PENDING";

/** The gateway's refund call: the webhook rows for this refund commit first, then it answers. */
const mockGateway: {
  answer: GatewayStatus;
  refundId: string;
  before: () => Promise<void>;
} = vi.hoisted(() => ({
  answer: "SUCCEEDED",
  refundId: "",
  before: async () => undefined,
}));
vi.mock("../../../lib/payments/index", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/payments/index")>(
    "../../../lib/payments/index",
  )),
  createRefund: async (params: { amount?: number }) => {
    await mockGateway.before();
    return {
      refundId: mockGateway.refundId,
      amount: params.amount ?? 0,
      currency: "INR",
      status: mockGateway.answer,
    };
  },
}));

/** A crash between the retirement's commit and the late settle, once. */
const mockCrash = vi.hoisted(() => ({ beforeSettle: false }));
vi.mock("../../../lib/payments/operations/refund-placeholder", async () => {
  const actual = await vi.importActual<
    typeof import("../../../lib/payments/operations/refund-placeholder")
  >("../../../lib/payments/operations/refund-placeholder");
  return {
    ...actual,
    settleAdoptedLateSuccess: async (
      ...args: Parameters<typeof actual.settleAdoptedLateSuccess>
    ) => {
      if (mockCrash.beforeSettle) {
        mockCrash.beforeSettle = false;
        throw new Error("instance recycled");
      }
      return actual.settleAdoptedLateSuccess(...args);
    },
  };
});

import { refundPayment } from "../../../lib/payments/operations/refund";
import { handleRefundCreated } from "../../../app/api/webhooks/utils";
import { retryAutoRefunds } from "../../../scripts/payments/retry-auto-refunds";

const PRICE = 400_000;
const OWED = 150_000;

refundOnRowsEachTest();

/** A ₹4,000 class seat owing ₹1,500, whose hand refund races a webhook row already FAILED. */
async function owingSeat() {
  const host = await seedHost();
  const shape = { price: PRICE, sessions: 4, delivered: 1 };
  const cls = await seedClassUnderWay(host, shape);
  const seat = await seatClassBuyer(cls, shape);
  await prisma.payment.update({
    where: { id: seat.paymentId },
    data: {
      refundOwedKey: `occ:dbtier:pay:${seat.paymentId}`,
      refundOwedPaise: BigInt(OWED),
      refundOwedReason: "session refund",
      refundOwedAt: new Date(Date.now() - 20 * 60_000),
    },
  });
  const payment = await prisma.payment.findUniqueOrThrow({
    where: { id: seat.paymentId },
    select: { id: true, paymentIntent: true },
  });
  const refundId = `rfnd_dbtier_${randomUUID()}`;
  const webhook = (status: string) =>
    handleRefundCreated(refundId, payment.paymentIntent, OWED, "INR", status);
  mockGateway.refundId = refundId;
  mockGateway.before = async () => {
    // The gateway's own events, keyed on the real refund id, commit before the door binds it.
    await webhook("pending");
    await webhook("failed");
  };
  const status = async () =>
    (
      await prisma.refund.findUniqueOrThrow({
        where: { refundId },
        select: { status: true },
      })
    ).status;
  return { paymentId: payment.id, webhook, status };
}

const handRefund = (paymentId: string) =>
  refundPayment({
    paymentId,
    amountPaise: OWED,
    reason: "ops refund: owed session refund",
    initiatedByUserId: null,
    dedupeKey: `ops:${randomUUID()}`,
    settlesOwedByHand: true,
  });

/** Refunds that moved or are moving money, as amounts. */
const movedOf = async (paymentId: string) =>
  (
    await prisma.refund.findMany({
      where: { paymentId, status: { in: ["SUCCEEDED", "PENDING"] } },
      select: { amountPaise: true },
    })
  ).map((r) => Number(r.amountPaise));

const markerOf = (paymentId: string) =>
  prisma.payment.findUniqueOrThrow({
    where: { id: paymentId },
    select: { refundOwedKey: true, refundOwedPaise: true },
  });

async function sweepTwice(paymentId: string) {
  await prisma.payment.updateMany({
    where: { id: paymentId, refundOwedKey: { not: null } },
    // Past the grace and any backoff a counted failure set.
    data: {
      refundOwedAt: new Date(Date.now() - 20 * 60_000),
      refundOwedNextAt: null,
    },
  });
  await retryAutoRefunds({ limit: 50 });
  await retryAutoRefunds({ limit: 50 });
}

describe("a hand refund that settled an owed refund, adopting a webhook row stored FAILED", () => {
  it("the gateway says processed: one ₹1,500 refund in all, and nothing is owed again", async () => {
    mockGateway.answer = "SUCCEEDED";
    const seat = await owingSeat();

    await handRefund(seat.paymentId);
    await sweepTwice(seat.paymentId);
    await seat.webhook("processed");
    await sweepTwice(seat.paymentId);

    expect(await movedOf(seat.paymentId)).toEqual([OWED]);
    expect((await markerOf(seat.paymentId)).refundOwedKey).toBeNull();
  });

  it("the gateway says failed: the ₹1,500 is owed again once, and the sweep pays it once", async () => {
    mockGateway.answer = "FAILED";
    const seat = await owingSeat();

    await expect(handRefund(seat.paymentId)).rejects.toThrow();
    expect((await markerOf(seat.paymentId)).refundOwedPaise).toBe(OWED);
    await seat.webhook("failed");
    expect((await markerOf(seat.paymentId)).refundOwedPaise).toBe(OWED);
    await sweepTwice(seat.paymentId);

    expect(await movedOf(seat.paymentId)).toEqual([OWED]);
    expect((await markerOf(seat.paymentId)).refundOwedKey).toBeNull();
  });

  it("the gateway says pending, then processes it: the row waits as PENDING, nothing is owed again, and it settles once", async () => {
    mockGateway.answer = "PENDING";
    const seat = await owingSeat();

    await handRefund(seat.paymentId);
    await seat.webhook("pending");
    await sweepTwice(seat.paymentId);

    expect(await seat.status()).toBe("PENDING");
    expect((await markerOf(seat.paymentId)).refundOwedKey).toBeNull();

    await seat.webhook("processed");
    await seat.webhook("processed");
    await sweepTwice(seat.paymentId);

    expect(await seat.status()).toBe("SUCCEEDED");
    expect(await movedOf(seat.paymentId)).toEqual([OWED]);
    expect((await markerOf(seat.paymentId)).refundOwedKey).toBeNull();
  });

  it("the gateway says pending, then fails it: the ₹1,500 is owed again once, and the sweep pays it once", async () => {
    mockGateway.answer = "PENDING";
    const seat = await owingSeat();

    await handRefund(seat.paymentId);
    await seat.webhook("failed");
    await seat.webhook("failed");

    expect((await markerOf(seat.paymentId)).refundOwedPaise).toBe(OWED);
    await sweepTwice(seat.paymentId);
    expect(await movedOf(seat.paymentId)).toEqual([OWED]);
    expect((await markerOf(seat.paymentId)).refundOwedKey).toBeNull();
  });

  it("the gateway says processed and the door dies before the settle: the row is left PENDING, nothing is owed again, and the webhook settles it once", async () => {
    mockGateway.answer = "SUCCEEDED";
    mockCrash.beforeSettle = true;
    const seat = await owingSeat();

    await expect(handRefund(seat.paymentId)).rejects.toThrow(
      "instance recycled",
    );
    expect(await seat.status()).toBe("PENDING");
    await sweepTwice(seat.paymentId);
    expect((await markerOf(seat.paymentId)).refundOwedKey).toBeNull();

    await seat.webhook("processed");
    await seat.webhook("processed");
    await sweepTwice(seat.paymentId);

    expect(await movedOf(seat.paymentId)).toEqual([OWED]);
    expect((await markerOf(seat.paymentId)).refundOwedKey).toBeNull();
  });
});
