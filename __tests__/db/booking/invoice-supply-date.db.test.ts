/**
 * A capture the gateway signed in the last minutes of an India month reaches us in the next one. On Postgres through
 * the signed webhook route: our own record says this month, the tax invoice's supply date says the gateway's.
 */
import { afterAll, beforeAll, expect, it } from "vitest";
import { atTheDoors } from "./harness-capture-doors";
import prisma from "../../../lib/prisma";
import { istMonthKey, istMonthStart } from "../../../lib/compliance/ist-period";
import { futureAt } from "./harness";
import { closeUnpaidSeatOrdersAfterAll } from "./harness-seats";
import {
  deliverSigned,
  gatewayKeysForSuite,
  signWebhooksWithSuiteSecret,
  webinarHold,
} from "./harness-webhook";
import { runOnRealMoney } from "../../fixtures/gst-registered";

runOnRealMoney();

signWebhooksWithSuiteSecret();
gatewayKeysForSuite();
const seatedOn = closeUnpaidSeatOrdersAfterAll();

const OLD_GSTIN = process.env.PLATFORM_GSTIN;
beforeAll(() => {
  process.env.PLATFORM_GSTIN = "06AAFCF1234Q1ZN";
});
afterAll(() => {
  if (OLD_GSTIN === undefined) delete process.env.PLATFORM_GSTIN;
  else process.env.PLATFORM_GSTIN = OLD_GSTIN;
});

it("dates the supply by the signed capture, not by the day the delivery was processed", async () => {
  const monthStart = istMonthStart(istMonthKey(new Date())).getTime();
  const before = (minutes: number) => new Date(monthStart - minutes * 60_000);
  const seat = atTheDoors(
    await webinarHold({
      startsAt: futureAt(2, 10),
      expiresAt: before(5),
      paymentStartedAt: before(12),
    }),
    seatedOn,
  );
  await deliverSigned(seat.event(before(10)));

  const payment = await prisma.payment.findUniqueOrThrow({
    where: { id: seat.order.id },
    select: {
      paymentStatus: true,
      capturedAt: true,
      consumerInvoice: { select: { suppliedAt: true } },
    },
  });
  expect(payment.paymentStatus).toBe("SUCCEEDED");
  expect(payment.capturedAt?.getTime()).toBeGreaterThanOrEqual(monthStart);
  expect(payment.consumerInvoice).toEqual({ suppliedAt: before(10) });
}, 60_000);
