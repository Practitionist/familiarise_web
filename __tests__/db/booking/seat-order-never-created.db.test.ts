/**
 * A seat checkout whose worker died between its commit and its gateway order,
 * on real Postgres: once that request is out of time the buyer's next press
 * takes the seat over with a fresh order instead of being told to wait, even on
 * a full event, and the press after it resumes that order. Of two retries that
 * both saw the dead order, the slower one never ends the faster one's new order.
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

/** Runs once between a press's read of its key and its release of the seat. */
const afterReplayRead = vi.hoisted(() => ({
  current: null as (() => Promise<unknown>) | null,
}));
vi.mock(
  "../../../lib/payments/operations/checkout-replay",
  async (importActual) => {
    const actual =
      await importActual<
        typeof import("../../../lib/payments/operations/checkout-replay")
      >();
    return {
      ...actual,
      replayByIdempotencyKey: async (
        ...args: Parameters<typeof actual.replayByIdempotencyKey>
      ) => {
        const answer = await actual.replayByIdempotencyKey(...args);
        const between = afterReplayRead.current;
        afterReplayRead.current = null;
        await between?.();
        return answer;
      },
    };
  },
);

import { POST as checkout } from "../../../app/api/checkout/route";
import { SEAT_CHECKOUT_HOLD_MS } from "../../../lib/payments/constants";

/** A full event whose one seat is held by an order its worker never created. */
async function deadSeatOrder() {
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

  return { webinar, press, row, id };
}

it("a full event's dead seat order is replaced on the next press, then resumed", async () => {
  const { webinar, press, row, id } = await deadSeatOrder();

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

it("a slower retry that saw the same dead order resumes the new one instead of ending it", async () => {
  const { webinar, press, row, id } = await deadSeatOrder();
  let faster: Awaited<ReturnType<typeof press>> | undefined;
  afterReplayRead.current = async () => {
    faster = await press();
  };

  const slower = await press();

  expect(faster?.status).toBe(200);
  const now = await row();
  expect(now).toEqual({
    id,
    paymentIntent: faster?.answer.paymentIntent.id,
    paymentStatus: "PENDING",
  });
  expect(slower).toMatchObject({
    status: 200,
    answer: { reused: true, paymentIntent: { id: now.paymentIntent } },
  });
  expect(await liveSeatCount(webinar.appointmentId)).toBe(1);
});
