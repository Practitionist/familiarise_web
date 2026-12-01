/** Webinar sales close when the session starts, through the real checkout on Postgres. */
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { seatCheckoutInput, seedSeatBuyer, seedWebinar } from "./harness-seats";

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
jest.mock("../../../lib/novu", () =>
  jest.requireActual("../../fixtures/noop-module").noopModule(),
);

import { handleCheckout } from "../../../lib/payments/checkout";

const MIN = 60_000;

const seatsOf = (appointmentId: string, userId: string) =>
  prisma.appointmentParticipant.count({
    where: { appointmentId, userId, role: "CONSULTEE" },
  });

it("holds a seat a minute before the start", async () => {
  const webinar = await seedWebinar({
    capacity: 5,
    startsAt: new Date(Date.now() + MIN),
  });
  const buyer = await seedSeatBuyer();

  await handleCheckout(
    seatCheckoutInput(webinar, `before-${randomUUID()}`),
    buyer.userId,
  );

  expect(await seatsOf(webinar.appointmentId, buyer.userId)).toBe(1);
});

it("refuses one second after the start, with no seat and no order", async () => {
  const webinar = await seedWebinar({
    capacity: 5,
    startsAt: new Date(Date.now() - 1_000),
  });
  const buyer = await seedSeatBuyer();

  const refusal = await handleCheckout(
    seatCheckoutInput(webinar, `after-${randomUUID()}`),
    buyer.userId,
  ).catch((error: unknown) => error);

  expect(refusal).toMatchObject({
    code: "WEBINAR_STARTED",
    message: "This webinar has started.",
  });
  expect(await seatsOf(webinar.appointmentId, buyer.userId)).toBe(0);
  expect(
    await prisma.payment.count({
      where: { userId: buyer.userId, appointmentId: webinar.appointmentId },
    }),
  ).toBe(0);
});
