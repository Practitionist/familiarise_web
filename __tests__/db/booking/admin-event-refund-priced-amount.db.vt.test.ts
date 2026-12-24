/**
 * A whole-event refund above ₹25,000 runs at once with two ADMIN rows, on real Postgres through the real admin
 * route and the refund writer, and never pays more than its own seat plan priced: a plan that comes out lower
 * when it runs pays the lower figure and alerts once, and one that comes out higher is refused.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mockRefundAnswers } from "./harness-guard-mocks.vt";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import { largeActionAmountPaise } from "../../../lib/backoffice/large-action-digest";
import { assertMoneyOpsBudget } from "../../../lib/backoffice/money-limit";
import { handleRefundCreated } from "../../../app/api/webhooks/utils";
import { seedUser } from "../seed";
import { seedHost } from "./harness";
import { opsAdmin, refundDoor } from "./harness-edges.vt";
import { seedHeldSeat, seedWebinar } from "./harness-seats";
import { seatClassBuyer, seedClassUnderWay } from "./harness-class-series.vt";

const mockSentryMessage = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/observability/report", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/observability/report")>(
    "../../../lib/observability/report",
  )),
  reportSentryMessage: (...a: unknown[]) => mockSentryMessage(...a),
}));

import { POST as adminRefund } from "../../../app/api/admin/refunds/route";
import { POST as issueRefund } from "../../../app/api/admin/refunds/issue/route";

let admin = "";
beforeAll(async () => {
  admin = (await seedUser("ADMIN")).userId;
  // A second ADMIN row: no door may behave differently because of the count.
  await seedUser("ADMIN");
});
beforeEach(async () => {
  opsAdmin.id = admin;
  mockSentryMessage.mockClear();
  const writer = (await vi.importActual<
    typeof import("../../../lib/payments/operations/booking-refund")
  >("../../../lib/payments/operations/booking-refund")) as {
    refundBookingPayment: (...a: unknown[]) => unknown;
  };
  refundDoor.refundBookingPayment.mockReset();
  refundDoor.refundBookingPayment.mockImplementation(
    writer.refundBookingPayment,
  );
});

/** A ₹20,000 webinar with two paid seats. */
async function webinarOfTwo() {
  const webinar = await seedWebinar({ capacity: 20, price: 2_000_000 });
  const seat = () =>
    seedHeldSeat(webinar, {
      status: "SUCCEEDED",
      expiresAt: null,
      pricePaise: 2_000_000,
    });
  return { webinar, first: await seat(), second: await seat() };
}

/** The Ops panel's whole-event refund. */
const refundEvent = (body: { classId: string } | { webinarId: string }) =>
  adminRefund(
    new NextRequest("https://x.test/api/admin/refunds", {
      method: "POST",
      headers: { "Idempotency-Key": `event-${randomUUID()}` },
      body: JSON.stringify({
        ...body,
        reason: "the host never showed",
        confirm: "REFUND",
      }),
    }),
    { params: Promise.resolve({}) },
  );

/** The run's alerts that it paid less than was cleared. */
const belowClearedAlerts = () =>
  mockSentryMessage.mock.calls.filter(
    ([, opts]) => (opts as { op?: string }).op === "refund.event.below-cleared",
  );

const settledRefundsOf = async (paymentId: string) =>
  (
    await prisma.refund.findMany({
      where: { paymentId, status: "SUCCEEDED" },
      select: { amountPaise: true },
      orderBy: { createdAt: "asc" },
    })
  ).map((r) => Number(r.amountPaise));

it("a ₹40,000 whole-webinar refund runs at once and pays each seat in full, with no alert", async () => {
  const { webinar, first, second } = await webinarOfTwo();

  const res = await refundEvent({ webinarId: webinar.webinarId });

  expect(res.status).toBe(200);
  expect(await settledRefundsOf(first.payment.id)).toEqual([2_000_000]);
  expect(await settledRefundsOf(second.payment.id)).toEqual([2_000_000]);
  expect(belowClearedAlerts()).toEqual([]);
});

it("the audit row of a ₹40,000 whole-webinar refund says that the ₹20,000 Razorpay accepted as pending has not reached the payer", async () => {
  const { webinar } = await webinarOfTwo();
  mockRefundAnswers.push({
    status: "PENDING",
    refundId: `rfnd_dbtier_${randomUUID()}`,
  });

  expect((await refundEvent({ webinarId: webinar.webinarId })).status).toBe(
    200,
  );

  const row = await prisma.opsActionLog.findFirstOrThrow({
    where: { action: "refund.event", targetId: webinar.webinarId },
  });
  expect(row.after).toMatchObject({
    refundedPaise: 4_000_000,
    committedPaise: 4_000_000,
    committedPendingPaise: 2_000_000,
  });
  expect(largeActionAmountPaise(row)).toBe(4_000_000);
});

it("a whole-class refund is priced at the ₹30,000 its seat was not delivered, not the ₹40,000 paid, and pays exactly that at once", async () => {
  const shape = { price: 4_000_000, sessions: 8, delivered: 2 };
  const cls = await seedClassUnderWay(await seedHost(), shape);
  const seat = await seatClassBuyer(cls, shape);

  const res = await refundEvent({ classId: cls.classId });

  expect(res.status).toBe(200);
  expect(await settledRefundsOf(seat.paymentId)).toEqual([3_000_000]);
  expect(belowClearedAlerts()).toEqual([]);
});

/** A single-payment partial refund through the issue door. */
async function partialRefund(paymentId: string, amountPaise: number) {
  const res = await issueRefund(
    new NextRequest("https://x.test/api/admin/refunds/issue", {
      method: "POST",
      body: JSON.stringify({
        paymentId,
        amountPaise,
        idempotencyKey: randomUUID(),
        reason: "goodwill for a late start",
        confirm: "REFUND",
      }),
    }),
    { params: Promise.resolve({}) },
  );
  expect(res.status).toBe(200);
}

/** Runs `move` after the door has priced the refund and before its run reads the seat plan again. */
const betweenPricingAndRun = (move: () => Promise<void>) =>
  vi.mocked(assertMoneyOpsBudget, { deep: true }).mockImplementationOnce(move);

describe("a whole-webinar refund whose plan moves after it was priced", () => {
  it("priced at ₹40,000, run after a ₹5,000 partial refund, pays the ₹35,000 left and alerts once", async () => {
    const { webinar, first, second } = await webinarOfTwo();
    betweenPricingAndRun(() => partialRefund(first.payment.id, 500_000));

    const res = await refundEvent({ webinarId: webinar.webinarId });

    expect(res.status).toBe(200);
    expect(await settledRefundsOf(first.payment.id)).toEqual([
      500_000, 1_500_000,
    ]);
    expect(await settledRefundsOf(second.payment.id)).toEqual([2_000_000]);
    expect(belowClearedAlerts()).toEqual([
      [
        expect.any(String),
        expect.objectContaining({
          extra: expect.objectContaining({
            clearedPaise: 4_000_000,
            plannedPaise: 3_500_000,
          }),
        }),
      ],
    ]);
  });

  it("priced at ₹35,000 while ₹5,000 was pending is refused when that refund fails before the run, moving nothing", async () => {
    const { webinar, first, second } = await webinarOfTwo();
    const gatewayId = `rfnd_dbtier_${randomUUID()}`;
    mockRefundAnswers.push({ status: "PENDING", refundId: gatewayId });
    await partialRefund(first.payment.id, 500_000);
    betweenPricingAndRun(async () => {
      await handleRefundCreated(
        gatewayId,
        first.payment.paymentIntent,
        500_000,
        "INR",
        "failed",
      );
    });

    const res = await refundEvent({ webinarId: webinar.webinarId });

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      code: "REFUND_QUOTE_CHANGED",
      clearedPaise: 3_500_000,
      quotePaise: 4_000_000,
    });
    expect(
      await prisma.refund.count({
        where: { paymentId: { in: [first.payment.id, second.payment.id] } },
      }),
    ).toBe(1);
    expect(await settledRefundsOf(first.payment.id)).toEqual([]);
    expect(await settledRefundsOf(second.payment.id)).toEqual([]);
    expect(
      await prisma.payment.count({
        where: {
          id: { in: [first.payment.id, second.payment.id] },
          refundOwedKey: { not: null },
        },
      }),
    ).toBe(0);
  });
});
