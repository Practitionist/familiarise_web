/**
 * A learner's leave from a class under way is sized through the released-seat
 * share: the leave's notice price of the sessions it gives up, less everything
 * recorded as owed or paid for those sessions, capped at the balance; and when
 * a refund on the payment does not record what it paid for, nothing is sent
 * automatically and one operator item is written. The preview says so first,
 * and the leave confirms it. Real route, real Postgres.
 *
 * The seat: ₹8,000 for eight ₹1,000 sessions, two delivered, the other six more
 * than a day out, so every one is quoted in full.
 */
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { incidentRefundKey } from "../../../lib/booking/incident-keys";
import { freezeDateAt } from "../../fixtures/frozen-date";
import { seedHost } from "./harness";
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
import { shownSeatTerms } from "./harness-seat-leave";
import { sessionUser } from "./harness-session";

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

import { DELETE as leaveClass } from "../../../app/api/participants/class/[classId]/route";

refundOnRowsEachTest();
afterEach(() => jest.useRealTimers());

const EIGHT: ClassShape = { price: 800_000, sessions: 8, delivered: 2 };

async function seatUnderWay() {
  const host = await seedHost();
  const cls = await seedClassUnderWay(host, EIGHT);
  const buyer = await seatClassBuyer(cls, EIGHT);
  return { cls, buyer, session3: cls.occurrenceIds[2] };
}

async function leave(classId: string, userId: string, body: unknown) {
  sessionUser.current = {
    id: userId,
    role: "CONSULTEE",
    consultantProfileId: null,
    consulteeProfileId: null,
    name: "Learner",
  };
  const response = await leaveClass(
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

const seatStatus = async (appointmentId: string, userId: string) =>
  (
    await prisma.appointmentParticipant.findFirstOrThrow({
      where: { appointmentId, userId, role: "CONSULTEE" },
      select: { status: true },
    })
  ).status;

const operatorItems = (paymentId: string) =>
  prisma.systemEvent.count({
    where: { correlationId: `seat-share-unrecorded:${paymentId}` },
  });

/** A refund the operator sent by hand, recorded as settling one session's owed refund. */
async function recordedHandRefund(paymentId: string, sessionId: string) {
  await prisma.refund.create({
    data: {
      paymentId,
      amountPaise: BigInt(100_000),
      status: "SUCCEEDED",
      refundId: `rfnd_dbtier_${randomUUID()}`,
      dedupeKey: `ops:hand:${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      metadata: {
        settledOwed: {
          key: `occ:${sessionId}:pay:${paymentId}`,
          settledPaise: 100_000,
        },
      },
    },
  });
}

it("A: session 3 already refunded under its own key — the leave refunds ₹5,000, ₹6,000 in all", async () => {
  const { cls, buyer, session3 } = await seatUnderWay();
  await refundOnRows({
    paymentId: buyer.paymentId,
    amountPaise: 100_000,
    dedupeKey: `occ:${session3}:pay:${buyer.paymentId}`,
  });
  const seat = {
    kind: "class" as const,
    eventId: cls.classId,
    userId: buyer.userId,
  };
  const shown = await shownSeatTerms(seat);
  expect(shown).toEqual({
    expectedRefundPaise: 500_000,
    expectedCreditRestoresInFull: false,
    expectedPaid: true,
    expectedSupportDecides: false,
  });

  expect(await leave(cls.classId, buyer.userId, shown)).toBe(200);

  expect(await seatStatus(cls.appointmentId, buyer.userId)).toBe("CANCELLED");
  expect(await refundedPaise(buyer.paymentId)).toBe(600_000);
  expect(await operatorItems(buyer.paymentId)).toBe(0);
});

it("A, settled by hand: a recorded ₹1,000 hand refund for session 3 counts once — ₹5,000, ₹6,000 in all", async () => {
  const { cls, buyer, session3 } = await seatUnderWay();
  await recordedHandRefund(buyer.paymentId, session3);
  const seat = {
    kind: "class" as const,
    eventId: cls.classId,
    userId: buyer.userId,
  };
  const shown = await shownSeatTerms(seat);
  expect(shown.expectedRefundPaise).toBe(500_000);

  expect(await leave(cls.classId, buyer.userId, shown)).toBe(200);

  expect(await refundedPaise(buyer.paymentId)).toBe(600_000);
  expect(await operatorItems(buyer.paymentId)).toBe(0);
});

it("B: an unrecorded ₹2,000 hand refund — the preview says support decides, the leave releases the seat, sends nothing and writes one operator item", async () => {
  const { cls, buyer } = await seatUnderWay();
  await refundOnRows({
    paymentId: buyer.paymentId,
    amountPaise: 200_000,
    dedupeKey: `ops:${randomUUID()}`,
  });
  const seat = {
    kind: "class" as const,
    eventId: cls.classId,
    userId: buyer.userId,
  };
  const shown = await shownSeatTerms(seat);
  expect(shown).toEqual({
    expectedRefundPaise: 0,
    expectedCreditRestoresInFull: false,
    expectedPaid: true,
    expectedSupportDecides: true,
  });

  expect(await leave(cls.classId, buyer.userId, shown)).toBe(200);

  expect(await seatStatus(cls.appointmentId, buyer.userId)).toBe("CANCELLED");
  expect(await refundedPaise(buyer.paymentId)).toBe(200_000);
  expect(await operatorItems(buyer.paymentId)).toBe(1);
  expect(
    (
      await prisma.payment.findUniqueOrThrow({
        where: { id: buyer.paymentId },
        select: { refundOwedKey: true },
      })
    ).refundOwedKey,
  ).toBeNull();
});

it("B, confirming an amount instead: the leave is refused with support's terms and nothing is written", async () => {
  const { cls, buyer } = await seatUnderWay();
  await refundOnRows({
    paymentId: buyer.paymentId,
    amountPaise: 200_000,
    dedupeKey: `ops:${randomUUID()}`,
  });

  expect(
    await leave(cls.classId, buyer.userId, {
      expectedRefundPaise: 600_000,
      expectedCreditRestoresInFull: false,
      expectedPaid: true,
    }),
  ).toBe(409);

  expect(await seatStatus(cls.appointmentId, buyer.userId)).toBe("CONFIRMED");
  expect(await refundedPaise(buyer.paymentId)).toBe(200_000);
  expect(await operatorItems(buyer.paymentId)).toBe(0);
});

it("an incident refund for a past voided session is a separate obligation: the leave still refunds ₹6,000, ₹7,000 in all", async () => {
  const { cls, buyer } = await seatUnderWay();
  const session2 = cls.occurrenceIds[1];
  const voidedAt = new Date(Date.now() - 8 * 24 * 3_600_000);
  await prisma.appointmentOccurrence.update({
    where: { id: session2 },
    data: {
      completionStatus: "VOIDED",
      outcome: "PLATFORM_OUTAGE",
      outcomeAt: voidedAt,
      outcomeConfirmedAt: voidedAt,
      voidedAt,
      seatsSettledAt: voidedAt,
    },
  });
  await refundOnRows({
    paymentId: buyer.paymentId,
    amountPaise: 100_000,
    dedupeKey: incidentRefundKey(randomUUID(), session2, buyer.userId),
  });
  const seat = {
    kind: "class" as const,
    eventId: cls.classId,
    userId: buyer.userId,
  };
  const shown = await shownSeatTerms(seat);
  expect(shown.expectedRefundPaise).toBe(600_000);

  expect(await leave(cls.classId, buyer.userId, shown)).toBe(200);

  expect(await refundedPaise(buyer.paymentId)).toBe(700_000);
});

it("the learner's own leave keeps its notice tiers: the next session 12 hours away at 50 %, ₹5,500", async () => {
  const { cls, buyer, session3 } = await seatUnderWay();
  const next = await prisma.appointmentOccurrence.findUniqueOrThrow({
    where: { id: session3 },
    select: { startsAt: true },
  });
  freezeDateAt(
    new Date(next.startsAt.getTime() - 12 * 3_600_000).toISOString(),
  );
  const seat = {
    kind: "class" as const,
    eventId: cls.classId,
    userId: buyer.userId,
  };
  const shown = await shownSeatTerms(seat);
  expect(shown.expectedRefundPaise).toBe(550_000);

  expect(await leave(cls.classId, buyer.userId, shown)).toBe(200);

  expect(await refundedPaise(buyer.paymentId)).toBe(550_000);
});
