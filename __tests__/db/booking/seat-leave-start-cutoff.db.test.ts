/**
 * A learner's leave is decided at the instant it is priced under the event's
 * appointment lock, not at the route's earlier read. The test holds the real
 * appointment lock, sends the learner's leave through the real participant
 * DELETE (which passes the route's early check and then waits on the lock),
 * moves the clock across a session start, and releases the lock:
 *  - a webinar that started during the wait refuses the leave, with the seat,
 *    the money and the marker untouched;
 *  - a class whose last session started during the wait refuses the same way;
 *  - a class exit whose next session started during the wait no longer matches
 *    the quote the learner confirmed, and the quote check refuses it.
 */
import prisma from "../../../lib/prisma";
import { readRefundQuoteChanged } from "../../../lib/appointments/cancel-requote";
import { freezeDateAt } from "../../fixtures/frozen-date";
import { HOUR_MS, seedHost } from "./harness";
import {
  CLASS_UNDER_WAY,
  seatClassBuyer,
  seedClassUnderWay,
} from "./harness-class-series";
import { refundedPaise, refundOnRowsEachTest } from "./harness-refunds";
import { shownSeatTerms } from "./harness-seat-leave";
import { sessionUser } from "./harness-session";
import { seedHeldSeat, seedWebinar } from "./harness-seats";

jest.mock("../../../lib/auth-helpers", () =>
  jest.requireActual("./harness-session").authAsSessionUser(),
);
jest.mock("../../../lib/rate-limit", () =>
  jest.requireActual("./harness-session").rateLimitOff(),
);
jest.mock("../../../lib/novu", () =>
  jest.requireActual("../../fixtures/noop-module").noopModule(),
);
/** The seat access intent is written for real; only the Stream drive is stubbed. */
jest.mock("../../../lib/stream/access-revocation", () => ({
  revokeEndedSeatAccess: jest.fn(async () => undefined),
  persistSeatRevocation: jest.fn(async () => undefined),
  persistSeatRevocationInTx: jest.requireActual(
    "../../../lib/stream/access-revocation",
  ).persistSeatRevocationInTx,
}));
/** The real appointment lock; the hook says when the leave has reached it. */
const mockLockHook = { arrived: null as null | (() => void) };
jest.mock("../../../utils/appointmentlock", () => {
  const actual = jest.requireActual("../../../utils/appointmentlock");
  return {
    ...actual,
    withAppointmentLock: (...args: unknown[]) => {
      mockLockHook.arrived?.();
      mockLockHook.arrived = null;
      return actual.withAppointmentLock(...args);
    },
  };
});

import {
  lockAppointment,
  unlockAppointment,
} from "../../../utils/appointmentlock";
import { DELETE as leaveWebinar } from "../../../app/api/participants/webinar/[webinarId]/route";
import { DELETE as leaveClass } from "../../../app/api/participants/class/[classId]/route";

refundOnRowsEachTest();
afterEach(() => jest.useRealTimers());

const DAY_MS = 24 * HOUR_MS;

type Seat = { kind: "webinar" | "class"; eventId: string; userId: string };

function leave(seat: Seat, body: unknown, exit = false) {
  sessionUser.current = {
    id: seat.userId,
    role: "CONSULTEE",
    consultantProfileId: null,
    consulteeProfileId: null,
    name: "Learner",
  };
  const query = `userId=${seat.userId}${exit ? "&mode=exit" : ""}`;
  const request = new Request(
    `http://localhost/api/participants/${seat.kind}/${seat.eventId}?${query}`,
    {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    },
  );
  return seat.kind === "webinar"
    ? leaveWebinar(request, {
        params: Promise.resolve({ webinarId: seat.eventId }),
      })
    : leaveClass(request, {
        params: Promise.resolve({ classId: seat.eventId }),
      });
}

/**
 * Holds the event's appointment lock, sends the leave, and once the leave is
 * waiting on that lock moves the clock to `after` and lets it through.
 */
async function leaveWaitingAcross(
  appointmentId: string,
  after: Date,
  send: () => Promise<Response>,
) {
  const held = await lockAppointment(appointmentId);
  const arrived = new Promise<void>((resolve) => {
    mockLockHook.arrived = resolve;
  });
  const pending = send();
  await arrived;
  // At least one refused acquire: the leave is waiting behind the held lock.
  await new Promise((resolve) => setTimeout(resolve, 400));
  jest.setSystemTime(after);
  await unlockAppointment(held);
  const response = await pending;
  return { status: response.status, body: (await response.json()) as unknown };
}

/** What a release would have written, read back from the tables. */
async function untouched(
  appointmentId: string,
  userId: string,
  paymentId: string,
) {
  const seat = await prisma.appointmentParticipant.findFirstOrThrow({
    where: { appointmentId, userId, role: "CONSULTEE" },
    select: { id: true, status: true },
  });
  const payment = await prisma.payment.findUniqueOrThrow({
    where: { id: paymentId },
    select: { refundOwedKey: true },
  });
  return {
    seat: seat.status,
    seatHistory: await prisma.bookingStatusHistory.count({
      where: { entity: "SEAT", entityId: seat.id },
    }),
    refundOwedKey: payment.refundOwedKey,
    accessIntents: await prisma.streamRevocationRetry.count({
      where: { kind: "SEAT_ACCESS_REVOKE", planId: appointmentId, userId },
    }),
    refunded: await refundedPaise(paymentId),
  };
}

const NOTHING_WRITTEN = {
  seat: "CONFIRMED",
  seatHistory: 0,
  refundOwedKey: null,
  accessIntents: 0,
  refunded: 0,
};

it("a webinar that starts while the leave waits on the lock refuses the full refund it showed", async () => {
  const startsAt = new Date(Date.now() + DAY_MS);
  const webinar = await seedWebinar({ capacity: 1, startsAt });
  const { buyer, payment } = await seedHeldSeat(webinar, {
    status: "SUCCEEDED",
    expiresAt: null,
  });
  // The host moved the session after the purchase, so the leave refunds in full up to the start.
  await prisma.appointmentOccurrence.updateMany({
    where: { appointmentId: webinar.appointmentId },
    data: { movedAt: new Date() },
  });
  const seat: Seat = {
    kind: "webinar",
    eventId: webinar.webinarId,
    userId: buyer.userId,
  };
  freezeDateAt(new Date(startsAt.getTime() - 30_000).toISOString());
  const shown = await shownSeatTerms(seat);
  expect(shown).toEqual({
    expectedRefundPaise: 50_000,
    expectedCreditRestoresInFull: false,
    expectedPaid: true,
    expectedSupportDecides: false,
  });

  const answer = await leaveWaitingAcross(
    webinar.appointmentId,
    new Date(startsAt.getTime() + 30_000),
    () => leave(seat, shown),
  );

  expect(answer).toEqual({
    status: 409,
    body: {
      error: "Cannot leave an event that has already started.",
      code: "EVENT_STARTED",
      errorType: "EVENT_STARTED",
    },
  });
  expect(
    await untouched(webinar.appointmentId, buyer.userId, payment.id),
  ).toEqual(NOTHING_WRITTEN);
});

it("a class whose last session starts while the leave waits refuses the leave", async () => {
  const host = await seedHost();
  const shape = { price: 200_000, sessions: 2, delivered: 1 };
  const cls = await seedClassUnderWay(host, shape);
  const buyer = await seatClassBuyer(cls, shape);
  const startsAt = new Date(Date.now() + DAY_MS);
  await prisma.appointmentOccurrence.update({
    where: { id: cls.occurrenceIds[1] },
    data: { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
  });
  const seat: Seat = {
    kind: "class",
    eventId: cls.classId,
    userId: buyer.userId,
  };
  freezeDateAt(new Date(startsAt.getTime() - 30_000).toISOString());
  const shown = await shownSeatTerms(seat);
  // Inside two hours the last session's tier refunds nothing, so the click confirms ₹0.
  expect(shown).toEqual({
    expectedRefundPaise: 0,
    expectedCreditRestoresInFull: false,
    expectedPaid: true,
    expectedSupportDecides: false,
  });

  const answer = await leaveWaitingAcross(
    cls.appointmentId,
    new Date(startsAt.getTime() + 30_000),
    () => leave(seat, shown),
  );

  expect(answer).toEqual({
    status: 409,
    body: {
      error: "Cannot leave a class after its last session has started.",
      code: "EVENT_STARTED",
      errorType: "EVENT_STARTED",
    },
  });
  expect(
    await untouched(cls.appointmentId, buyer.userId, buyer.paymentId),
  ).toEqual(NOTHING_WRITTEN);
});

it("a class exit whose next session starts while it waits no longer matches the confirmed quote", async () => {
  const host = await seedHost();
  const cls = await seedClassUnderWay(host, CLASS_UNDER_WAY);
  const buyer = await seatClassBuyer(cls, CLASS_UNDER_WAY);
  // Three upcoming sessions voided as host-absent in the last three days: the exit right.
  for (const [i, id] of cls.occurrenceIds.slice(3, 6).entries()) {
    await prisma.appointmentOccurrence.update({
      where: { id },
      data: {
        completionStatus: "VOIDED",
        voidedAt: new Date(Date.now() - (i + 1) * DAY_MS),
        outcome: "HOST_ABSENT",
        outcomeConfirmedAt: new Date(),
      },
    });
  }
  const next = await prisma.appointmentOccurrence.findUniqueOrThrow({
    where: { id: cls.occurrenceIds[6] },
    select: { startsAt: true },
  });
  const seat: Seat = {
    kind: "class",
    eventId: cls.classId,
    userId: buyer.userId,
  };
  freezeDateAt(new Date(next.startsAt.getTime() - 30_000).toISOString());
  const shown = await shownSeatTerms({ ...seat, exit: true });
  expect(shown.expectedRefundPaise).toBe(7_000);

  const answer = await leaveWaitingAcross(
    cls.appointmentId,
    new Date(next.startsAt.getTime() + 30_000),
    () => leave(seat, shown, true),
  );

  expect(answer.status).toBe(409);
  expect(readRefundQuoteChanged(answer.body)).toEqual({
    code: "REFUND_QUOTE_CHANGED",
    refundPaise: 6_000,
    refundPct: 60,
    creditRestoresInFull: false,
  });
  expect(
    await untouched(cls.appointmentId, buyer.userId, buyer.paymentId),
  ).toEqual(NOTHING_WRITTEN);
});
