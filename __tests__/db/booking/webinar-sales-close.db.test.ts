/** Webinar sales close when the session starts, through the real checkout on Postgres. */
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import {
  closeUnpaidSeatOrdersAfterAll,
  seatCheckoutInput,
  seedSeatBuyer,
  seedWebinar,
} from "./harness-seats";

jest.mock("../../../lib/payments/index", () =>
  jest.requireActual("./harness-edges").orderGatewayMock(),
);
jest.mock("../../../lib/compliance/dpdp", () =>
  jest.requireActual("./harness-edges").consentGrantedMock(),
);
jest.mock("../../../lib/novu", () =>
  jest.requireActual("../../fixtures/noop-module").noopModule(),
);

/** Holds the checkout at its last read before the seat write until `release` resolves; pricing's earlier read of the same seat is `skip`ped. */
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

import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import type { Tx } from "../../../lib/prisma";
import { handleCheckout } from "../../../lib/payments/checkout";
import { handleWebinarCheckout } from "../../../lib/payments/checkout/handlers/webinar";
import { checkoutSchema } from "../../../schemas/checkout";

const MIN = 60_000;
const HOUR = 60 * MIN;
const seatedOn = closeUnpaidSeatOrdersAfterAll();

/** A client whose every connection runs its Postgres session in `zone`, as a pooled database default would. */
function clientIn(zone: string) {
  return new PrismaClient({
    adapter: new PrismaPg({
      connectionString: process.env.DATABASE_URL,
      options: `-c TimeZone=${zone}`,
    }),
  });
}

const ordersOf = (appointmentId: string, userId: string) =>
  prisma.payment.count({ where: { appointmentId, userId } });

const seatsOf = (appointmentId: string, userId: string) =>
  prisma.appointmentParticipant.count({
    where: { appointmentId, userId, role: "CONSULTEE" },
  });

it("holds a seat a minute before the start", async () => {
  const webinar = await seedWebinar({
    capacity: 5,
    startsAt: new Date(Date.now() + MIN),
  });
  seatedOn.push(webinar.appointmentId);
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

describe.each(["Asia/Kolkata", "UTC"])(
  "the checkout transaction's cutoff on a %s session",
  (zone) => {
    const zoned = clientIn(zone);
    afterAll(() => zoned.$disconnect());

    /** A webinar starting `inMs` from now, its start written on the zoned session as the app writes it there. */
    async function startingIn(inMs: number) {
      const webinar = await seedWebinar({ capacity: 5 });
      const startsAt = new Date(Date.now() + inMs);
      await zoned.appointmentOccurrence.updateMany({
        where: { appointmentId: webinar.appointmentId },
        data: { startsAt, endsAt: new Date(startsAt.getTime() + HOUR) },
      });
      return { ...webinar, startsAt };
    }

    it("sells a minute before the start and refuses a second after it, on the start a direct read returns", async () => {
      const ahead = await startingIn(MIN);
      const started = await startingIn(-1_000);
      const buyer = await seedSeatBuyer();
      const checkoutOf = (webinar: typeof ahead) =>
        zoned.$transaction((tx) =>
          handleWebinarCheckout(
            tx as unknown as Tx,
            checkoutSchema.parse(seatCheckoutInput(webinar, randomUUID())),
            buyer.userId,
            false,
          ),
        );

      const direct = await zoned.appointmentOccurrence.findFirstOrThrow({
        where: { appointmentId: ahead.appointmentId },
        select: { startsAt: true },
      });
      expect(direct.startsAt).toEqual(ahead.startsAt);
      const sold = await checkoutOf(ahead);
      expect(sold.sessionStartsAt).toEqual(direct.startsAt);
      expect(sold.heldAt!.getTime()).toBeLessThan(direct.startsAt.getTime());

      await expect(checkoutOf(started)).rejects.toMatchObject({
        code: "WEBINAR_STARTED",
      });
    });
  },
);

describe("the clock the cutoff and the hold share", () => {
  /** A webinar starting 1.5 seconds from now, and a buyer at its checkout. */
  async function aboutToStart() {
    const webinar = await seedWebinar({
      capacity: 5,
      startsAt: new Date(Date.now() + 1_500),
    });
    seatedOn.push(webinar.appointmentId);
    return { webinar, buyer: await seedSeatBuyer() };
  }

  it("sells no seat and mints no order when the start passes while checkout waits on its last read", async () => {
    const { webinar, buyer } = await aboutToStart();
    // The checkout's last read before the seat write returns only once the session has started.
    mockPriorSeatRead.skip = 1;
    mockPriorSeatRead.release = async () => {
      while (Date.now() <= webinar.startsAt.getTime() + 100) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    };

    const refusal = await handleCheckout(
      seatCheckoutInput(webinar, `crossing-${randomUUID()}`),
      buyer.userId,
    ).catch((error: unknown) => error);

    expect(mockPriorSeatRead.release).toBeNull();
    expect(refusal).toMatchObject({ code: "WEBINAR_STARTED" });
    expect(await seatsOf(webinar.appointmentId, buyer.userId)).toBe(0);
    expect(await ordersOf(webinar.appointmentId, buyer.userId)).toBe(0);
  });

  it("holds from the instant it decided on when the read returns before the start", async () => {
    const { webinar, buyer } = await aboutToStart();

    await handleCheckout(
      seatCheckoutInput(webinar, `control-${randomUUID()}`),
      buyer.userId,
    );

    const seat = await prisma.appointmentParticipant.findFirstOrThrow({
      where: { appointmentId: webinar.appointmentId, userId: buyer.userId },
      select: { holdStartedAt: true },
    });
    expect(seat.holdStartedAt!.getTime()).toBeLessThan(
      webinar.startsAt.getTime(),
    );
    expect(await ordersOf(webinar.appointmentId, buyer.userId)).toBe(1);
  });
});
