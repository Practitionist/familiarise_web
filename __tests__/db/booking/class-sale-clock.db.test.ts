/**
 * A class seat is sold on one instant, on real Postgres: the sessions it pays for and the hold that dates it
 * come from the same clock, so a session that starts while checkout waits is not sold under a later hold.
 */
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { seedHost } from "./harness";
import { seedBuyer } from "./harness-host";
import { classCheckoutInput, seedLateJoinClass } from "./harness-class-series";

jest.mock("../../../lib/payments/index", () =>
  jest.requireActual("./harness-edges").orderGatewayMock(),
);
jest.mock("../../../lib/compliance/dpdp", () =>
  jest.requireActual("./harness-edges").consentGrantedMock(),
);
jest.mock("../../../lib/novu", () =>
  jest.requireActual("../../fixtures/noop-module").noopModule(),
);
/** Holds the checkout at its last read before the seat write until `release` resolves; pricing's earlier read is `skip`ped. */
const mockPriorSeatRead = {
  skip: 0,
  release: null as null | (() => Promise<void>),
};
jest.mock("../../../lib/payments/checkout/seats", () => {
  const actual = jest.requireActual("../../../lib/payments/checkout/seats");
  return {
    ...actual,
    findPriorSeatPayment: async (...args: unknown[]) => {
      const prior = await actual.findPriorSeatPayment(...args);
      if (mockPriorSeatRead.skip > 0) {
        mockPriorSeatRead.skip -= 1;
        return prior;
      }
      const release = mockPriorSeatRead.release;
      mockPriorSeatRead.release = null;
      await release?.();
      return prior;
    },
  };
});

import { handleCheckout } from "../../../lib/payments/checkout";

const PRICE = 100_000;
const HOUR_MS = 3_600_000;

/** A ₹1,000 two-session late-join class whose first session starts 1.5 seconds from now; a buyer at its checkout. */
async function aboutToStart() {
  const cls = await seedLateJoinClass(await seedHost(), PRICE);
  const [first] = cls.occurrenceIds;
  // Hand-set: session 1 is moved to start in 1.5 seconds; session 2 stays days ahead.
  const startsAt = new Date(Date.now() + 1_500);
  await prisma.appointmentOccurrence.update({
    where: { id: first },
    data: { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
  });
  return { cls, startsAt, buyer: await seedBuyer() };
}

const seatOf = (appointmentId: string, userId: string) =>
  prisma.appointmentParticipant.findFirst({
    where: { appointmentId, userId, role: "CONSULTEE" },
    select: { sessionsPurchased: true, holdStartedAt: true },
  });

const ordersOf = (appointmentId: string, userId: string) =>
  prisma.payment.count({ where: { appointmentId, userId } });

afterEach(() => {
  mockPriorSeatRead.skip = 0;
  mockPriorSeatRead.release = null;
});

it("refuses with a changed price, and sells no seat or order, when session 1 starts while checkout waits on its last read", async () => {
  const { cls, startsAt, buyer } = await aboutToStart();
  mockPriorSeatRead.skip = 1;
  mockPriorSeatRead.release = async () => {
    while (Date.now() <= startsAt.getTime() + 100) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };

  const refusal = await handleCheckout(
    classCheckoutInput(cls, `crossing-${randomUUID()}`),
    buyer.userId,
  ).catch((error: unknown) => error);

  expect(mockPriorSeatRead.release).toBeNull();
  expect(await seatOf(cls.appointmentId, buyer.userId)).toBeNull();
  expect(await ordersOf(cls.appointmentId, buyer.userId)).toBe(0);
  expect(refusal).toMatchObject({ code: "CLASS_PRICE_CHANGED" });
});

it("holds both sessions from the instant it decided on when the read returns before the start", async () => {
  const { cls, startsAt, buyer } = await aboutToStart();

  await handleCheckout(
    classCheckoutInput(cls, `control-${randomUUID()}`),
    buyer.userId,
  );

  const seat = await seatOf(cls.appointmentId, buyer.userId);
  expect(seat?.sessionsPurchased).toBe(2);
  expect(seat!.holdStartedAt!.getTime()).toBeLessThan(startsAt.getTime());
  expect(await ordersOf(cls.appointmentId, buyer.userId)).toBe(1);
});
