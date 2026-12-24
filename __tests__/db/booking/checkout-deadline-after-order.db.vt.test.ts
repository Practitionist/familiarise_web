/**
 * Past the 22 s request deadline a checkout keeps nothing it wrote, even once
 * its gateway order exists: no PENDING row and no hold stay, the minted order
 * is left on an EXPIRED tombstone for a late capture, and the same key's retry
 * books once. A seat's commit ends 6 s early, for its mint and fill.
 */
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { futureAt, seedHost } from "./harness";
import {
  consultationCheckout,
  publishEveryHour,
  seedBuyer,
  seedConsultationPlan,
} from "./harness-host";
import {
  closeUnpaidSeatOrdersAfterAll,
  liveSeatCount,
  seatCheckoutInput,
  seedSeatBuyer,
  seedWebinar,
} from "./harness-seats";

/** How long the commit stalls inside its transaction before writing the payment row. */
const mockStall = vi.hoisted(() => ({ ms: 0 }));
vi.mock("../../../lib/payments/checkout/commit/payment-row", async () => {
  const actual = await vi.importActual<
    typeof import("../../../lib/payments/checkout/commit/payment-row")
  >("../../../lib/payments/checkout/commit/payment-row");
  return {
    ...actual,
    writeCheckoutPayment: async (
      ...args: Parameters<typeof actual.writeCheckoutPayment>
    ) => {
      if (mockStall.ms > 0) {
        await new Promise((resolve) => setTimeout(resolve, mockStall.ms));
      }
      return actual.writeCheckoutPayment(...args);
    },
  };
});
vi.mock("../../../lib/payments/index", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).orderGatewayMock(),
);
vi.mock("../../../lib/compliance/dpdp", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).consentGrantedMock(),
);
vi.mock("../../../lib/novu", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module.vt")>(
      "../../fixtures/noop-module.vt",
    )
  ).noopModule(),
);

import { handleCheckout } from "../../../lib/payments/checkout";
import {
  CheckoutDeadlineError,
  type CheckoutDeadline,
} from "../../../lib/payments/checkout/request-deadline";
import { isTransactionExpired } from "../../../lib/db/pg-errors";
import {
  GatewayCallTimeoutError,
  PaymentError,
} from "../../../lib/payments/core/types";

const { createPaymentIntent, cancelPaymentIntent } =
  (await import("../../../lib/payments/index")) as unknown as {
    createPaymentIntent: Mock;
    cancelPaymentIntent: Mock;
  };

const seatAppointments = closeUnpaidSeatOrdersAfterAll();

beforeEach(() => {
  mockStall.ms = 0;
});

/** A request deadline a case moves when the gateway answers, as a slow gateway would leave it. */
function movableDeadline(): CheckoutDeadline {
  const deadline: CheckoutDeadline = Object.assign(
    () => Date.now() >= deadline.until,
    { checksUntil: Date.now() + 60_000, until: Date.now() + 60_000 },
  );
  return deadline;
}

/** The gateway answers with an order, leaving the request `leftMs` of its deadline. */
function orderAnsweredLeaving(deadline: CheckoutDeadline, leftMs: number) {
  const orderId = `order_${randomUUID()}`;
  createPaymentIntent.mockImplementationOnce(async () => {
    deadline.until = Date.now() + leftMs;
    return { id: orderId, client_secret: null };
  });
  return orderId;
}

const gatewayTimeout = () =>
  new PaymentError(
    "Failed to create payment order",
    "UNKNOWN_ERROR",
    "RAZORPAY",
    new GatewayCallTimeoutError("orders.create", 6_000),
  );

async function seedConsultation() {
  const host = await seedHost();
  await publishEveryHour(host);
  const plan = await seedConsultationPlan(host, "Deadline consultation");
  const buyer = await seedBuyer();
  return { host, plan, buyer };
}

/** What the buyer's checkout left: their payment rows and the consultations holding the host's time. */
async function leftBehind(userId: string, learnerProfileId: string) {
  return {
    payments: await prisma.payment.findMany({
      where: { userId },
      select: { paymentIntent: true, paymentStatus: true },
    }),
    holds: await prisma.consultation.count({
      where: { requestedById: learnerProfileId },
    }),
  };
}

describe("a card checkout whose gateway order already exists", () => {
  it("with under 2 s left for the commit writes nothing but the order's EXPIRED tombstone; the retry books once", async () => {
    const { plan, buyer } = await seedConsultation();
    const key = `card-${randomUUID()}`;
    const input = consultationCheckout(plan.id, futureAt(5, 9), key);
    const deadline = movableDeadline();
    const orderId = orderAnsweredLeaving(deadline, 1_500);

    await expect(
      handleCheckout(input, buyer.userId, false, {}, deadline),
    ).rejects.toBeInstanceOf(CheckoutDeadlineError);

    expect(await leftBehind(buyer.userId, buyer.learnerProfileId)).toEqual({
      payments: [{ paymentIntent: orderId, paymentStatus: "EXPIRED" }],
      holds: 0,
    });
    expect(cancelPaymentIntent).toHaveBeenCalledWith(orderId);

    const retried = await handleCheckout(input, buyer.userId);

    const pending = await prisma.payment.findMany({
      where: { userId: buyer.userId, paymentStatus: "PENDING" },
      select: { paymentIntent: true, clientIdempotencyKey: true },
    });
    expect(pending).toEqual([
      { paymentIntent: retried.paymentIntent?.id, clientIdempotencyKey: key },
    ]);
  });

  it("whose transaction outruns the deadline is rolled back: no PENDING row and no hold", async () => {
    const { plan, buyer } = await seedConsultation();
    const deadline = movableDeadline();
    const orderId = orderAnsweredLeaving(deadline, 4_000);
    // The commit's run gets 2 s of the 4 s; it stalls past that before its payment write.
    mockStall.ms = 4_500;

    const failure = await handleCheckout(
      consultationCheckout(plan.id, futureAt(5, 11), `slow-${randomUUID()}`),
      buyer.userId,
      false,
      {},
      deadline,
    ).catch((error: unknown) => error);

    expect(isTransactionExpired(failure)).toBe(true);
    expect(await leftBehind(buyer.userId, buyer.learnerProfileId)).toEqual({
      payments: [{ paymentIntent: orderId, paymentStatus: "EXPIRED" }],
      holds: 0,
    });
  }, 30_000);
});

it("a gateway order that answers after its wait leaves no row and no hold to sweep", async () => {
  const { plan, buyer } = await seedConsultation();
  createPaymentIntent.mockRejectedValueOnce(gatewayTimeout());

  await expect(
    handleCheckout(
      consultationCheckout(plan.id, futureAt(5, 13), `late-${randomUUID()}`),
      buyer.userId,
    ),
  ).rejects.toBeInstanceOf(CheckoutDeadlineError);

  expect(await leftBehind(buyer.userId, buyer.learnerProfileId)).toEqual({
    payments: [],
    holds: 0,
  });
});

it("a paid seat whose order does not answer in time releases the seat; the next attempt takes it once", async () => {
  const webinar = await seedWebinar({ capacity: 20 });
  seatAppointments.push(webinar.appointmentId);
  const buyer = await seedSeatBuyer();
  createPaymentIntent.mockRejectedValueOnce(gatewayTimeout());

  await expect(
    handleCheckout(
      seatCheckoutInput(webinar, `seat-${randomUUID()}`),
      buyer.userId,
    ),
  ).rejects.toBeInstanceOf(CheckoutDeadlineError);

  expect(await liveSeatCount(webinar.appointmentId)).toBe(0);
  expect(
    await prisma.payment.count({
      where: { userId: buyer.userId, paymentStatus: "PENDING" },
    }),
  ).toBe(0);

  // The released row keeps its key, so the next attempt is a fresh one.
  await handleCheckout(
    seatCheckoutInput(webinar, `seat-${randomUUID()}`),
    buyer.userId,
  );

  expect(await liveSeatCount(webinar.appointmentId)).toBe(1);
});

it("a paid seat whose commit the deadline refuses writes nothing, so the same key's retry books the seat", async () => {
  const webinar = await seedWebinar({ capacity: 20 });
  seatAppointments.push(webinar.appointmentId);
  const buyer = await seedSeatBuyer();
  const key = `seat-late-${randomUUID()}`;
  // 5.5 s left: under the 6 s the seat's mint and fill keep after its commit.
  const deadline = movableDeadline();
  deadline.until = Date.now() + 5_500;
  const ordersBefore = createPaymentIntent.mock.calls.length;

  await expect(
    handleCheckout(
      seatCheckoutInput(webinar, key),
      buyer.userId,
      false,
      {},
      deadline,
    ),
  ).rejects.toBeInstanceOf(CheckoutDeadlineError);

  expect(await prisma.payment.count({ where: { userId: buyer.userId } })).toBe(
    0,
  );
  expect(await liveSeatCount(webinar.appointmentId)).toBe(0);
  expect(createPaymentIntent.mock.calls.length).toBe(ordersBefore);

  await handleCheckout(seatCheckoutInput(webinar, key), buyer.userId);

  expect(await liveSeatCount(webinar.appointmentId)).toBe(1);
  expect(
    await prisma.payment.findMany({
      where: { userId: buyer.userId },
      select: { paymentStatus: true, clientIdempotencyKey: true },
    }),
  ).toEqual([{ paymentStatus: "PENDING", clientIdempotencyKey: key }]);
});
