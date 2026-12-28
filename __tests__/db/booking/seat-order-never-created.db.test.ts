/**
 * A seat checkout whose worker died between its commit and its gateway order,
 * on real Postgres: once that request is out of time the buyer's next press
 * takes the seat over with a fresh order instead of being told to wait, even on
 * a full event, and the press after it resumes that order.
 */
import { expect, it, vi } from "vitest";
import "./harness-request-doors";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { postCheckout } from "./harness-checkout-route";
import { sessionUser } from "./harness-edges";
import {
  liveSeatCount,
  seatCheckoutInput,
  seedSeatBuyer,
  seedWebinar,
} from "./harness-seats";

vi.mock("../../../lib/payments/index", () => ({
  __esModule: true,
  createPaymentIntent: vi.fn(async () => {
    const id = `order_${globalThis.crypto.randomUUID()}`;
    return { id, client_secret: id };
  }),
  cancelPaymentIntent: vi.fn(async () => undefined),
}));

import { POST as checkout } from "../../../app/api/checkout/route";
import { SEAT_CHECKOUT_HOLD_MS } from "../../../lib/payments/constants";

it("a full event's dead seat order is replaced on the next press, then resumed", async () => {
  const webinar = await seedWebinar({ capacity: 1 });
  const buyer = await seedSeatBuyer();
  const body = seatCheckoutInput(webinar, `died-${randomUUID()}`);
  sessionUser.current = { id: buyer.userId, role: "USER" };
  const press = async () => {
    const response = await postCheckout(checkout, body);
    return { status: response.status, answer: await response.json() };
  };
  expect((await press()).status).toBe(200);
  const row = () =>
    prisma.payment.findFirstOrThrow({
      where: { userId: buyer.userId, appointmentId: webinar.appointmentId },
      select: { id: true, paymentIntent: true, paymentStatus: true },
    });
  const { id } = await row();
  // As the dead worker left it, 23 s after it held the seat: no order was filled in.
  await prisma.payment.update({
    where: { id },
    data: {
      paymentIntent: `premint_${randomUUID()}`,
      expiresAt: new Date(Date.now() + SEAT_CHECKOUT_HOLD_MS - 23_000),
    },
  });

  // The page still holds the first press's key.
  expect((await press()).status).toBe(200);

  const replaced = await row();
  expect(replaced).toEqual({
    id,
    paymentIntent: expect.stringMatching(/^order_/),
    paymentStatus: "PENDING",
  });
  expect(await liveSeatCount(webinar.appointmentId)).toBe(1);

  expect(await press()).toMatchObject({
    status: 200,
    answer: {
      reused: true,
      paymentId: id,
      paymentIntent: { id: replaced.paymentIntent },
    },
  });
});
