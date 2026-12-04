/**
 * Class-end settlement keeps its own sum, the sessions sold that no row ever
 * placed, and asks a person when the payment carries a refund that does not
 * record what it paid for: an ₹8,000 seat of eight ₹1,000 sessions, six held
 * and two never scheduled, is owed ₹2,000 at class end. Real Postgres, the real
 * completing sweep.
 */
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { seedHost } from "./harness";

jest.mock("../../../lib/novu", () =>
  jest.requireActual("../../fixtures/noop-module").noopModule(),
);
jest.mock("../../../lib/novu/service", () =>
  jest.requireActual("../../fixtures/noop-module").noopModule(),
);
jest.mock("../../../lib/novu/stage-then-attempt", () => ({
  __esModule: true,
  flushNotificationsAfter: jest.fn(async () => undefined),
}));
jest.mock("../../../lib/booking/session-outcome-sweep", () => ({
  ...jest.requireActual("../../../lib/booking/session-outcome-sweep"),
  alertStaleNeedsHuman: jest.fn(async () => undefined),
}));

import { autoCompleteAppointments } from "../../../scripts/appointments/auto-complete-appointments";
import { CLASS_END_UNRECORDED_PREFIX } from "../../../lib/payments/operations/refund-purpose";
import { seatClassBuyer, seedClassUnderWay } from "./harness-class-series";
import { refundOnRowsEachTest } from "./harness-refunds";

refundOnRowsEachTest();

/** Eight ₹1,000 sessions sold, six held; the two future rows are dropped, so they were never scheduled. */
const SHAPE = { price: 800_000, sessions: 8, delivered: 6 };

async function seatOnShortClass() {
  const host = await seedHost();
  const cls = await seedClassUnderWay(host, SHAPE);
  await prisma.appointmentOccurrence.deleteMany({
    where: { appointmentId: cls.appointmentId, completionStatus: "SCHEDULED" },
  });
  const seat = await seatClassBuyer(cls, SHAPE);
  return { cls, seat };
}

const handRefund = (
  paymentId: string,
  amountPaise: number,
  dedupeKey: string,
) =>
  prisma.refund.create({
    data: {
      paymentId,
      amountPaise: BigInt(amountPaise),
      status: "SUCCEEDED",
      refundId: `rfnd_hand_${randomUUID()}`,
      dedupeKey,
      paymentGateway: "RAZORPAY",
    },
  });

const owedOf = (paymentId: string) =>
  prisma.payment.findUniqueOrThrow({
    where: { id: paymentId },
    select: { refundOwedKey: true, refundOwedPaise: true },
  });

const rowsFor = (classId: string, paymentId: string) =>
  prisma.systemEvent.findMany({
    where: {
      correlationId: `${CLASS_END_UNRECORDED_PREFIX}${classId}:pay:${paymentId}`,
    },
    select: { message: true },
  });

describe("class-end settlement and a refund with no recorded purpose", () => {
  it("nothing else on the payment: ₹2,000 owed for the two sessions never scheduled", async () => {
    const { cls, seat } = await seatOnShortClass();

    await autoCompleteAppointments({ startedAt: Date.now() });

    const owed = await owedOf(seat.paymentId);
    expect(owed.refundOwedKey).toBe(
      `class-end:${cls.classId}:pay:${seat.paymentId}`,
    );
    expect(Number(owed.refundOwedPaise)).toBe(200_000);
    expect(await rowsFor(cls.classId, seat.paymentId)).toHaveLength(0);
  });

  it("₹2,000 already sent by hand with no record: nothing owed, one row with the facts, once", async () => {
    const { cls, seat } = await seatOnShortClass();
    await handRefund(
      seat.paymentId,
      200_000,
      `admin-refund:ops:${seat.paymentId}:${randomUUID()}`,
    );

    await autoCompleteAppointments({ startedAt: Date.now() });
    await autoCompleteAppointments({ startedAt: Date.now() });

    const done = await prisma.class.findUniqueOrThrow({
      where: { id: cls.classId },
      select: { status: true },
    });
    expect(done.status).toBe("COMPLETED");
    expect((await owedOf(seat.paymentId)).refundOwedKey).toBeNull();
    const rows = await rowsFor(cls.classId, seat.paymentId);
    expect(rows).toHaveLength(1);
    expect(rows[0].message).toContain("Sessions sold: 8; scheduled: 6.");
    expect(rows[0].message).toContain(
      "Owed for the 2 never scheduled: ₹2000.00.",
    );
    expect(rows[0].message).toContain("Refunded so far: ₹2000.00 under");
    expect(rows[0].message).toContain("Refundable balance: ₹6000.00.");
  });

  it("a refund keyed to another obligation does not hold it back: ₹2,000 owed", async () => {
    const { seat } = await seatOnShortClass();
    await handRefund(
      seat.paymentId,
      50_000,
      `case-recommendation:${randomUUID()}:pay:${seat.paymentId}`,
    );

    await autoCompleteAppointments({ startedAt: Date.now() });

    expect(Number((await owedOf(seat.paymentId)).refundOwedPaise)).toBe(
      200_000,
    );
  });
});
