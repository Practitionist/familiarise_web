/**
 * A class seat is sold on one instant, on real Postgres: the sessions it pays for and the hold that dates it
 * come from the same clock, so a session that starts while checkout waits is not sold under a later hold.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { seedHost, seedOneToOne } from "./harness";
import { seedBuyer } from "./harness-host";
import {
  classCheckoutInput,
  seedLateJoinClass,
} from "./harness-class-series.vt";
import { expectOpenOrderPayable } from "./harness-open-order";
import { priorSeatRead as mockPriorSeatRead } from "./harness-edges.vt";

vi.mock("../../../lib/payments/index", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).orderGatewayMock(),
);
vi.mock("../../../lib/compliance/dpdp", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).consentGrantedMock(),
);
vi.mock("../../../lib/novu", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module.vt")>(
      "../../fixtures/noop-module.vt",
    )
  ).noopModule(),
);
vi.mock("../../../lib/payments/checkout/seats", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).priorSeatReadMock(),
);

/** Holds the commit after the seat handler, before the payment row is inserted, until `release` resolves. */
const mockBeforePaymentRow = vi.hoisted(() => ({
  release: null as null | (() => Promise<void>),
}));
vi.mock("../../../lib/payments/checkout/occupancy-validate", async () => {
  const actual = await vi.importActual<
    typeof import("../../../lib/payments/checkout/occupancy-validate")
  >("../../../lib/payments/checkout/occupancy-validate");
  return {
    ...actual,
    assertConsulteeHasNoOverlappingSession: async (
      ...args: Parameters<typeof actual.assertConsulteeHasNoOverlappingSession>
    ) => {
      const release = mockBeforePaymentRow.release;
      mockBeforePaymentRow.release = null;
      await release?.();
      return actual.assertConsulteeHasNoOverlappingSession(...args);
    },
  };
});

import { handleCheckout } from "../../../lib/payments/checkout";
import { CLASS_SESSIONS_SHOWN_CHANGED_MESSAGE } from "../../../lib/booking/class-enrolment";
import {
  SEAT_HELD_SESSION_SELECT,
  seatHeldSession,
  seatSessionClaim,
} from "../../../lib/booking/seat-session";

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
    where: { appointmentId, userId, role: "LEARNER" },
    select: {
      sessionsPurchased: true,
      sessionsSold: true,
      holdStartedAt: true,
    },
  });

const ordersOf = (appointmentId: string, userId: string) =>
  prisma.payment.count({ where: { appointmentId, userId } });

/** Waits until the clock is past `at`. */
const until = (at: Date) => async () => {
  while (Date.now() <= at.getTime() + 100) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
};

afterEach(() => {
  mockPriorSeatRead.skip = 0;
  mockPriorSeatRead.release = null;
  mockBeforePaymentRow.release = null;
});

it("refuses with a changed price, and sells no seat or order, when session 1 starts while checkout waits on its last read", async () => {
  const { cls, startsAt, buyer } = await aboutToStart();
  mockPriorSeatRead.skip = 1;
  mockPriorSeatRead.release = until(startsAt);

  const refusal = await handleCheckout(
    await classCheckoutInput(cls, `crossing-${randomUUID()}`),
    buyer.userId,
  ).catch((error: unknown) => error);

  expect(mockPriorSeatRead.release).toBeNull();
  expect(await seatOf(cls.appointmentId, buyer.userId)).toBeNull();
  expect(await ordersOf(cls.appointmentId, buyer.userId)).toBe(0);
  expect(refusal).toMatchObject({ code: "CLASS_PRICE_CHANGED" });
});

it("refuses a page that showed both sessions once session 1 has started, sells no seat or order, and sells session 2 to the offer read again", async () => {
  const { cls, startsAt, buyer } = await aboutToStart();
  const shownBeforeStart = await classCheckoutInput(
    cls,
    `stale-page-${randomUUID()}`,
  );
  await until(startsAt)();

  const refusal = await handleCheckout(shownBeforeStart, buyer.userId).catch(
    (error: unknown) => error,
  );

  expect(refusal).toMatchObject({
    code: "CLASS_PRICE_CHANGED",
    message: CLASS_SESSIONS_SHOWN_CHANGED_MESSAGE,
  });
  expect(await seatOf(cls.appointmentId, buyer.userId)).toBeNull();
  expect(await ordersOf(cls.appointmentId, buyer.userId)).toBe(0);

  await handleCheckout(
    await classCheckoutInput(cls, `read-again-${randomUUID()}`),
    buyer.userId,
  );

  expect(await seatOf(cls.appointmentId, buyer.userId)).toMatchObject({
    sessionsPurchased: 1,
    sessionsSold: [2],
  });
  expect(await ordersOf(cls.appointmentId, buyer.userId)).toBe(1);
});

it("resumes its open order under a new key that shows the same sessions, and leaves it payable when a request that shows others is refused", async () => {
  const cls = await seedLateJoinClass(await seedHost(), PRICE);
  const buyer = await seedBuyer();
  const first = await classCheckoutInput(cls, `first-${randomUUID()}`);
  const opened = await handleCheckout(first, buyer.userId);

  const again = await handleCheckout(
    { ...first, clientIdempotencyKey: `again-${randomUUID()}` },
    buyer.userId,
  );

  expect(again).toMatchObject({
    reused: true,
    orderId: opened.paymentIntent.id,
  });
  expect(await ordersOf(cls.appointmentId, buyer.userId)).toBe(1);

  // Session 2 alone is neither the open order's list nor what is on sale.
  const refusal = await handleCheckout(
    {
      ...first,
      classSessionsShown: [2],
      clientIdempotencyKey: `other-${randomUUID()}`,
    },
    buyer.userId,
  ).catch((error: unknown) => error);

  expect(refusal).toMatchObject({
    code: "CLASS_PRICE_CHANGED",
    message: CLASS_SESSIONS_SHOWN_CHANGED_MESSAGE,
  });
  await expectOpenOrderPayable({
    appointmentId: cls.appointmentId,
    userId: buyer.userId,
    orderId: opened.paymentIntent.id,
    metadata: {
      appointmentType: "CLASS",
      planId: cls.classPlanId,
      eventId: cls.classId,
    },
  });
  expect(await seatOf(cls.appointmentId, buyer.userId)).toMatchObject({
    sessionsSold: [1, 2],
  });
});

it("refuses the first page's list once session 1 has started and keeps its order, then replaces that order for the offer read again", async () => {
  const { cls, startsAt, buyer } = await aboutToStart();
  const first = await classCheckoutInput(cls, `first-${randomUUID()}`);
  const opened = await handleCheckout(first, buyer.userId);
  await until(startsAt)();
  const orderNow = () =>
    prisma.payment.findFirstOrThrow({
      where: { appointmentId: cls.appointmentId, userId: buyer.userId },
      select: { paymentIntent: true, paymentStatus: true },
    });

  const refusal = await handleCheckout(
    { ...first, clientIdempotencyKey: `stale-${randomUUID()}` },
    buyer.userId,
  ).catch((error: unknown) => error);

  expect(refusal).toMatchObject({ code: "CLASS_PRICE_CHANGED" });
  expect(await orderNow()).toEqual({
    paymentIntent: opened.paymentIntent.id,
    paymentStatus: "PENDING",
  });

  const replaced = await handleCheckout(
    await classCheckoutInput(cls, `read-again-${randomUUID()}`),
    buyer.userId,
  );

  expect(replaced).not.toHaveProperty("reused");
  expect(replaced.paymentIntent.id).not.toBe(opened.paymentIntent.id);
  expect(await orderNow()).toEqual({
    paymentIntent: replaced.paymentIntent.id,
    paymentStatus: "PENDING",
  });
  expect(await seatOf(cls.appointmentId, buyer.userId)).toMatchObject({
    sessionsPurchased: 1,
    sessionsSold: [2],
  });
});

it("holds both sessions from the instant it decided on when the read returns before the start", async () => {
  const { cls, startsAt, buyer } = await aboutToStart();

  await handleCheckout(
    await classCheckoutInput(cls, `control-${randomUUID()}`),
    buyer.userId,
  );

  const seat = await seatOf(cls.appointmentId, buyer.userId);
  expect(seat?.sessionsPurchased).toBe(2);
  expect(seat!.holdStartedAt!.getTime()).toBeLessThan(startsAt.getTime());
  expect(await ordersOf(cls.appointmentId, buyer.userId)).toBe(1);
});

it("a sale decided before the start holds that session even when its payment row is written after it", async () => {
  const { cls, startsAt, buyer } = await aboutToStart();
  // The seat is decided and stamped before the start; the commit then waits past it before inserting the order.
  // Armed at the handler's prior-seat read, so the earlier pre-commit overlap checks pass straight through.
  mockPriorSeatRead.skip = 1;
  mockPriorSeatRead.release = async () => {
    mockBeforePaymentRow.release = until(startsAt);
  };

  await handleCheckout(
    await classCheckoutInput(cls, `late-row-${randomUUID()}`),
    buyer.userId,
  );

  expect(mockBeforePaymentRow.release).toBeNull();
  const seat = await prisma.appointmentParticipant.findFirstOrThrow({
    where: { appointmentId: cls.appointmentId, userId: buyer.userId },
    select: { ...SEAT_HELD_SESSION_SELECT, status: true },
  });
  expect(seat.payment!.createdAt.getTime()).toBeGreaterThan(startsAt.getTime());
  // Report eligibility and settlement both count the session the sale was decided before.
  expect(seatHeldSession(seat, { startsAt })).toBe(true);
  expect(
    seatSessionClaim(
      { startsAt },
      { ...seat, status: "CONFIRMED" },
      seat.payment!,
    ),
  ).toBe("refund");
});

describe("the calendar of a buyer who joins after session 1", () => {
  /** Session 1 starts at `startsAt`, session 2 is days ahead; the buyer has another expert's consultation over session `clash`. */
  async function lateJoinerBusyOver(clash: 0 | 1, startsAt: Date) {
    const cls = await seedLateJoinClass(await seedHost(), PRICE);
    // Hand-set: session 1 has started.
    await prisma.appointmentOccurrence.update({
      where: { id: cls.occurrenceIds[0] },
      data: { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
    });
    const buyer = await seedBuyer();
    const window = await prisma.appointmentOccurrence.findUniqueOrThrow({
      where: { id: cls.occurrenceIds[clash] },
      select: { startsAt: true, endsAt: true },
    });
    await seedOneToOne("consultation", await seedHost(), buyer, window, {
      status: "APPROVED",
      isTentative: false,
    });
    const outcome = await handleCheckout(
      await classCheckoutInput(cls, `clash-${randomUUID()}`),
      buyer.userId,
    ).catch((error: unknown) => error);
    return { outcome, seat: await seatOf(cls.appointmentId, buyer.userId) };
  }

  const YESTERDAY = () => new Date(Date.now() - 24 * HOUR_MS);

  it.each([
    ["the session already over", YESTERDAY],
    ["the session under way", () => new Date(Date.now() - HOUR_MS / 2)],
  ])("sells the seat over a clash with %s", async (_what, startsAt) => {
    const { seat } = await lateJoinerBusyOver(0, startsAt());
    expect(seat).toMatchObject({ sessionsSold: [2] });
  });

  it("refuses a clash with the session they are sold", async () => {
    const { outcome, seat } = await lateJoinerBusyOver(1, YESTERDAY());
    expect(outcome).toMatchObject({
      message: "You already have a session booked during this time.",
    });
    expect(seat).toBeNull();
  });
});
