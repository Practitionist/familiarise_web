/**
 * The admin whole-event refund sizes each class seat as a seat released now,
 * on real Postgres and through the real door: an ₹8,000 seat, eight ₹1,000
 * sessions, two delivered, is owed ₹6,000 in all. A recorded hand settlement
 * counts once; an unrecorded refund parks the seat with one operator row. A
 * webinar seat is still refunded its whole balance.
 */
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import { seedUser } from "../seed";
import { opsAdmin } from "./harness-edges";
import { seedHost } from "./harness";
import { seatClassBuyer, seedClassUnderWay } from "./harness-class-series";
import { refundedPaise, refundOnRowsEachTest } from "./harness-refunds";
import { seedHeldSeat, seedWebinar } from "./harness-seats";

jest.mock("../../../lib/auth-helpers", () =>
  jest.requireActual("./harness-edges").opsAdminAuthMock(),
);
jest.mock("../../../lib/backoffice/money-limit", () =>
  jest.requireActual("./harness-edges").moneyBudgetMock(),
);
jest.mock("../../../lib/payments/index", () =>
  jest.requireActual("./harness-edges").orderGatewayMock(),
);
jest.mock("../../../lib/compliance/dpdp", () =>
  jest.requireActual("./harness-edges").consentGrantedMock(),
);
jest.mock("../../../lib/rate-limit", () =>
  jest.requireActual("./harness-edges").rateLimitMock(),
);
jest.mock("../../../lib/novu/stage-then-attempt", () =>
  jest.requireActual("./harness-edges").noFlushMock(),
);
jest.mock("../../../lib/email/render", () =>
  jest.requireActual("./harness-edges").renderedEmailMock(),
);

import { POST as adminRefund } from "../../../app/api/admin/refunds/route";
import { occurrenceRefundKey } from "../../../lib/booking/class-sessions";
import {
  settleOwedByHand,
  stampOwedOrHeld,
} from "../../../lib/payments/operations/refund-owed";
import {
  REFUNDABLE_BALANCE_SELECT,
  refundableBalancePaise,
} from "../../../lib/payments/refundable-balance";
import { SEAT_SHARE_UNRECORDED_PREFIX } from "../../../lib/payments/operations/refund-purpose";

const SHAPE = { price: 800_000, sessions: 8, delivered: 2 };
const UNIT = SHAPE.price / SHAPE.sessions;
const UNDELIVERED = UNIT * (SHAPE.sessions - SHAPE.delivered);

beforeAll(async () => {
  opsAdmin.id = (await seedUser("ADMIN")).userId;
});
refundOnRowsEachTest();

/** The whole-event door, as the Ops panel calls it. */
async function refundEvent(body: { classId: string } | { webinarId: string }) {
  const res = await adminRefund(
    new NextRequest("https://x.test/api/admin/refunds", {
      method: "POST",
      headers: { "Idempotency-Key": `event-${randomUUID()}` },
      body: JSON.stringify({ ...body, reason: "the class was a poor fit" }),
    }),
    { params: Promise.resolve({}) },
  );
  expect(res.status).toBe(200);
}

const operatorRows = (paymentId: string) =>
  prisma.systemEvent.count({
    where: { correlationId: `${SEAT_SHARE_UNRECORDED_PREFIX}${paymentId}` },
  });

async function classWithSeat() {
  const host = await seedHost();
  const cls = await seedClassUnderWay(host, SHAPE);
  const seat = await seatClassBuyer(cls, SHAPE);
  return { cls, seat };
}

describe("the admin whole-event refund of a class", () => {
  it("nothing else on the payment: every undelivered session, ₹6,000", async () => {
    const { cls, seat } = await classWithSeat();

    await refundEvent({ classId: cls.classId });

    expect(await refundedPaise(seat.paymentId)).toBe(UNDELIVERED);
    expect(await operatorRows(seat.paymentId)).toBe(0);
  });

  it("a recorded ₹1,000 hand settlement of session 3: ₹5,000 more, ₹6,000 in all", async () => {
    const { cls, seat } = await classWithSeat();
    const occurrenceId = cls.occurrenceIds[SHAPE.delivered];
    await prisma.appointmentOccurrence.update({
      where: { id: occurrenceId },
      data: { completionStatus: "CANCELLED", hostCancelledAt: new Date() },
    });
    await prisma.$transaction(async (tx) => {
      await stampOwedOrHeld(tx, {
        paymentId: seat.paymentId,
        amountPaise: UNIT,
        key: occurrenceRefundKey(occurrenceId, seat.paymentId),
        reason: "session cancelled by the host",
      });
      const payment = await tx.payment.findUniqueOrThrow({
        where: { id: seat.paymentId },
        select: { amount: true, ...REFUNDABLE_BALANCE_SELECT },
      });
      const settled = await settleOwedByHand(tx, seat.paymentId, {
        kind: "amount",
        handPaise: UNIT,
        refundableBeforePaise: refundableBalancePaise(
          Number(payment.amount),
          payment,
        ),
      });
      await tx.refund.create({
        data: {
          paymentId: seat.paymentId,
          amountPaise: BigInt(UNIT),
          status: "SUCCEEDED",
          refundId: `rfnd_hand_${randomUUID()}`,
          dedupeKey: `admin-refund:ops:${seat.paymentId}:${randomUUID()}`,
          paymentGateway: "RAZORPAY",
          metadata: settled ? { settledOwed: settled } : {},
        },
      });
    });

    await refundEvent({ classId: cls.classId });

    expect(await refundedPaise(seat.paymentId)).toBe(UNDELIVERED);
  });

  it("an unrecorded ₹2,000 from the plain refund door: nothing sent for the seat, one operator row", async () => {
    const { cls, seat } = await classWithSeat();
    await prisma.refund.create({
      data: {
        paymentId: seat.paymentId,
        amountPaise: BigInt(2 * UNIT),
        status: "SUCCEEDED",
        refundId: `rfnd_plain_${randomUUID()}`,
        dedupeKey: `admin-refund:ops:${seat.paymentId}:${randomUUID()}`,
        paymentGateway: "RAZORPAY",
      },
    });

    await refundEvent({ classId: cls.classId });

    expect(await refundedPaise(seat.paymentId)).toBe(2 * UNIT);
    expect(await operatorRows(seat.paymentId)).toBe(1);
  });
});

describe("the admin whole-event refund of a webinar", () => {
  it("refunds a seat its whole balance, as before", async () => {
    const webinar = await seedWebinar({ capacity: 10, price: 50_000 });
    const { payment } = await seedHeldSeat(webinar, {
      status: "SUCCEEDED",
      expiresAt: null,
    });

    await refundEvent({ webinarId: webinar.webinarId });

    expect(await refundedPaise(payment.id)).toBe(50_000);
  });

  it("refunds a webinar already held its whole ₹500: the operator's decision, not sized by delivery", async () => {
    const webinar = await seedWebinar({
      capacity: 10,
      price: 50_000,
      startsAt: new Date(Date.now() - 3 * 86_400_000),
    });
    const { payment } = await seedHeldSeat(webinar, {
      status: "SUCCEEDED",
      expiresAt: null,
    });
    // The buyer joined before the webinar was held, so delivery-based sizing would owe nothing.
    const joined = new Date(Date.now() - 5 * 86_400_000);
    await prisma.payment.update({
      where: { id: payment.id },
      data: { createdAt: joined },
    });
    await prisma.appointmentParticipant.updateMany({
      where: { appointmentId: webinar.appointmentId, paymentId: payment.id },
      data: { createdAt: joined },
    });

    await refundEvent({ webinarId: webinar.webinarId });

    expect(await refundedPaise(payment.id)).toBe(50_000);
  });
});
