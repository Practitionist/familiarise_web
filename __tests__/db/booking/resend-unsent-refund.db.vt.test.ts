/**
 * A refund whose reservation committed while its gateway request never arrived goes out again as the same request
 * under the same key, once the capture's complete listing proves the gateway holds no such refund. Real Postgres,
 * the real refund writer and the real job; the gateway is a fake answering by key.
 */
import { beforeEach, expect, it, vi } from "vitest";
import "./harness-cancel-route.vt";
import "./harness-incident-walk.vt";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { quietRefundDiscovery } from "../../fixtures/quiet-discovery.vt";
import { HOUR_MS, seedHost } from "./harness";
import { seatClassBuyer, seedClassUnderWay } from "./harness-class-series.vt";
import { refundDoor } from "./harness-edges.vt";
import {
  EIGHT_SESSIONS_TWO_HELD,
  openTwentyDaysAhead,
  paidClassSeat,
} from "./harness-release-doors.vt";
import { UNIT } from "./harness-sold-seats.vt";
import { gatewayKeysForSuite } from "./harness-webhook.vt";

type GatewayRefund = {
  id: string;
  amount: number;
  currency: string;
  status: string;
  notes: Record<string, unknown>;
};
type Request = { url: string; key: string; body: string };

/** The fake gateway: what it was sent, what it holds, and how it answers next. */
const mockGateway = vi.hoisted(() => ({
  capture: { id: "", status: "captured", amount: 0 },
  sent: [] as Request[],
  refunds: [] as GatewayRefund[],
  /** The connection drops before the request arrives. */
  unreachable: false,
  refuses: null as { status: number; description: string } | null,
  captureRead: true,
}));

vi.mock("razorpay", () => ({
  default: vi.fn().mockImplementation(function () {
    return {
      orders: {
        fetchPayments: async () => ({
          count: 1,
          items: [{ ...mockGateway.capture, currency: "INR" }],
        }),
      },
      payments: {
        fetch: async (id: string) => {
          if (!mockGateway.captureRead) throw new Error("socket hang up");
          return {
            ...mockGateway.capture,
            id,
            order_id: "order_dbtier",
            currency: "INR",
            notes: {},
          };
        },
        fetchMultipleRefund: async (
          _id: string,
          page: { count: number; skip: number },
        ) => ({
          items: mockGateway.refunds.slice(page.skip, page.skip + page.count),
        }),
      },
    };
  }),
}));
vi.mock("../../../lib/novu/service", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module.vt")>(
      "../../fixtures/noop-module.vt",
    )
  ).noopModule(),
);
vi.mock("../../../lib/novu/stage-then-attempt", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).noFlushMock(),
);
vi.mock("../../../lib/email/render", () => ({
  __esModule: true,
  renderEmail: async () => ({ html: "<p>rendered</p>", text: "rendered" }),
}));
vi.mock("../../../lib/payments/discovery/refund-discovery", () => ({
  discoverGatewayRefunds: async () => quietRefundDiscovery(),
}));
vi.mock("../../../lib/cron/with-cron-lock", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/cron/with-cron-lock")>(
    "../../../lib/cron/with-cron-lock",
  )),
  withCronLock: (
    await vi.importActual<typeof import("../../fixtures/lock-mocks.vt")>(
      "../../fixtures/lock-mocks.vt",
    )
  ).runWithLease,
}));

import { moveClassSessions } from "../../../lib/booking/class-session-move";
import { giveUpMovedSession } from "../../../lib/booking/moved-session-share";
import { refundLateCapture } from "../../../lib/payments/webhooks/handlers";
import { reconcilePendingRefunds } from "../../../scripts/refunds/reconcile-pending-refunds";

const writer = await vi.importActual<
  typeof import("../../../lib/payments/operations/booking-refund")
>("../../../lib/payments/operations/booking-refund");

const PRICE = 400_000;
const PART = 100_000;

/** The gateway's refund endpoint: one refund per key, however often it is sent. */
const answer = async (
  url: string | URL | globalThis.Request,
  init?: RequestInit,
) => {
  const key = new Headers(init?.headers).get("X-Refund-Idempotency") ?? "";
  mockGateway.sent.push({ url: String(url), key, body: String(init?.body) });
  if (mockGateway.unreachable) throw new TypeError("fetch failed");
  if (mockGateway.refuses) {
    return new Response(
      JSON.stringify({
        error: {
          code: "BAD_REQUEST_ERROR",
          description: mockGateway.refuses.description,
        },
      }),
      { status: mockGateway.refuses.status },
    );
  }
  const body = JSON.parse(String(init?.body));
  const known = mockGateway.refunds.find((r) => r.notes.reservationId === key);
  const refund = known ?? {
    id: `rfnd_dbtier_${randomUUID()}`,
    amount: body.amount,
    currency: "INR",
    status: "processed",
    notes: body.notes,
  };
  if (!known) mockGateway.refunds.push(refund);
  return new Response(JSON.stringify(refund), { status: 200 });
};

gatewayKeysForSuite(answer as typeof fetch);
beforeEach(async () => {
  Object.assign(mockGateway, {
    capture: {
      id: `pay_${randomUUID().slice(0, 14).replace("-", "")}`,
      status: "captured",
      amount: PRICE,
    },
    sent: [],
    refunds: [],
    unreachable: false,
    refuses: null,
    captureRead: true,
  });
  refundDoor.refundBookingPayment.mockReset();
  refundDoor.refundBookingPayment.mockImplementation(
    writer.refundBookingPayment,
  );
  // Only this case's reservation is in the job's bounded read.
  await prisma.refund.updateMany({
    where: { status: "PENDING" },
    data: { status: "CANCELLED" },
  });
});

/** The payment names the fake gateway's capture. */
const onCapture = (paymentId: string) =>
  prisma.payment.update({
    where: { id: paymentId },
    data: { gatewayPaymentId: mockGateway.capture.id },
  });

/** A class seat paid ₹4,000 whose ₹1,000 refund was reserved `hours` ago and never reached the gateway. */
async function unsentRefund(hours = 2, send?: (paymentId: string) => unknown) {
  const shape = { price: PRICE, sessions: 4, delivered: 1 };
  const cls = await seedClassUnderWay(await seedHost(), shape);
  const { paymentId } = await seatClassBuyer(cls, shape);
  await onCapture(paymentId);
  mockGateway.unreachable = true;
  await expect(
    send?.(paymentId) ??
      writer.refundBookingPayment({
        paymentId,
        amountPaise: PART,
        reason: "one session's share",
        dedupeKey: `ops:${randomUUID()}`,
        initiatedByUserId: null,
      }),
  ).rejects.toThrow();
  mockGateway.unreachable = false;
  const refund = await reservedAgo(paymentId, hours);
  return { paymentId, refundRowId: refund.id };
}

/** Ages the payment's one reservation. */
async function reservedAgo(paymentId: string, hours: number) {
  const row = await prisma.refund.findFirstOrThrow({
    where: { paymentId },
    select: { id: true, status: true },
  });
  expect(row.status).toBe("PENDING");
  return prisma.refund.update({
    where: { id: row.id },
    data: { createdAt: new Date(Date.now() - hours * HOUR_MS) },
  });
}

const refundsOf = (paymentId: string) =>
  prisma.refund.findMany({
    where: { paymentId },
    select: { id: true, status: true, refundId: true, cascadedAt: true },
  });

it.each([
  ["a booking refund", undefined],
  [
    "a late-capture refund, which carries a receipt",
    (paymentId: string) =>
      refundLateCapture({
        paymentId,
        releasedBy: "expiry sweep",
        gatewayPaymentId: mockGateway.capture.id,
      }),
  ],
])(
  "%s goes out again as the same bytes under its own key, and settles once",
  async (_name, send) => {
    const { paymentId, refundRowId } = await unsentRefund(2, send);

    const run = await reconcilePendingRefunds({ limit: 10 });

    expect(run).toMatchObject({ errors: [], resentCount: 1 });
    const [first, again] = mockGateway.sent;
    expect(mockGateway.sent).toHaveLength(2);
    expect(again).toEqual(first);
    expect(again?.key).toBe(refundRowId);
    expect(await refundsOf(paymentId)).toEqual([
      {
        id: refundRowId,
        status: "SUCCEEDED",
        refundId: mockGateway.refunds[0]?.id,
        cascadedAt: expect.any(Date),
      },
    ]);

    await reconcilePendingRefunds({ limit: 10 });
    expect(mockGateway.sent).toHaveLength(2);
    expect(mockGateway.refunds).toHaveLength(1);
  },
);

it("two runs at once send it once", async () => {
  const { paymentId } = await unsentRefund();

  await Promise.all([
    reconcilePendingRefunds({ limit: 10 }),
    reconcilePendingRefunds({ limit: 10 }),
  ]);

  expect(mockGateway.sent).toHaveLength(2);
  expect(await refundsOf(paymentId)).toMatchObject([{ status: "SUCCEEDED" }]);
});

const DISPUTE = {
  reason: "fraudulent",
  paymentGateway: "RAZORPAY" as const,
};

it.each<[string, number, (paymentId: string) => unknown]>([
  ["in its first hour", 0.5, () => {}],
  ["in the last hour of its window", 23.5, () => {}],
  [
    "while a refund of the same amount carries no reservation",
    2,
    () =>
      mockGateway.refunds.push({
        id: "rfnd_unnamed",
        amount: PART,
        currency: "INR",
        status: "processed",
        notes: {},
      }),
  ],
  [
    "while the listing runs past its page bound",
    2,
    () => {
      mockGateway.refunds = Array.from({ length: 500 }, (_, i) => ({
        id: `rfnd_other${i}`,
        amount: 1,
        currency: "INR",
        status: "processed",
        notes: { reservationId: randomUUID() },
      }));
    },
  ],
  [
    "while these keys cannot read the capture",
    2,
    () => {
      mockGateway.captureRead = false;
    },
  ],
  [
    "while the bank still decides a dispute on the payment",
    2,
    (paymentId) =>
      prisma.dispute.create({
        data: {
          ...DISPUTE,
          disputeId: `disp_dbtier_${randomUUID()}`,
          paymentId,
          amountPaise: BigInt(PART),
          status: "NEEDS_RESPONSE",
        },
      }),
  ],
])(
  "nothing goes out %s, and the refund stays pending",
  async (_when, hours, given) => {
    const { paymentId } = await unsentRefund(hours);
    await given(paymentId);

    const run = await reconcilePendingRefunds({ limit: 10 });

    expect(run.resentCount).toBe(0);
    expect(mockGateway.sent).toHaveLength(1);
    expect(await refundsOf(paymentId)).toMatchObject([{ status: "PENDING" }]);
  },
);

it("nothing goes out when the order's captured payment is not the listed one", async () => {
  const { paymentId } = await unsentRefund();
  await prisma.payment.update({
    where: { id: paymentId },
    data: { gatewayPaymentId: `pay_${randomUUID().slice(0, 12)}` },
  });

  await reconcilePendingRefunds({ limit: 10 });

  expect(mockGateway.sent).toHaveLength(1);
  expect(await refundsOf(paymentId)).toMatchObject([{ status: "PENDING" }]);
});

it("a refused resend stays pending, and is failed for the usual hand-over after 24 hours without another request", async () => {
  const { paymentId, refundRowId } = await unsentRefund();
  mockGateway.refuses = { status: 400, description: "insufficient balance" };

  const run = await reconcilePendingRefunds({ limit: 10 });

  expect(run).toMatchObject({ errors: [], failedCount: 0, resentCount: 0 });
  expect(mockGateway.sent).toHaveLength(2);
  expect(await refundsOf(paymentId)).toMatchObject([{ status: "PENDING" }]);

  mockGateway.refuses = null;
  await prisma.refund.update({
    where: { id: refundRowId },
    data: { createdAt: new Date(Date.now() - 25 * HOUR_MS) },
  });
  expect(await reconcilePendingRefunds({ limit: 10 })).toMatchObject({
    failedCount: 1,
    resentCount: 0,
  });
  expect(mockGateway.sent).toHaveLength(2);
  expect(await refundsOf(paymentId)).toMatchObject([{ status: "FAILED" }]);
});

it("a learner's share of a moved session stays claimed while its refund is recovered, though the session starts meanwhile", async () => {
  const { host, cls, seat } = await paidClassSeat(EIGHT_SESSIONS_TWO_HELD);
  await onCapture(seat.paymentId);
  const session3 = cls.occurrenceIds[2];
  const { hosted, startsAt } = await openTwentyDaysAhead(host, cls);
  await moveClassSessions({
    hosted,
    moves: [{ occurrenceId: session3, startsAt }],
    actorUserId: host.userId,
  });
  const giveUp = () =>
    giveUpMovedSession({
      appointmentId: cls.appointmentId,
      occurrenceId: session3,
      userId: seat.userId,
      shown: { amountPaise: UNIT, credit: false },
    });
  mockGateway.unreachable = true;
  await giveUp().catch(() => null);
  mockGateway.unreachable = false;
  const { id } = await reservedAgo(seat.paymentId, 2);
  // Asking again answers the refund on its way, never a second one.
  expect(await giveUp()).toMatchObject({ refundId: id, status: "PENDING" });
  await prisma.appointmentOccurrence.update({
    where: { id: session3 },
    data: {
      startsAt: new Date(Date.now() - 10 * 60_000),
      endsAt: new Date(Date.now() + 50 * 60_000),
    },
  });

  await reconcilePendingRefunds({ limit: 10 });

  expect(await refundsOf(seat.paymentId)).toMatchObject([
    { id, status: "SUCCEEDED" },
  ]);
  expect(mockGateway.refunds.map((r) => r.amount)).toEqual([UNIT]);
  expect(
    await prisma.appointmentParticipant.count({
      where: { paymentId: seat.paymentId, status: "CONFIRMED" },
    }),
  ).toBe(1);
});
