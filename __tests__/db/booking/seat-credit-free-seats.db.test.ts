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
 *  - A credit seat an operator already returned in part cannot be restored
 *    whole again: the quote says support decides, the leave answers
 *    `PARTIAL_CREDIT`, and its commit writes the one item.
 */
import "./harness-seat-leave-route";
import prisma from "../../../lib/prisma";
import { HOUR_MS, seedHost } from "./harness";
import { seedClassUnderWay, type ClassShape } from "./harness-class-series";
import {
  SeatReleaseAnswerSchema,
  seatReleaseSentence,
} from "../../../lib/events/removal-result";
import { refundedPaise, refundOnRowsEachTest } from "./harness-refunds";
import { shownSeatTerms } from "./harness-seat-leave";
import {
  asHost,
  asLearner,
  creditPartlyReturned,
  DAY_MS,
  freeIntentSeat,
  leftForAPerson,
  seatAfter,
  sendSeatDelete,
} from "./harness-seat-leave-route";
import { seedHeldSeat, seedWebinar } from "./harness-seats";

refundOnRowsEachTest();

const send = (
  actor: Record<string, unknown>,
  kind: "webinar" | "class",
  eventId: string,
  userId: string,
  body?: unknown,
) => sendSeatDelete(actor, { kind, eventId, userId }, body);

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

it("leaving a class seat that spent ₹8,000 of credit, ₹1,000 of it already returned, before anything is delivered: support decides, one item, no refund call", async () => {
  const host = await seedHost();
  const cls = await seedClassUnderWay(host, {
    price: 800_000,
    sessions: 8,
    delivered: 0,
  });
  const seat = await freeIntentSeat(cls.appointmentId, 800_000, 800_000, 8);
  await creditPartlyReturned(seat.paymentId, 100_000);
  const ref = {
    kind: "class" as const,
    eventId: cls.classId,
    userId: seat.userId,
  };
  const shown = await shownSeatTerms(ref);
  expect(shown).toEqual({
    expectedRefundPaise: 0,
    expectedCreditRestoresInFull: false,
    expectedPaid: true,
    expectedSupportDecides: true,
  });

  const left = await send(
    asLearner(seat.userId),
    "class",
    cls.classId,
    seat.userId,
    shown,
  );

  expect(left).toEqual({
    status: 200,
    body: { removed: true, refund: null, supportReason: "PARTIAL_CREDIT" },
  });
  expect(
    seatReleaseSentence(SeatReleaseAnswerSchema.parse(left.body), "learner"),
  ).toBe(
    "You paid with credits, and credits for part of a class can't be returned automatically, so our support team will return the credits for the sessions you haven't had.",
  );
  expect(await leftForAPerson(seat.paymentId)).toEqual({
    items: 1,
    refundCalls: 0,
  });
});
