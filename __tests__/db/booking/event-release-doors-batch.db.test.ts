/**
 * The whole-event doors size every seat in a fixed number of statements, on
 * real Postgres: a 30-seat class or webinar costs no more reads than one seat,
 * so a large roster never outgrows the door's transaction. A webinar keeps its
 * refundable balance whatever was held; the preview says which seats a person
 * decides; and a seat parked twice shows the later door's facts.
 */
import "./harness-cancel-route";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import prisma from "../../../lib/prisma";
import { HOUR_MS, seedHost, type SeededHost } from "./harness";
import {
  hostCancels,
  seatClassBuyer,
  seedClassUnderWay,
} from "./harness-class-series";
import { refundedPaise, refundOnRowsEachTest } from "./harness-refunds";
import { seedHeldSeat, seedWebinar } from "./harness-seats";
import {
  classSeriesLedgers,
  quoteWholeEventRefunds,
  refundWholeEventPayments,
  stampClassEndRefundsOwed,
  stampWholeEventRefundsOwed,
} from "../../../lib/payments/operations/event-refunds";
import {
  CLASS_END_UNRECORDED_PREFIX,
  SEAT_SHARE_UNRECORDED_PREFIX,
} from "../../../lib/payments/operations/refund-purpose";
import { readRefundNeedsHuman } from "../../../lib/backoffice/needs-human";
import { occurrenceRefundKey } from "../../../lib/booking/class-sessions";
import {
  settleOwedByHand,
  stampOwedOrHeld,
} from "../../../lib/payments/operations/refund-owed";
import {
  REFUNDABLE_BALANCE_SELECT,
  refundableBalancePaise,
} from "../../../lib/payments/refundable-balance";
import { OWED_ALREADY_HELD_PREFIX } from "../../../lib/payments/operations/top-up-record";

const SHAPE = { price: 800_000, sessions: 8, delivered: 2 };
const UNIT = SHAPE.price / SHAPE.sessions;

refundOnRowsEachTest();

/** The fewest statements a one-seat door is known to send (dev's webinar stamp sends 9), so a counter that sees nothing fails. */
const ONE_SEAT_FLOOR = 8;

/** Logs both counts and returns the 1-seat count and the growth to 30 seats. */
function flatness(name: string, one: number, thirty: number) {
  process.stderr.write(
    `${name} statements: 1 seat ${one}, 30 seats ${thirty}\n`,
  );
  return { one, growth: thirty - one };
}

/** The host's unpaid earning on the payment, so a held top-up places its hold. */
const hostEarning = (consultantProfileId: string, paymentId: string) =>
  prisma.consultantEarnings.create({
    data: {
      consultantProfileId,
      paymentId,
      grossAmount: BigInt(SHAPE.price),
      platformFeePaise: BigInt(160_000),
      consultantSharePaise: BigInt(640_000),
      cycleOrdinal: 0,
      status: "PENDING",
      holdUntil: null,
    },
  });

/**
 * Session 3's ₹1,000 owed under its key, session 4's ₹1,000 held behind it as a
 * top-up with its hold on the host's earning, then session 3 paid by a recorded
 * hand refund: the top-up is left unpaid and held.
 */
async function heldTopUp(
  cls: { occurrenceIds: string[] },
  host: { consultantProfileId: string },
  paymentId: string,
) {
  await hostEarning(host.consultantProfileId, paymentId);
  for (const occurrenceId of cls.occurrenceIds.slice(2, 4)) {
    await prisma.$transaction((tx) =>
      stampOwedOrHeld(tx, {
        paymentId,
        amountPaise: UNIT,
        key: occurrenceRefundKey(occurrenceId, paymentId),
        reason: "session cancelled by the host",
      }),
    );
  }
  await prisma.$transaction(async (tx) => {
    const payment = await tx.payment.findUniqueOrThrow({
      where: { id: paymentId },
      select: { amountPaise: true, ...REFUNDABLE_BALANCE_SELECT },
    });
    const settled = await settleOwedByHand(tx, paymentId, {
      kind: "amount",
      handPaise: UNIT,
      refundableBeforePaise: refundableBalancePaise(
        Number(payment.amountPaise),
        payment,
      ),
    });
    await tx.refund.create({
      data: {
        paymentId,
        amountPaise: BigInt(UNIT),
        status: "SUCCEEDED",
        refundId: `rfnd_hand_${randomUUID()}`,
        dedupeKey: `admin-refund:ops:${paymentId}:${randomUUID()}`,
        paymentGateway: "RAZORPAY",
        metadata: settled ? { settledOwed: settled } : {},
      },
    });
  });
}

/** Active operator holds placed for the payment's held top-ups. */
const activeTopUpHolds = (paymentId: string) =>
  prisma.earningsHold.count({
    where: {
      sourceRef: { startsWith: `${OWED_ALREADY_HELD_PREFIX}${paymentId}:` },
      releasedAt: null,
    },
  });

/** Statements sent to Postgres while `run` runs. */
async function statementsOf(run: () => Promise<unknown>): Promise<number> {
  const query = Client.prototype.query;
  let count = 0;
  Object.defineProperty(Client.prototype, "query", {
    configurable: true,
    writable: true,
    value: function counted(this: unknown, ...args: unknown[]) {
      count += 1;
      return Reflect.apply(query, this, args);
    },
  });
  try {
    await run();
  } finally {
    Object.defineProperty(Client.prototype, "query", {
      configurable: true,
      writable: true,
      value: query,
    });
  }
  return count;
}

const plainRefund = (paymentId: string, amountPaise: number) =>
  prisma.refund.create({
    data: {
      paymentId,
      amountPaise: BigInt(amountPaise),
      status: "SUCCEEDED",
      refundId: `rfnd_plain_${randomUUID()}`,
      dedupeKey: `admin-refund:ops:${paymentId}:${randomUUID()}`,
      paymentGateway: "RAZORPAY",
    },
  });

async function classWithSeats(seats: number, shape = SHAPE) {
  const host = await seedHost();
  const cls = await seedClassUnderWay(host, shape);
  const paid = [];
  for (let i = 0; i < seats; i += 1)
    paid.push(await seatClassBuyer(cls, shape));
  return { host, cls, paid };
}

async function webinarWithSeats(seats: number) {
  const webinar = await seedWebinar({ capacity: seats + 5, price: 50_000 });
  for (let i = 0; i < seats; i += 1) {
    await seedHeldSeat(webinar, { status: "SUCCEEDED", expiresAt: null });
  }
  return webinar;
}

/** The cancel route's stamp, on its own transaction. */
const cancelStamp = (kind: "class" | "webinar", eventId: string) =>
  statementsOf(() =>
    prisma.$transaction(async (tx) => {
      const now = new Date();
      await stampWholeEventRefundsOwed(tx, {
        kind,
        eventId,
        reason: "host cancelled",
        ledgers:
          kind === "class"
            ? await classSeriesLedgers(eventId, tx, now)
            : undefined,
        releasedAt: now,
      });
    }),
  );

describe("statements a whole-event door sends do not grow with the roster", () => {
  it("a class series cancel: 30 paid seats cost what 1 does", async () => {
    const one = await classWithSeats(1);
    const thirty = await classWithSeats(30);
    const a = await cancelStamp("class", one.cls.classId);
    const b = await cancelStamp("class", thirty.cls.classId);
    const counts = flatness("class cancel stamp", a, b);
    expect(counts.one).toBeGreaterThanOrEqual(ONE_SEAT_FLOOR);
    expect(counts.growth).toBeLessThanOrEqual(2);
  });

  it("a webinar cancel: 30 paid seats cost what 1 does", async () => {
    const one = await webinarWithSeats(1);
    const thirty = await webinarWithSeats(30);
    const a = await cancelStamp("webinar", one.webinarId);
    const b = await cancelStamp("webinar", thirty.webinarId);
    const counts = flatness("webinar cancel stamp", a, b);
    expect(counts.one).toBeGreaterThanOrEqual(ONE_SEAT_FLOOR);
    expect(counts.growth).toBeLessThanOrEqual(2);
  });

  it("the cancel preview of a class: 30 paid seats cost what 1 does", async () => {
    const one = await classWithSeats(1);
    const thirty = await classWithSeats(30);
    const quote = async (classId: string) =>
      statementsOf(async () =>
        quoteWholeEventRefunds(
          "class",
          classId,
          await classSeriesLedgers(classId),
        ),
      );
    const a = await quote(one.cls.classId);
    const b = await quote(thirty.cls.classId);
    const counts = flatness("class preview", a, b);
    expect(counts.one).toBeGreaterThanOrEqual(ONE_SEAT_FLOOR);
    expect(counts.growth).toBeLessThanOrEqual(2);
  });

  it("class end: 30 owed seats cost what 1 does", async () => {
    const shortShape = { price: 800_000, sessions: 8, delivered: 6 };
    const short = async (seats: number) => {
      const { cls } = await classWithSeats(seats, shortShape);
      await prisma.appointmentOccurrence.deleteMany({
        where: {
          appointmentId: cls.appointmentId,
          completionStatus: "SCHEDULED",
        },
      });
      return cls.classId;
    };
    const one = await short(1);
    const thirty = await short(30);
    const end = (classId: string) =>
      statementsOf(() =>
        prisma.$transaction((tx) => stampClassEndRefundsOwed(tx, classId)),
      );
    const a = await end(one);
    const b = await end(thirty);
    const counts = flatness("class end", a, b);
    expect(counts.one).toBeGreaterThanOrEqual(ONE_SEAT_FLOOR);
    expect(counts.growth).toBeLessThanOrEqual(2);
  });
});

describe("seats left to a person", () => {
  it("a class series cancel with every seat parked: 30 seats cost what 1 does", async () => {
    const parked = async (seats: number) => {
      const { cls, paid } = await classWithSeats(seats);
      for (const seat of paid) await plainRefund(seat.paymentId, UNIT);
      return cls.classId;
    };
    const one = await parked(1);
    const thirty = await parked(30);
    const a = await cancelStamp("class", one);
    const b = await cancelStamp("class", thirty);
    const counts = flatness("class cancel with every seat parked", a, b);
    expect(counts.one).toBeGreaterThanOrEqual(ONE_SEAT_FLOOR);
    expect(counts.growth).toBeLessThanOrEqual(2);
  });

  it("class end with every seat parked: 30 seats cost what 1 does", async () => {
    const shortShape = { price: 800_000, sessions: 8, delivered: 6 };
    const parked = async (seats: number) => {
      const { cls, paid } = await classWithSeats(seats, shortShape);
      await prisma.appointmentOccurrence.deleteMany({
        where: {
          appointmentId: cls.appointmentId,
          completionStatus: "SCHEDULED",
        },
      });
      for (const seat of paid) await plainRefund(seat.paymentId, UNIT);
      return cls.classId;
    };
    const one = await parked(1);
    const thirty = await parked(30);
    const end = (classId: string) =>
      statementsOf(() =>
        prisma.$transaction((tx) => stampClassEndRefundsOwed(tx, classId)),
      );
    const a = await end(one);
    const b = await end(thirty);
    const counts = flatness("class end with every seat parked", a, b);
    expect(counts.one).toBeGreaterThanOrEqual(ONE_SEAT_FLOOR);
    expect(counts.growth).toBeLessThanOrEqual(2);
  });

  it("an item left to a person 120 days ago is still listed on the Refunds queue, for a released seat and for class end", async () => {
    const at = new Date(Date.now() - 120 * 24 * HOUR_MS);
    const seatPayment = `pay-${randomUUID()}`;
    const endPayment = `pay-${randomUUID()}`;
    await prisma.systemEvent.createMany({
      data: [
        {
          category: "PAYMENT",
          severity: "WARN",
          message: "left to a person",
          context: { paymentId: seatPayment },
          correlationId: `${SEAT_SHARE_UNRECORDED_PREFIX}${seatPayment}`,
          createdAt: at,
        },
        {
          category: "PAYMENT",
          severity: "WARN",
          message: "left to a person",
          context: { paymentId: endPayment },
          correlationId: `${CLASS_END_UNRECORDED_PREFIX}cls-x:pay:${endPayment}`,
          createdAt: at,
        },
      ],
    });

    const listed = (await readRefundNeedsHuman()).map((i) => i.paymentId);

    expect(listed).toEqual(expect.arrayContaining([seatPayment, endPayment]));
  });
});

describe("held top-ups settled inside the seats' shares", () => {
  it("a class series cancel with a held top-up on every seat: 30 seats cost what 1 does", async () => {
    const withTopUps = async (seats: number) => {
      const { host, cls, paid } = await classWithSeats(seats);
      for (const seat of paid) await heldTopUp(cls, host, seat.paymentId);
      return cls.classId;
    };
    const one = await withTopUps(1);
    const thirty = await withTopUps(30);
    const a = await cancelStamp("class", one);
    const b = await cancelStamp("class", thirty);
    const counts = flatness("class cancel with held top-ups", a, b);
    expect(counts.one).toBeGreaterThanOrEqual(ONE_SEAT_FLOOR);
    expect(counts.growth).toBeLessThanOrEqual(2);
  });

  it("two seats, each with a held top-up, cancelled by the host: ₹6,000 each in all, each top-up settled once and its hold released", async () => {
    const { host, cls, paid } = await classWithSeats(2);
    for (const seat of paid) await heldTopUp(cls, host, seat.paymentId);
    for (const seat of paid) {
      expect(await activeTopUpHolds(seat.paymentId)).toBe(1);
    }

    expect((await hostCancels(host, cls.appointmentId)).status).toBe(200);

    for (const seat of paid) {
      expect(await refundedPaise(seat.paymentId)).toBe(6 * UNIT);
      expect(await activeTopUpHolds(seat.paymentId)).toBe(0);
      expect(
        await prisma.systemEvent.count({
          where: {
            correlationId: {
              startsWith: `top-up-settled:${OWED_ALREADY_HELD_PREFIX}${seat.paymentId}:`,
            },
          },
        }),
      ).toBe(1);
      const earning = await prisma.consultantEarnings.findFirstOrThrow({
        where: { paymentId: seat.paymentId },
        select: { status: true },
      });
      expect(earning.status).not.toBe("HELD");
    }
  });
});

describe("a webinar seat on a whole-event door keeps its refundable balance", () => {
  /** The buyer joined, and paid, five days ago: before every session of the webinar. */
  const joinedEarly = async (appointmentId: string, paymentId: string) => {
    const at = new Date(Date.now() - 5 * 24 * HOUR_MS);
    await prisma.payment.update({
      where: { id: paymentId },
      data: { createdAt: at },
    });
    await prisma.appointmentParticipant.updateMany({
      where: { appointmentId, paymentId },
      data: { createdAt: at },
    });
  };

  it("a ₹500 webinar held 10:00–11:00 and not yet judged, its seats sized at 11:30: ₹500 a seat", async () => {
    const webinar = await seedWebinar({
      capacity: 10,
      price: 50_000,
      startsAt: new Date(Date.now() - 90 * 60_000),
    });
    const { payment } = await seedHeldSeat(webinar, {
      status: "SUCCEEDED",
      expiresAt: null,
    });
    await joinedEarly(webinar.appointmentId, payment.id);

    // The host's own cancel refuses a session already held; every whole-event door sizes a webinar seat the same way.
    expect(
      (await hostCancels(webinar.host, webinar.appointmentId)).status,
    ).toBe(409);
    await prisma.$transaction((tx) =>
      stampWholeEventRefundsOwed(tx, {
        kind: "webinar",
        eventId: webinar.webinarId,
        reason: "host cancelled",
        releasedAt: new Date(),
      }),
    );

    const marker = await prisma.payment.findUniqueOrThrow({
      where: { id: payment.id },
      select: { refundOwedPaise: true },
    });
    expect(Number(marker.refundOwedPaise)).toBe(50_000);
  });

  it("a two-session ₹500 webinar with one session held, cancelled by the host: the balance, ₹500", async () => {
    const webinar = await seedWebinar({
      capacity: 10,
      price: 50_000,
      startsAt: new Date(Date.now() - 3 * 24 * HOUR_MS),
    });
    const second = new Date(Date.now() + 3 * 24 * HOUR_MS);
    await prisma.appointmentOccurrence.create({
      data: {
        appointmentId: webinar.appointmentId,
        ordinal: 2,
        startsAt: second,
        endsAt: new Date(second.getTime() + HOUR_MS),
        isTentative: false,
        consultantProfileId: webinar.host.consultantProfileId,
      },
    });
    const { payment } = await seedHeldSeat(webinar, {
      status: "SUCCEEDED",
      expiresAt: null,
    });
    await joinedEarly(webinar.appointmentId, payment.id);

    expect(
      (await hostCancels(webinar.host, webinar.appointmentId)).status,
    ).toBe(200);

    expect(await refundedPaise(payment.id)).toBe(50_000);
  });
});

describe("the cancel preview with a seat a person decides", () => {
  it("₹12,000 to 2 seats, and 1 seat decided by support", async () => {
    const { cls, paid } = await classWithSeats(3);
    await plainRefund(paid[2].paymentId, UNIT);

    const quote = await quoteWholeEventRefunds(
      "class",
      cls.classId,
      await classSeriesLedgers(cls.classId),
    );

    expect(quote).toMatchObject({
      owedPaise: 2 * 6 * UNIT,
      seats: 2,
      parkedSeats: 1,
    });
  });
});

describe("a seat parked by two doors", () => {
  async function deliverNextTwo(appointmentId: string) {
    const next = await prisma.appointmentOccurrence.findMany({
      where: { appointmentId, completionStatus: "SCHEDULED" },
      orderBy: { startsAt: "asc" },
      take: 2,
    });
    for (const [i, o] of next.entries()) {
      const startsAt = new Date(Date.now() - (3 - i) * 24 * HOUR_MS);
      await prisma.appointmentOccurrence.update({
        where: { id: o.id },
        data: {
          startsAt,
          endsAt: new Date(startsAt.getTime() + HOUR_MS),
          completionStatus: "COMPLETED",
        },
      });
    }
  }

  it("the admin class refund parks it at 2 delivered, the host cancels at 4 delivered: the operator sees the 4-delivered facts", async () => {
    const { host, cls, paid } = await classWithSeats(1);
    const [seat] = paid;
    await plainRefund(seat.paymentId, 50_000);
    const admin: SeededHost = await seedHost();

    await refundWholeEventPayments(
      "class",
      cls.classId,
      "admin whole-event refund: test",
      admin.userId,
      {
        ledgers: await classSeriesLedgers(cls.classId),
        dedupeKeyPrefix: "admin-event-refund",
        releasedAt: new Date(),
      },
    );
    await deliverNextTwo(cls.appointmentId);
    expect((await hostCancels(host, cls.appointmentId)).status).toBe(200);

    const rows = await prisma.systemEvent.findMany({
      where: {
        correlationId: `${SEAT_SHARE_UNRECORDED_PREFIX}${seat.paymentId}`,
      },
      select: { message: true, context: true },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0].message).toContain("(event-cancel)");
    expect(rows[0].message).toContain("Undelivered when released: ₹4000.00.");
    expect(rows[0].message).toContain("First parked by admin-event-refund");
    expect(rows[0].context).toMatchObject({
      cause: "event-cancel",
      firstCause: "admin-event-refund",
      firstParkedAt: expect.any(String),
    });
    expect(await refundedPaise(seat.paymentId)).toBe(50_000);
  });
});
