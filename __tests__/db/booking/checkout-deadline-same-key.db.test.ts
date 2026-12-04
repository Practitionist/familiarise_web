/**
 * A same-key request the request deadline stops answers the busy retry and
 * writes nothing; once its sibling has committed, the retry with that key
 * resumes the sibling's order and mints nothing new.
 */
import "./harness-cancel-route";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { futureAt, seedHost } from "./harness";
import {
  postCheckout,
  signedInConsultationBody,
} from "./harness-checkout-route";
import {
  publishEveryHour,
  seedBuyer,
  seedConsultationPlan,
} from "./harness-host";

jest.mock("../../../lib/payments/index", () =>
  jest.requireActual("./harness-edges").orderGatewayMock(),
);
jest.mock("../../../lib/compliance/dpdp", () =>
  jest.requireActual("./harness-edges").consentGrantedMock(),
);
/** The next request starts with its deadline already spent. */
const mockSpentDeadline = { next: false };
jest.mock("../../../lib/payments/checkout/request-deadline", () => {
  const actual = jest.requireActual(
    "../../../lib/payments/checkout/request-deadline",
  );
  return {
    ...actual,
    checkoutDeadline: (startedAt?: number) => {
      if (!mockSpentDeadline.next) return actual.checkoutDeadline(startedAt);
      mockSpentDeadline.next = false;
      return actual.checkoutDeadline(
        Date.now() - actual.CHECKOUT_PRE_COMMIT_DEADLINE_MS - 1_000,
      );
    },
  };
});

import { POST as checkout } from "../../../app/api/checkout/route";

const { createPaymentIntent } = jest.requireMock<{
  createPaymentIntent: jest.Mock;
}>("../../../lib/payments/index");

it("the retry of a same-key request the deadline stopped resumes the sibling's committed order", async () => {
  const host = await seedHost();
  await publishEveryHour(host);
  const plan = await seedConsultationPlan(host, "Same-key consultation");
  const buyer = await seedBuyer();
  const body = await signedInConsultationBody(
    host,
    buyer,
    plan.id,
    futureAt(5, 9),
    `same-${randomUUID()}`,
  );
  const post = () => postCheckout(checkout, body);
  const keyed = () =>
    prisma.payment.findMany({
      where: { clientIdempotencyKey: body.clientIdempotencyKey },
      select: { id: true, paymentIntent: true, paymentStatus: true },
    });

  mockSpentDeadline.next = true;
  const stopped = await post();

  expect(stopped.status).toBe(503);
  expect(await stopped.json()).toMatchObject({
    errorType: "DATABASE_BUSY",
    retryAfter: 5,
    yourCardWasNotCharged: true,
  });
  expect(await keyed()).toEqual([]);
  expect(createPaymentIntent).not.toHaveBeenCalled();

  // The sibling carrying the same key commits its order.
  const sibling = await post();
  expect(sibling.status).toBe(200);
  const [committed] = await keyed();
  expect(committed.paymentStatus).toBe("PENDING");
  expect(createPaymentIntent).toHaveBeenCalledTimes(1);

  const retried = await post();

  expect(retried.status).toBe(200);
  expect(await retried.json()).toMatchObject({
    reused: true,
    paymentId: committed.id,
    paymentIntent: { id: committed.paymentIntent },
  });
  expect(createPaymentIntent).toHaveBeenCalledTimes(1);
  expect(await keyed()).toEqual([committed]);
  expect(
    await prisma.payment.count({
      where: { userId: buyer.userId, paymentStatus: "PENDING" },
    }),
  ).toBe(1);
});
