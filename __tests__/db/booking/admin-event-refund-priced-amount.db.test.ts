/**
 * A whole-event refund above ₹25,000 runs at once with two ADMIN rows, on real Postgres through the real admin
 * route and the refund writer, and pays the figure its own seat plan priced.
 */
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import { seedUser } from "../seed";
import { seedHost } from "./harness";
import { opsAdmin, refundDoor } from "./harness-edges";
import { seedHeldSeat, seedWebinar } from "./harness-seats";
import { seatClassBuyer, seedClassUnderWay } from "./harness-class-series";

jest.mock("../../../lib/auth-helpers", () =>
  jest.requireActual("./harness-edges").opsAdminAuthMock(),
);
jest.mock("../../../lib/backoffice/money-limit", () =>
  jest.requireActual("./harness-edges").moneyBudgetMock(),
);
const mockCreateRefund = jest.fn(async (params: { amount: number }) => ({
  refundId: `rfnd_dbtier_${randomUUID()}`,
  amount: params.amount,
  currency: "INR",
  status: "SUCCEEDED" as "SUCCEEDED" | "PENDING",
}));
jest.mock("../../../lib/payments/index", () => ({
  __esModule: true,
  createRefund: (params: { amount: number }) => mockCreateRefund(params),
}));
jest.mock("../../../lib/novu", () =>
  jest.requireActual("../../fixtures/noop-module").noopModule(),
);
jest.mock("../../../lib/novu/service", () =>
  jest.requireActual("../../fixtures/noop-module").noopModule(),
);
jest.mock("../../../lib/novu/stage-then-attempt", () =>
  jest.requireActual("./harness-edges").noFlushMock(),
);
jest.mock("../../../lib/email/render", () =>
  jest.requireActual("./harness-edges").renderedEmailMock(),
);
jest.mock("../../../lib/rate-limit", () =>
  jest.requireActual("./harness-edges").rateLimitMock(),
);
jest.mock("../../../lib/stream/access-revocation", () =>
  jest.requireActual("../../fixtures/noop-module").noopModule(),
);
const mockSentryMessage = jest.fn();
jest.mock("../../../lib/observability/report", () => ({
  ...jest.requireActual("../../../lib/observability/report"),
  reportSentryMessage: (...a: unknown[]) => mockSentryMessage(...a),
}));

import { POST as adminRefund } from "../../../app/api/admin/refunds/route";

let admin = "";
beforeAll(async () => {
  admin = (await seedUser("ADMIN")).userId;
  // A second ADMIN row: no door may behave differently because of the count.
  await seedUser("ADMIN");
});
beforeEach(() => {
  opsAdmin.id = admin;
  mockCreateRefund.mockClear();
  mockSentryMessage.mockClear();
  const writer = jest.requireActual(
    "../../../lib/payments/operations/booking-refund",
  ) as { refundBookingPayment: (...a: unknown[]) => unknown };
  refundDoor.refundBookingPayment.mockReset();
  refundDoor.refundBookingPayment.mockImplementation(
    writer.refundBookingPayment,
  );
});

/** A ₹20,000 webinar with two paid seats. */
async function webinarOfTwo() {
  const webinar = await seedWebinar({ capacity: 20, price: 2_000_000 });
  const seat = () =>
    seedHeldSeat(webinar, {
      status: "SUCCEEDED",
      expiresAt: null,
      pricePaise: 2_000_000,
    });
  return { webinar, first: await seat(), second: await seat() };
}

/** The Ops panel's whole-event refund. */
const refundEvent = (body: { classId: string } | { webinarId: string }) =>
  adminRefund(
    new NextRequest("https://x.test/api/admin/refunds", {
      method: "POST",
      headers: { "Idempotency-Key": `event-${randomUUID()}` },
      body: JSON.stringify({ ...body, reason: "the host never showed" }),
    }),
    { params: Promise.resolve({}) },
  );

/** The run's alerts that it paid less than was cleared. */
const belowClearedAlerts = () =>
  mockSentryMessage.mock.calls.filter(
    ([, opts]) => (opts as { op?: string }).op === "refund.event.below-cleared",
  );

const settledRefundsOf = async (paymentId: string) =>
  (
    await prisma.refund.findMany({
      where: { paymentId, status: "SUCCEEDED" },
      select: { amountPaise: true },
      orderBy: { createdAt: "asc" },
    })
  ).map((r) => Number(r.amountPaise));

it("a ₹40,000 whole-webinar refund runs at once and pays each seat in full, with no alert", async () => {
  const { webinar, first, second } = await webinarOfTwo();

  const res = await refundEvent({ webinarId: webinar.webinarId });

  expect(res.status).toBe(200);
  expect(await settledRefundsOf(first.payment.id)).toEqual([2_000_000]);
  expect(await settledRefundsOf(second.payment.id)).toEqual([2_000_000]);
  expect(belowClearedAlerts()).toEqual([]);
});

it("a whole-class refund is priced at the ₹30,000 its seat was not delivered, not the ₹40,000 paid, and pays exactly that at once", async () => {
  const shape = { price: 4_000_000, sessions: 8, delivered: 2 };
  const cls = await seedClassUnderWay(await seedHost(), shape);
  const seat = await seatClassBuyer(cls, shape);

  const res = await refundEvent({ classId: cls.classId });

  expect(res.status).toBe(200);
  expect(await settledRefundsOf(seat.paymentId)).toEqual([3_000_000]);
  expect(belowClearedAlerts()).toEqual([]);
});
