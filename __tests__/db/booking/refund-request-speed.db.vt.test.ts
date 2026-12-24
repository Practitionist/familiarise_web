/**
 * Every refund a booking door sends asks Razorpay for normal speed, read off the HTTP request on real rows: the
 * booking front door (booking, ops, support and owed refunds) and the late-capture refund, which adds a receipt.
 * The idempotency key is the refund's own reserved row, so no request reuses a key an earlier request was sent under.
 */
import { beforeEach, expect, it, vi } from "vitest";
import "./harness-cancel-route.vt";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { refundLateCapture } from "../../../lib/payments/webhooks/handlers";
import { seedHost } from "./harness";
import { seatClassBuyer, seedClassUnderWay } from "./harness-class-series.vt";
import { refundDoor } from "./harness-edges.vt";
import { gatewayKeysForSuite } from "./harness-webhook.vt";

vi.mock("razorpay", () => ({
  default: vi.fn().mockImplementation(function () {
    return {
      orders: {
        fetchPayments: async () => ({
          count: 1,
          items: [{ id: "pay_dbtierSpeed01", status: "captured" }],
        }),
      },
      payments: {},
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

const writer = (await vi.importActual<
  typeof import("../../../lib/payments/operations/booking-refund")
>(
  "../../../lib/payments/operations/booking-refund",
)) as typeof import("../../../lib/payments/operations/booking-refund");

const SHAPE = { price: 400_000, sessions: 4, delivered: 1 };

type Sent = { url: string; key: string; body: Record<string, unknown> };
const sent: Sent[] = [];

/** The gateway: records each refund request and answers it pending, as a normal-speed refund is. */
const gateway = async (url: string | URL | Request, init?: RequestInit) => {
  const key = new Headers(init?.headers).get("X-Refund-Idempotency") ?? "";
  const body: Record<string, unknown> = JSON.parse(String(init?.body));
  sent.push({ url: String(url), key, body });
  return new Response(
    JSON.stringify({
      id: `rfnd_dbtier_${randomUUID()}`,
      amount: body.amount,
      currency: "inr",
      status: "pending",
      notes: body.notes,
    }),
    { status: 200 },
  );
};

gatewayKeysForSuite(gateway as typeof fetch);
// The late-capture refund reaches the gateway through the booking front door, so both run the real writer.
beforeEach(() => {
  sent.length = 0;
  refundDoor.refundBookingPayment.mockReset();
  refundDoor.refundBookingPayment.mockImplementation(
    writer.refundBookingPayment,
  );
});

async function paidSeat() {
  const cls = await seedClassUnderWay(await seedHost(), SHAPE);
  return seatClassBuyer(cls, SHAPE);
}

it.each([
  [
    "the booking front door",
    (paymentId: string) =>
      refundDoor.refundBookingPayment({
        paymentId,
        reason: "learner asked for a refund",
        dedupeKey: `ops:${randomUUID()}`,
        initiatedByUserId: null,
      }),
    {},
  ],
  [
    "the late-capture refund",
    (paymentId: string) =>
      refundLateCapture({
        paymentId,
        releasedBy: "expiry sweep",
        gatewayPaymentId: "pay_dbtierSpeed01",
      }),
    { receipt: "late_capture_pay_dbtierSpeed01" },
  ],
])(
  "%s asks for normal speed under its reserved row's key",
  async (_door, refund, extra) => {
    const seat = await paidSeat();

    await refund(seat.paymentId);

    const reserved = await prisma.refund.findMany({
      where: { paymentId: seat.paymentId },
      select: { id: true },
    });
    expect(sent).toEqual([
      {
        url: "https://api.razorpay.com/v1/payments/pay_dbtierSpeed01/refund",
        key: reserved[0]?.id,
        body: expect.objectContaining({
          amount: SHAPE.price,
          speed: "normal",
          ...extra,
        }),
      },
    ]);
    expect(reserved).toHaveLength(1);
  },
);
