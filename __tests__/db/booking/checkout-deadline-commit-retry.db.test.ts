/**
 * On a rail that mints no order first, each Serializable retry of the commit
 * re-checks the request deadline. It only runs after Postgres rolled the
 * earlier attempt back, so a stop there leaves nothing that attempt wrote.
 */
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import {
  liveSeatCount,
  seatCheckoutInput,
  seedSeatBuyer,
  seedWebinar,
} from "./harness-seats";

/** The commit's attempts: the first writes its payment row, then loses a write conflict. */
const mockAttempts = { written: [] as string[], deadlinePassed: false };
jest.mock("../../../lib/payments/checkout/commit/payment-row", () => {
  const actual = jest.requireActual(
    "../../../lib/payments/checkout/commit/payment-row",
  );
  return {
    ...actual,
    writeCheckoutPayment: async (...args: unknown[]) => {
      const row = await actual.writeCheckoutPayment(...args);
      mockAttempts.written.push(row.id);
      if (mockAttempts.written.length === 1) {
        // The deadline passes during the conflict's backoff.
        mockAttempts.deadlinePassed = true;
        const { Prisma: P } = jest.requireActual("@prisma/client");
        throw new P.PrismaClientKnownRequestError("serialization failure", {
          code: "P2034",
          clientVersion: "test",
        });
      }
      return row;
    },
  };
});
jest.mock("../../../lib/payments/index", () => ({
  __esModule: true,
  createPaymentIntent: jest.fn(async () => ({
    id: `order_${randomUUID()}`,
    client_secret: null,
  })),
  cancelPaymentIntent: jest.fn(async () => undefined),
}));
jest.mock("../../../lib/compliance/dpdp", () => ({
  __esModule: true,
  checkConsent: jest.fn(async () => true),
}));
jest.mock("../../../lib/novu/stage-then-attempt", () =>
  jest.requireActual("./harness-edges").noFlushMock(),
);
jest.mock("../../../lib/email/render", () => ({
  __esModule: true,
  renderEmail: async () => ({ html: "<p>rendered</p>", text: "rendered" }),
}));
jest.mock("../../../lib/payments/webhooks/ensure-channels", () => ({
  __esModule: true,
  ensureChannelsForAppointment: jest.fn(async () => undefined),
}));

import { handleCheckout } from "../../../lib/payments/checkout";
import { CheckoutDeadlineError } from "../../../lib/payments/checkout/request-deadline";

it("a free seat whose retried commit meets the deadline keeps nothing its rolled-back attempt wrote", async () => {
  const webinar = await seedWebinar({ capacity: 20, price: 0 });
  const buyer = await seedSeatBuyer();
  const key = `free-seat-${randomUUID()}`;
  const deadline = Object.assign(() => mockAttempts.deadlinePassed, {
    until: Date.now() + 60_000,
  });

  await expect(
    handleCheckout(
      seatCheckoutInput(webinar, key),
      buyer.userId,
      false,
      "IN",
      {},
      deadline,
    ),
  ).rejects.toBeInstanceOf(CheckoutDeadlineError);

  expect(mockAttempts.written).toHaveLength(1);
  expect(
    await prisma.payment.count({
      where: {
        OR: [{ id: mockAttempts.written[0] }, { userId: buyer.userId }],
      },
    }),
  ).toBe(0);
  expect(
    await prisma.appointmentParticipant.count({
      where: { appointmentId: webinar.appointmentId, userId: buyer.userId },
    }),
  ).toBe(0);
  expect(await liveSeatCount(webinar.appointmentId)).toBe(0);

  // The same key's retry books the seat once.
  await handleCheckout(seatCheckoutInput(webinar, key), buyer.userId);

  const payments = await prisma.payment.findMany({
    where: { userId: buyer.userId },
    select: { paymentStatus: true, clientIdempotencyKey: true },
  });
  expect(payments).toEqual([
    { paymentStatus: "SUCCEEDED", clientIdempotencyKey: key },
  ]);
  expect(await liveSeatCount(webinar.appointmentId)).toBe(1);
});
