/**
 * One stored gateway event has several drivers: the gateway's own redelivery, the stuck-event sweeper and an
 * operator's "Try again". On Postgres, however they meet, and when the process dies after the booking committed
 * and before the event was stamped, a ₹500 seat is confirmed once and its money is booked once.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { atTheDoors, charged, chargedOnce } from "./harness-capture-doors";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import { seedUser } from "../seed";
import { futureAt } from "./harness";
import { closeUnpaidSeatOrdersAfterAll } from "./harness-seats";
import {
  deliverSigned,
  gatewayKeysForSuite,
  SEAT_PRICE,
  seatOutcome,
  signWebhooksWithSuiteSecret,
  webinarHold,
  type WebinarHold,
} from "./harness-webhook";

/** Who each concurrent request is signed in as. */
const operator = await vi.hoisted(async () => {
  const { AsyncLocalStorage } = await import("node:async_hooks");
  return new AsyncLocalStorage<string>();
});
vi.mock("../../../lib/auth-server", () => ({
  getSession: async () => {
    const id = operator.getStore();
    return id
      ? {
          user: {
            id,
            role: "ADMIN",
            onboardingCompleted: true,
            twoFactorEnabled: true,
          },
          session: { createdAt: new Date() },
        }
      : null;
  },
}));
vi.mock("next/headers", async () =>
  (
    await vi.importActual<typeof import("../harness-signed-in")>(
      "../harness-signed-in",
    )
  ).nextHeadersMock(),
);
/** While set, the process dies at the moment it would stamp the event. */
const crash = vi.hoisted(() => ({ diesBeforeStamp: false }));
vi.mock("../../../lib/webhooks/event-log", async (original) => {
  const actual =
    await original<typeof import("../../../lib/webhooks/event-log")>();
  return {
    ...actual,
    markWebhookEventProcessed: async (
      ...args: Parameters<typeof actual.markWebhookEventProcessed>
    ) => {
      if (crash.diesBeforeStamp) throw new Error("the process died");
      return actual.markWebhookEventProcessed(...args);
    },
  };
});

import { POST as requeue } from "../../../app/api/admin/webhook-events/[webhookEventId]/requeue/route";
import { sweepStuckWebhookEvents } from "../../../scripts/cleanup/sweep-stuck-webhook-events";

signWebhooksWithSuiteSecret();
gatewayKeysForSuite();
const seatedOn = closeUnpaidSeatOrdersAfterAll();

const operators: string[] = [];
beforeAll(async () => {
  for (let i = 0; i < 2; i += 1) {
    operators.push((await seedUser("ADMIN")).userId);
  }
});

const eventsOf = (seat: WebinarHold) => ({
  eventId: { startsWith: `payment.captured:${seat.paymentId}:` },
});
const receiptOf = (seat: WebinarHold) =>
  prisma.webhookEvent.findFirstOrThrow({
    where: eventsOf(seat),
    select: { id: true, isProcessed: true, error: true },
  });
/** The stored event as it stands after the retry lease, with `error` on it. */
const lateWith = (seat: WebinarHold, error: string | null) =>
  prisma.webhookEvent.updateMany({
    where: eventsOf(seat),
    data: {
      receivedAt: new Date(Date.now() - 10 * 60_000),
      claimedAt: null,
      error,
    },
  });
const sweep = () => sweepStuckWebhookEvents({ staleMinutes: 6 });

/** A live hold the gateway captured, and the delivery the gateway repeats under one event id. */
async function capturedSeat() {
  const seat = atTheDoors(
    await webinarHold({
      startsAt: futureAt(2, 10),
      expiresAt: new Date(Date.now() + 10 * 60_000),
      paymentStartedAt: new Date(),
    }),
    seatedOn,
  );
  const event = seat.event(new Date());
  const headerEventId = `evt_${randomUUID()}`;
  return {
    seat,
    deliver: (run = true) => deliverSigned(event, { headerEventId, run }),
  };
}

/** Everything the capture wrote: the seat, the money, the expert's earning and the notices. */
async function booked(seat: WebinarHold) {
  const paymentId = seat.order.id;
  const [outcome, money, earnings, journals, notices] = await Promise.all([
    seatOutcome(seat),
    charged(seat),
    prisma.expertEarnings.findMany({
      where: { paymentId },
      select: { id: true, expertSharePaise: true, status: true },
    }),
    prisma.ledgerTransaction.count({ where: { paymentId } }),
    prisma.notificationOutbox.count({
      where: { recipients: { has: seat.buyer.userId } },
    }),
  ]);
  return {
    outcome,
    money,
    earnings: earnings.map((e) => [e.id, Number(e.expertSharePaise), e.status]),
    journals,
    notices,
  };
}
const expectBookedOnce = async (seat: WebinarHold) => {
  const books = await booked(seat);
  expect(books.money).toEqual(chargedOnce(SEAT_PRICE).confirmedOnce);
  expect(books.outcome.seats).toEqual(["CONFIRMED"]);
  expect(books.earnings).toHaveLength(1);
  return books;
};

describe("the gateway, the sweeper and two operators drive one stored event at once", () => {
  it.each([1, 2, 3, 4])(
    "one operator puts it back, and it is booked once (round %i)",
    async () => {
      const { seat, deliver } = await capturedSeat();
      await deliver(false);
      await lateWith(seat, "gave up: the handler kept failing");
      const { id } = await receiptOf(seat);
      const tryAgain = (userId: string) =>
        operator.run(userId, async () =>
          requeue(
            new NextRequest("http://localhost/x", {
              method: "POST",
              body: JSON.stringify({ reason: "the handler is fixed" }),
            }),
            { params: Promise.resolve({ webhookEventId: id }) },
          ),
        );

      const [first, second] = await Promise.all([
        tryAgain(operators[0]),
        tryAgain(operators[1]),
        deliver(),
        sweep(),
        deliver(),
        sweep(),
      ]);

      expect([first.status, second.status].sort()).toEqual([200, 409]);
      // Whoever lost the race, the next run finishes what is still waiting.
      await sweep();
      expect(await receiptOf(seat)).toMatchObject({
        isProcessed: true,
        error: null,
      });
      const books = await expectBookedOnce(seat);

      await Promise.all([deliver(), sweep()]);
      expect(await booked(seat)).toEqual(books);
    },
    60_000,
  );
});

it.each(["the gateway's redelivery", "the sweeper"])(
  "the process dies after the booking committed and before the event was stamped: %s stamps it and books nothing more",
  async (driver) => {
    const { seat, deliver } = await capturedSeat();
    crash.diesBeforeStamp = true;
    await expect(deliver()).rejects.toThrow("the process died");
    crash.diesBeforeStamp = false;
    const books = await expectBookedOnce(seat);
    expect(await receiptOf(seat)).toMatchObject({
      isProcessed: false,
      error: null,
    });

    await lateWith(seat, null);
    if (driver === "the sweeper") await sweep();
    else await deliver();

    expect(await receiptOf(seat)).toMatchObject({
      isProcessed: true,
      error: null,
    });
    expect(await booked(seat)).toEqual(books);
  },
  60_000,
);
