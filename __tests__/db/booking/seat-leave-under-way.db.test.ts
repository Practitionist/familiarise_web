/**
 * A learner who leaves during a session forfeits it, so the leave and the
 * released-seat share must agree that a session is delivered once it is under
 * way. An 8-session class, session 1 under way (the clock half an hour into
 * it), nothing ended yet. Real participant DELETE, real Postgres.
 *  - A seat paid with credits cannot get credits back for part of the class
 *    automatically: the leave is left to a person, one `partial-credit` item is
 *    written, and no credits are restored.
 *  - A ₹8,000 seat with an earlier ₹2,000 refund that records no purpose is left
 *    to a person, as it is once session 1 has ended.
 */
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { freezeDateAt } from "../../fixtures/frozen-date";
import { HOUR_MS, seedHost } from "./harness";
import { seedClassUnderWay, type ClassShape } from "./harness-class-series";
import {
  refundedPaise,
  refundOnRows,
  refundOnRowsEachTest,
} from "./harness-refunds";
import { shownSeatTerms, spendReferralCredit } from "./harness-seat-leave";
import { sessionUser } from "./harness-session";
import { seedSeatBuyer } from "./harness-seats";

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

import { DELETE as classDelete } from "../../../app/api/participants/class/[classId]/route";

refundOnRowsEachTest();
afterEach(() => jest.useRealTimers());

const DAY_MS = 24 * HOUR_MS;
const NONE_DELIVERED: ClassShape = {
  price: 800_000,
  sessions: 8,
  delivered: 0,
};

const refundDoor = () =>
  jest.requireMock("../../../lib/payments/operations/booking-refund") as {
    refundBookingPayment: jest.Mock;
  };

/** A class of eight sessions, nothing delivered, and a seat bought twenty days ago with `payment`. */
async function classSeat(payment: {
  amount: number;
  originalAmount: number;
  paymentIntent: string;
}) {
  const host = await seedHost();
  const cls = await seedClassUnderWay(host, NONE_DELIVERED);
  const buyer = await seedSeatBuyer();
  const boughtAt = new Date(Date.now() - 20 * DAY_MS);
  const row = await prisma.payment.create({
    data: {
      amount: BigInt(payment.amount),
      originalAmount: BigInt(payment.originalAmount),
      paymentMethod: payment.amount === 0 ? "credits" : "card",
      paymentIntent: payment.paymentIntent,
      paymentGateway: "RAZORPAY",
      paymentStatus: "SUCCEEDED",
      userId: buyer.userId,
      appointmentId: cls.appointmentId,
      isMockPayment: true,
      createdAt: boughtAt,
      ...(payment.amount > 0
        ? {
            legs: {
              create: [{ source: "CARD", amountPaise: BigInt(payment.amount) }],
            },
          }
        : {}),
    },
  });
  await prisma.appointmentParticipant.create({
    data: {
      appointmentId: cls.appointmentId,
      userId: buyer.userId,
      role: "CONSULTEE",
      status: "CONFIRMED",
      paymentId: row.id,
      sessionsPurchased: 8,
      createdAt: boughtAt,
    },
  });
  const session1 = await prisma.appointmentOccurrence.findUniqueOrThrow({
    where: { id: cls.occurrenceIds[0] },
    select: { startsAt: true },
  });
  // A credit seat spent its whole list price in referral credit.
  if (payment.amount === 0) {
    await spendReferralCredit(buyer.userId, row.id, payment.originalAmount);
  }
  return { cls, userId: buyer.userId, paymentId: row.id, session1 };
}

async function leave(classId: string, userId: string, body: unknown) {
  sessionUser.current = {
    id: userId,
    role: "CONSULTEE",
    consultantProfileId: null,
    consulteeProfileId: null,
    name: "Learner",
  };
  const response = await classDelete(
    new Request(
      `http://localhost/api/participants/class/${classId}?userId=${userId}`,
      {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
    ),
    { params: Promise.resolve({ classId }) },
  );
  return response.status;
}

const items = (correlationId: string) =>
  prisma.systemEvent.count({ where: { correlationId } });

it("a seat paid with credits that leaves during session 1 is left to a person: one partial-credit item, no credits restored", async () => {
  const seat = await classSeat({
    amount: 0,
    originalAmount: 800_000,
    paymentIntent: `free_${randomUUID()}`,
  });
  freezeDateAt(
    new Date(seat.session1.startsAt.getTime() + HOUR_MS / 2).toISOString(),
  );
  const shown = await shownSeatTerms({
    kind: "class",
    eventId: seat.cls.classId,
    userId: seat.userId,
  });
  expect(shown).toEqual({
    expectedRefundPaise: 0,
    expectedCreditRestoresInFull: false,
    expectedPaid: true,
    expectedSupportDecides: true,
  });

  expect(await leave(seat.cls.classId, seat.userId, shown)).toBe(200);

  expect(await items(`partial-credit:${seat.paymentId}`)).toBe(1);
  expect(
    refundDoor().refundBookingPayment.mock.calls.filter(
      ([args]: [{ paymentId: string }]) => args.paymentId === seat.paymentId,
    ),
  ).toHaveLength(0);
  expect(
    (
      await prisma.payment.findUniqueOrThrow({
        where: { id: seat.paymentId },
        select: { refundOwedKey: true },
      })
    ).refundOwedKey,
  ).toBeNull();
});

it("a ₹8,000 seat with an unrecorded ₹2,000 refund that leaves during session 1 is left to a person: nothing sent, ₹2,000 in all", async () => {
  const seat = await classSeat({
    amount: 800_000,
    originalAmount: 800_000,
    paymentIntent: `order_dbtier_${randomUUID()}`,
  });
  await refundOnRows({
    paymentId: seat.paymentId,
    amountPaise: 200_000,
    dedupeKey: `admin-refund:${randomUUID()}`,
  });
  freezeDateAt(
    new Date(seat.session1.startsAt.getTime() + HOUR_MS / 2).toISOString(),
  );
  const shown = await shownSeatTerms({
    kind: "class",
    eventId: seat.cls.classId,
    userId: seat.userId,
  });
  expect(shown).toEqual({
    expectedRefundPaise: 0,
    expectedCreditRestoresInFull: false,
    expectedPaid: true,
    expectedSupportDecides: true,
  });

  expect(await leave(seat.cls.classId, seat.userId, shown)).toBe(200);

  expect(await refundedPaise(seat.paymentId)).toBe(200_000);
  expect(await items(`seat-share-unrecorded:${seat.paymentId}`)).toBe(1);
});
