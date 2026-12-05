/**
 * An organiser's no-fault removal from a class already under way refunds the
 * seat's undelivered share through the released-seat share and its guard:
 * every session not delivered at the removal instant in full (a session under
 * way counts as not delivered), less what is recorded as owed or paid for
 * them, capped at the balance. A webinar, or a class with nothing delivered,
 * keeps the balance. Real organiser route, real Postgres.
 *
 * The class seat: ₹8,000 for eight ₹1,000 sessions, two delivered.
 */
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { freezeDateAt } from "../../fixtures/frozen-date";
import { seedHost, type SeededHost } from "./harness";
import {
  seatClassBuyer,
  seedClassUnderWay,
  type ClassShape,
} from "./harness-class-series";
import {
  refundedPaise,
  refundOnRows,
  refundOnRowsEachTest,
} from "./harness-refunds";
import { spendReferralCredit } from "./harness-seat-leave";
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
/** The real appointment lock; the hook says when the removal has reached it. */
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
import { DELETE as removeFromWebinar } from "../../../app/api/participants/webinar/[webinarId]/route";
import { DELETE as removeFromClass } from "../../../app/api/participants/class/[classId]/route";

refundOnRowsEachTest();
afterEach(() => jest.useRealTimers());

const EIGHT: ClassShape = { price: 800_000, sessions: 8, delivered: 2 };

/** The host removes `userId` from the roster: no body, as the roster sends it. */
async function remove(
  host: SeededHost,
  kind: "webinar" | "class",
  eventId: string,
  userId: string,
) {
  sessionUser.current = {
    id: host.userId,
    role: "CONSULTANT",
    consultantProfileId: host.consultantProfileId,
    consulteeProfileId: null,
    name: "Host",
  };
  const request = new Request(
    `http://localhost/api/participants/${kind}/${eventId}?userId=${userId}`,
    { method: "DELETE" },
  );
  const response =
    kind === "webinar"
      ? await removeFromWebinar(request, {
          params: Promise.resolve({ webinarId: eventId }),
        })
      : await removeFromClass(request, {
          params: Promise.resolve({ classId: eventId }),
        });
  return { status: response.status, body: (await response.json()) as unknown };
}

/** The seat after the removal: its status and whether it is blocked from a rejoin. */
async function seatAfter(appointmentId: string, userId: string) {
  const seat = await prisma.appointmentParticipant.findFirstOrThrow({
    where: { appointmentId, userId, role: "CONSULTEE" },
    select: { status: true, removedByUserId: true },
  });
  return { status: seat.status, blocked: seat.removedByUserId !== null };
}

const operatorItems = (paymentId: string) =>
  prisma.systemEvent.count({
    where: { correlationId: `seat-share-unrecorded:${paymentId}` },
  });

async function classUnderWay(shape: ClassShape = EIGHT) {
  const host = await seedHost();
  const cls = await seedClassUnderWay(host, shape);
  const buyer = await seatClassBuyer(cls, shape);
  return { host, cls, buyer };
}

it("a class under way: the removal refunds the six undelivered sessions, ₹6,000", async () => {
  const { host, cls, buyer } = await classUnderWay();

  const removed = await remove(host, "class", cls.classId, buyer.userId);

  expect(removed.status).toBe(200);
  expect(await refundedPaise(buyer.paymentId)).toBe(600_000);
  expect(await seatAfter(cls.appointmentId, buyer.userId)).toEqual({
    status: "CANCELLED",
    blocked: true,
  });
});

it("a recorded ₹1,000 hand settlement for session 3 counts once: ₹5,000 more, ₹6,000 in all", async () => {
  const { host, cls, buyer } = await classUnderWay();
  await prisma.refund.create({
    data: {
      paymentId: buyer.paymentId,
      amountPaise: BigInt(100_000),
      status: "SUCCEEDED",
      refundId: `rfnd_dbtier_${randomUUID()}`,
      dedupeKey: `ops:hand:${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      metadata: {
        settledOwed: {
          key: `occ:${cls.occurrenceIds[2]}:pay:${buyer.paymentId}`,
          settledPaise: 100_000,
        },
      },
    },
  });

  expect((await remove(host, "class", cls.classId, buyer.userId)).status).toBe(
    200,
  );

  expect(await refundedPaise(buyer.paymentId)).toBe(600_000);
});

it("₹2,000 that records no purpose: nothing is sent, one operator item, the seat is released and blocked", async () => {
  const { host, cls, buyer } = await classUnderWay();
  await refundOnRows({
    paymentId: buyer.paymentId,
    amountPaise: 200_000,
    dedupeKey: `ops:${randomUUID()}`,
  });

  const removed = await remove(host, "class", cls.classId, buyer.userId);

  expect(removed).toEqual({
    status: 200,
    body: { removed: true, refund: null, supportReason: "UNRECORDED_REFUND" },
  });
  expect(await refundedPaise(buyer.paymentId)).toBe(200_000);
  expect(await operatorItems(buyer.paymentId)).toBe(1);
  expect(await seatAfter(cls.appointmentId, buyer.userId)).toEqual({
    status: "CANCELLED",
    blocked: true,
  });
});

it("a class with nothing delivered keeps the balance: ₹8,000", async () => {
  const { host, cls, buyer } = await classUnderWay({
    price: 800_000,
    sessions: 8,
    delivered: 0,
  });

  expect((await remove(host, "class", cls.classId, buyer.userId)).status).toBe(
    200,
  );

  expect(await refundedPaise(buyer.paymentId)).toBe(800_000);
});

it("a webinar keeps the balance: ₹500", async () => {
  const webinar = await seedWebinar({ capacity: 2 });
  const { buyer, payment } = await seedHeldSeat(webinar, {
    status: "SUCCEEDED",
    expiresAt: null,
  });

  const removed = await remove(
    webinar.host,
    "webinar",
    webinar.webinarId,
    buyer.userId,
  );

  expect(removed.status).toBe(200);
  expect(await refundedPaise(payment.id)).toBe(50_000);
});

it("a removal that waits on the lock across session 3's start still refunds it: a session under way is not delivered, ₹6,000", async () => {
  const { host, cls, buyer } = await classUnderWay();
  const session3 = await prisma.appointmentOccurrence.findUniqueOrThrow({
    where: { id: cls.occurrenceIds[2] },
    select: { startsAt: true },
  });
  freezeDateAt(new Date(session3.startsAt.getTime() - 30_000).toISOString());
  const held = await lockAppointment(cls.appointmentId);
  const arrived = new Promise<void>((resolve) => {
    mockLockHook.arrived = resolve;
  });

  const pending = remove(host, "class", cls.classId, buyer.userId);
  await arrived;
  await new Promise((resolve) => setTimeout(resolve, 400));
  jest.setSystemTime(new Date(session3.startsAt.getTime() + 30_000));
  await unlockAppointment(held);

  expect((await pending).status).toBe(200);
  expect(await refundedPaise(buyer.paymentId)).toBe(600_000);
});

it("a seat paid with credits removed from a class under way is returned by a person: the answer says credits, one partial-credit item, nothing restored", async () => {
  const host = await seedHost();
  const cls = await seedClassUnderWay(host, EIGHT);
  const buyer = await seedSeatBuyer();
  const payment = await prisma.payment.create({
    data: {
      amount: BigInt(0),
      originalAmount: BigInt(800_000),
      paymentMethod: "credits",
      paymentIntent: `free_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      paymentStatus: "SUCCEEDED",
      userId: buyer.userId,
      appointmentId: cls.appointmentId,
      isMockPayment: true,
      createdAt: new Date(Date.now() - 20 * 24 * 3_600_000),
    },
  });
  await prisma.appointmentParticipant.create({
    data: {
      appointmentId: cls.appointmentId,
      userId: buyer.userId,
      role: "CONSULTEE",
      status: "CONFIRMED",
      paymentId: payment.id,
      sessionsPurchased: 8,
      createdAt: new Date(Date.now() - 20 * 24 * 3_600_000),
    },
  });
  await spendReferralCredit(buyer.userId, payment.id, 800_000);

  const removed = await remove(host, "class", cls.classId, buyer.userId);

  expect(removed).toEqual({
    status: 200,
    body: { removed: true, refund: null, supportReason: "PARTIAL_CREDIT" },
  });
  expect(
    await prisma.systemEvent.count({
      where: { correlationId: `partial-credit:${payment.id}` },
    }),
  ).toBe(1);
  const door = jest.requireMock(
    "../../../lib/payments/operations/booking-refund",
  ) as { refundBookingPayment: jest.Mock };
  expect(
    door.refundBookingPayment.mock.calls.filter(
      ([args]: [{ paymentId: string }]) => args.paymentId === payment.id,
    ),
  ).toHaveLength(0);
});
