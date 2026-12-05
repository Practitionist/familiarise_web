/**
 * The credits rail returns referral credit, and only credit the seat actually
 * spent and has not had back. Real participant DELETE, real Postgres.
 *  - A paid ₹500 webinar that has ended: an organiser's removal sends ₹0 (the
 *    session was delivered), removes the seat, and writes no item.
 *  - A seat that spent credit and had every session delivered owes nothing:
 *    no `partial-credit` item, and the plain removed answer.
 *  - A `free_` seat that spent no credit (a 100 % discount code) owes nothing
 *    either: no item, the "nothing was paid" answer and preview, and never a
 *    promise of credits back.
 */
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { HOUR_MS, seedHost, type SeededHost } from "./harness";
import { seedClassUnderWay, type ClassShape } from "./harness-class-series";
import { refundedPaise, refundOnRowsEachTest } from "./harness-refunds";
import { shownSeatTerms, spendReferralCredit } from "./harness-seat-leave";
import { sessionUser } from "./harness-session";
import { seedHeldSeat, seedSeatBuyer, seedWebinar } from "./harness-seats";

jest.mock("../../../lib/auth-helpers", () =>
  jest.requireActual("./harness-session").authAsSessionUser(),
);
jest.mock("../../../lib/rate-limit", () =>
  jest.requireActual("./harness-session").rateLimitOff(),
);
jest.mock("../../../lib/novu", () =>
  jest.requireActual("../../fixtures/noop-module").noopModule(),
);
jest.mock("../../../lib/stream/access-revocation", () =>
  jest.requireActual("../../fixtures/noop-module").noopModule(),
);

import { DELETE as webinarDelete } from "../../../app/api/participants/webinar/[webinarId]/route";
import { DELETE as classDelete } from "../../../app/api/participants/class/[classId]/route";

refundOnRowsEachTest();

const DAY_MS = 24 * HOUR_MS;

async function send(
  actor: Record<string, unknown>,
  kind: "webinar" | "class",
  eventId: string,
  userId: string,
  body?: unknown,
) {
  sessionUser.current = actor;
  const request = new Request(
    `http://localhost/api/participants/${kind}/${eventId}?userId=${userId}`,
    {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
  );
  const response =
    kind === "webinar"
      ? await webinarDelete(request, {
          params: Promise.resolve({ webinarId: eventId }),
        })
      : await classDelete(request, {
          params: Promise.resolve({ classId: eventId }),
        });
  return { status: response.status, body: (await response.json()) as unknown };
}

const asHost = (host: SeededHost) => ({
  id: host.userId,
  role: "CONSULTANT",
  consultantProfileId: host.consultantProfileId,
  consulteeProfileId: null,
  name: "Host",
});
const asLearner = (userId: string) => ({
  id: userId,
  role: "CONSULTEE",
  consultantProfileId: null,
  consulteeProfileId: null,
  name: "Learner",
});

/** Every item a released seat can leave for a person, and every refund the door was asked for. */
async function leftForAPerson(paymentId: string) {
  const door = jest.requireMock(
    "../../../lib/payments/operations/booking-refund",
  ) as { refundBookingPayment: jest.Mock };
  return {
    items: await prisma.systemEvent.count({
      where: {
        correlationId: {
          in: [
            `partial-credit:${paymentId}`,
            `seat-share-unrecorded:${paymentId}`,
          ],
        },
      },
    }),
    refundCalls: door.refundBookingPayment.mock.calls.filter(
      ([args]: [{ paymentId: string }]) => args.paymentId === paymentId,
    ).length,
  };
}

async function seatAfter(appointmentId: string, userId: string) {
  const seat = await prisma.appointmentParticipant.findFirstOrThrow({
    where: { appointmentId, userId, role: "CONSULTEE" },
    select: { status: true, removedByUserId: true },
  });
  return { status: seat.status, blocked: seat.removedByUserId !== null };
}

/** A `free_` seat on `appointmentId` with a list price and nothing paid in money; it spends `creditPaise` of referral credit. */
async function freeIntentSeat(
  appointmentId: string,
  listPaise: number,
  creditPaise: number,
  sessionsPurchased: number | null,
) {
  const buyer = await seedSeatBuyer();
  const boughtAt = new Date(Date.now() - 20 * DAY_MS);
  const payment = await prisma.payment.create({
    data: {
      amount: BigInt(0),
      originalAmount: BigInt(listPaise),
      paymentMethod: "credits",
      paymentIntent: `free_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      paymentStatus: "SUCCEEDED",
      userId: buyer.userId,
      appointmentId,
      isMockPayment: true,
      createdAt: boughtAt,
    },
  });
  await prisma.appointmentParticipant.create({
    data: {
      appointmentId,
      userId: buyer.userId,
      role: "CONSULTEE",
      status: "CONFIRMED",
      paymentId: payment.id,
      sessionsPurchased,
      createdAt: boughtAt,
    },
  });
  if (creditPaise > 0) {
    await spendReferralCredit(buyer.userId, payment.id, creditPaise);
  }
  return { userId: buyer.userId, paymentId: payment.id };
}

/** A one-session webinar that ended half an hour ago. */
const endedWebinar = () =>
  seedWebinar({
    capacity: 2,
    startsAt: new Date(Date.now() - HOUR_MS - HOUR_MS / 2),
  });

describe("after a webinar has ended", () => {
  it("a paid ₹500 seat removed by the organiser gets ₹0: the seat is removed and no item is written", async () => {
    const webinar = await endedWebinar();
    const { buyer, payment } = await seedHeldSeat(webinar, {
      status: "SUCCEEDED",
      expiresAt: null,
    });
    // Bought two days before the session.
    const boughtAt = new Date(Date.now() - 2 * DAY_MS);
    await prisma.payment.update({
      where: { id: payment.id },
      data: { createdAt: boughtAt },
    });
    await prisma.appointmentParticipant.updateMany({
      where: { appointmentId: webinar.appointmentId, userId: buyer.userId },
      data: { createdAt: boughtAt },
    });

    const removed = await send(
      asHost(webinar.host),
      "webinar",
      webinar.webinarId,
      buyer.userId,
    );

    expect(removed).toEqual({
      status: 200,
      body: {
        removed: true,
        refund: { amountRefundedPaise: 0, refundPct: 0, rail: null },
      },
    });
    expect(await refundedPaise(payment.id)).toBe(0);
    expect(await seatAfter(webinar.appointmentId, buyer.userId)).toEqual({
      status: "CANCELLED",
      blocked: true,
    });
    expect((await leftForAPerson(payment.id)).items).toBe(0);
  });

  it("a seat that spent ₹500 of credit, its one session delivered: no item, the plain removed answer", async () => {
    const webinar = await endedWebinar();
    const seat = await freeIntentSeat(
      webinar.appointmentId,
      50_000,
      50_000,
      null,
    );

    const removed = await send(
      asHost(webinar.host),
      "webinar",
      webinar.webinarId,
      seat.userId,
    );

    expect(removed).toEqual({
      status: 200,
      body: {
        removed: true,
        refund: { amountRefundedPaise: 0, refundPct: 0, rail: null },
      },
    });
    expect(await leftForAPerson(seat.paymentId)).toEqual({
      items: 0,
      refundCalls: 0,
    });
  });
});

it("a class seat that spent ₹8,000 of credit with all eight sessions delivered: no item, the plain removed answer", async () => {
  const host = await seedHost();
  const allHeld: ClassShape = { price: 800_000, sessions: 8, delivered: 8 };
  const cls = await seedClassUnderWay(host, allHeld);
  const seat = await freeIntentSeat(cls.appointmentId, 800_000, 800_000, 8);

  const removed = await send(asHost(host), "class", cls.classId, seat.userId);

  expect(removed).toEqual({
    status: 200,
    body: {
      removed: true,
      refund: { amountRefundedPaise: 0, refundPct: 0, rail: null },
    },
  });
  expect(await leftForAPerson(seat.paymentId)).toEqual({
    items: 0,
    refundCalls: 0,
  });
});

describe("a `free_` seat that spent no credit (a 100 % discount), ₹8,000 list price", () => {
  const TWO_OF_EIGHT: ClassShape = {
    price: 800_000,
    sessions: 8,
    delivered: 2,
  };
  const NONE_DELIVERED: ClassShape = {
    price: 800_000,
    sessions: 8,
    delivered: 0,
  };
  const NOTHING_PAID = {
    status: 200,
    body: {
      removed: true,
      refund: {
        amountRefundedPaise: 0,
        refundPct: 100,
        rail: null,
        freeBooking: true,
      },
    },
  };
  const nothingShown = {
    expectedRefundPaise: 0,
    expectedCreditRestoresInFull: false,
    expectedPaid: false,
    expectedSupportDecides: false,
  };

  it("removed by the organiser from a class 2 of 8 delivered: nothing was paid, no item", async () => {
    const host = await seedHost();
    const cls = await seedClassUnderWay(host, TWO_OF_EIGHT);
    const seat = await freeIntentSeat(cls.appointmentId, 800_000, 0, 8);

    expect(await send(asHost(host), "class", cls.classId, seat.userId)).toEqual(
      NOTHING_PAID,
    );
    expect(await leftForAPerson(seat.paymentId)).toEqual({
      items: 0,
      refundCalls: 0,
    });
  });

  it("leaving a class 2 of 8 delivered: the preview says nothing was paid, and the leave writes no item", async () => {
    const host = await seedHost();
    const cls = await seedClassUnderWay(host, TWO_OF_EIGHT);
    const seat = await freeIntentSeat(cls.appointmentId, 800_000, 0, 8);
    const shown = await shownSeatTerms({
      kind: "class",
      eventId: cls.classId,
      userId: seat.userId,
    });
    expect(shown).toEqual(nothingShown);

    expect(
      (
        await send(
          asLearner(seat.userId),
          "class",
          cls.classId,
          seat.userId,
          shown,
        )
      ).status,
    ).toBe(200);
    expect(await leftForAPerson(seat.paymentId)).toEqual({
      items: 0,
      refundCalls: 0,
    });
  });

  it("leaving before anything is delivered never promises credits back", async () => {
    const host = await seedHost();
    const cls = await seedClassUnderWay(host, NONE_DELIVERED);
    const seat = await freeIntentSeat(cls.appointmentId, 800_000, 0, 8);
    const shown = await shownSeatTerms({
      kind: "class",
      eventId: cls.classId,
      userId: seat.userId,
    });
    expect(shown).toEqual(nothingShown);

    expect(
      (
        await send(
          asLearner(seat.userId),
          "class",
          cls.classId,
          seat.userId,
          shown,
        )
      ).status,
    ).toBe(200);
    expect(await leftForAPerson(seat.paymentId)).toEqual({
      items: 0,
      refundCalls: 0,
    });
  });
});
