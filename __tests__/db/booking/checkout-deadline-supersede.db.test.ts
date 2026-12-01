/**
 * A checkout whose request deadline runs out after it superseded the buyer's
 * earlier order: the earlier order stays expired with its hold released,
 * nothing new is written, and the same key's retry mints a fresh order for
 * the same window.
 */
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { futureAt, seedHost } from "./harness";
import {
  consultationCheckout,
  publishEveryHour,
  seedBuyer,
  seedConsultationPlan,
} from "./harness-host";

const createPaymentIntent = jest.fn(async () => ({
  id: `order_${randomUUID()}`,
  client_secret: null,
}));
jest.mock("../../../lib/payments/index", () => ({
  __esModule: true,
  createPaymentIntent: () => createPaymentIntent(),
  cancelPaymentIntent: jest.fn(async () => undefined),
}));
jest.mock("../../../lib/compliance/dpdp", () => ({
  __esModule: true,
  checkConsent: jest.fn(async () => true),
}));
jest.mock("../../../lib/novu", () => {
  const noop = jest.fn(async () => []);
  return new Proxy(
    {},
    { get: (_target, prop) => (prop === "__esModule" ? true : noop) },
  );
});

import { handleCheckout } from "../../../lib/payments/checkout";
import { CheckoutDeadlineError } from "../../../lib/payments/checkout/request-deadline";

/** A deadline already past when the commit would start; every stage before it keeps its full limits. */
const spentBeforeCommit = () =>
  Object.assign(() => true, { until: Date.now() + 60_000 });

it("a deadline that stops the checkout after the supersede leaves the old hold released and the retry mints afresh", async () => {
  const host = await seedHost();
  await publishEveryHour(host);
  const plan = await seedConsultationPlan(host, "Deadline consultation");
  const buyer = await seedBuyer();
  const window = futureAt(5, 9);

  await handleCheckout(
    consultationCheckout(plan.id, window, `first-${randomUUID()}`),
    buyer.userId,
  );
  const earlier = await prisma.payment.findFirstOrThrow({
    where: { userId: buyer.userId, paymentStatus: "PENDING" },
    select: { id: true, paymentIntent: true, appointmentId: true },
  });
  // The earlier hold lapses, so the next attempt supersedes it.
  await prisma.payment.update({
    where: { id: earlier.id },
    data: { expiresAt: new Date(Date.now() - 1_000) },
  });

  const retryKey = `retry-${randomUUID()}`;
  await expect(
    handleCheckout(
      consultationCheckout(plan.id, window, retryKey),
      buyer.userId,
      false,
      "IN",
      {},
      spentBeforeCommit(),
    ),
  ).rejects.toBeInstanceOf(CheckoutDeadlineError);

  const released = await prisma.payment.findUniqueOrThrow({
    where: { id: earlier.id },
    select: {
      paymentStatus: true,
      appointment: {
        select: {
          consultation: { select: { status: true } },
          occurrences: { select: { completionStatus: true, deletedAt: true } },
        },
      },
    },
  });
  expect(released.paymentStatus).toBe("EXPIRED");
  expect(released.appointment?.consultation?.status).toBe("CANCELLED");
  expect(released.appointment?.occurrences.length).toBeGreaterThan(0);
  for (const occurrence of released.appointment?.occurrences ?? []) {
    expect(occurrence.completionStatus).toBe("CANCELLED");
    expect(occurrence.deletedAt).not.toBeNull();
  }
  expect(
    await prisma.payment.count({ where: { clientIdempotencyKey: retryKey } }),
  ).toBe(0);
  expect(createPaymentIntent).toHaveBeenCalledTimes(1);

  const retried = await handleCheckout(
    consultationCheckout(plan.id, window, retryKey),
    buyer.userId,
  );

  expect(retried).not.toHaveProperty("reused");
  expect(retried.paymentIntent.id).not.toBe(earlier.paymentIntent);
  const live = await prisma.payment.findMany({
    where: { userId: buyer.userId, paymentStatus: "PENDING" },
    select: {
      clientIdempotencyKey: true,
      appointment: {
        select: {
          occurrences: {
            where: { deletedAt: null, isTentative: true },
            select: { startsAt: true },
            orderBy: { startsAt: "asc" },
          },
        },
      },
    },
  });
  expect(live).toHaveLength(1);
  expect(live[0].clientIdempotencyKey).toBe(retryKey);
  expect(live[0].appointment?.occurrences[0]?.startsAt).toEqual(window);
  expect(
    (await prisma.payment.findUniqueOrThrow({ where: { id: earlier.id } }))
      .paymentStatus,
  ).toBe("EXPIRED");
});
