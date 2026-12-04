/**
 * The admin whole-event refund pays a class seat's undelivered sessions, so a
 * later door owes that seat only what the refund did not already return, on
 * real Postgres through the real admin route, the host's cancel route and the
 * class-end sweep: an ₹8,000 seat, eight ₹1,000 sessions, refunded ₹6,000 at
 * 2 delivered, is owed nothing more at 4 delivered or at class end. A re-run of
 * the admin door replays its own refund and sends nothing new.
 */
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import { seedUser } from "../seed";
import { opsAdmin } from "./harness-edges";
import { HOUR_MS, seedHost } from "./harness";
import {
  hostCancels,
  seatClassBuyer,
  seedClassUnderWay,
} from "./harness-class-series";
import { refundedPaise, refundOnRowsEachTest } from "./harness-refunds";

jest.mock("../../../lib/auth-helpers", () => ({
  ...jest.requireActual("./harness-edges").opsAdminAuthMock(),
  requireApiAuth: async () => ({
    session: {
      user: jest.requireActual("./harness-session").sessionUser.current,
    },
  }),
  isPrivileged: () => false,
}));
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
jest.mock("../../../lib/novu", () =>
  jest.requireActual("../../fixtures/noop-module").noopModule(),
);
jest.mock("../../../lib/novu/service", () =>
  jest.requireActual("../../fixtures/noop-module").noopModule(),
);
jest.mock("../../../lib/novu/stage-then-attempt", () =>
  jest.requireActual("./harness-edges").noFlushMock(),
);
jest.mock("../../../lib/email/render", () =>
  jest.requireActual("./harness-edges").renderedEmailMock(),
);
jest.mock("../../../lib/stream/access-revocation", () =>
  jest.requireActual("../../fixtures/noop-module").noopModule(),
);
jest.mock("../../../lib/booking/session-outcome-sweep", () => ({
  ...jest.requireActual("../../../lib/booking/session-outcome-sweep"),
  alertStaleNeedsHuman: jest.fn(async () => undefined),
}));

import { POST as adminRefund } from "../../../app/api/admin/refunds/route";
import { autoCompleteAppointments } from "../../../scripts/appointments/auto-complete-appointments";
import {
  classSeriesLedgers,
  quoteWholeEventRefunds,
} from "../../../lib/payments/operations/event-refunds";
import {
  driveRefundOwed,
  markerFromRow,
  REFUND_OWED_SELECT,
  settleOwedByHand,
  stampOwedOrHeld,
} from "../../../lib/payments/operations/refund-owed";
import {
  REFUNDABLE_BALANCE_SELECT,
  refundableBalancePaise,
} from "../../../lib/payments/refundable-balance";

const SHAPE = { price: 800_000, sessions: 8, delivered: 2 };
const UNIT = SHAPE.price / SHAPE.sessions;
const DAY_MS = 24 * HOUR_MS;

beforeAll(async () => {
  opsAdmin.id = (await seedUser("ADMIN")).userId;
});
refundOnRowsEachTest();

/** The admin whole-event refund of the class, as the Ops panel sends it. */
async function adminRefundsClass(classId: string) {
  const res = await adminRefund(
    new NextRequest("https://x.test/api/admin/refunds", {
      method: "POST",
      headers: { "Idempotency-Key": `event-${randomUUID()}` },
      body: JSON.stringify({ classId, reason: "the class was a poor fit" }),
    }),
    { params: Promise.resolve({}) },
  );
  expect(res.status).toBe(200);
}

/** The next `count` sessions are held: moved into the past and completed. */
async function deliverNext(appointmentId: string, count: number) {
  const next = await prisma.appointmentOccurrence.findMany({
    where: { appointmentId, completionStatus: "SCHEDULED" },
    orderBy: { startsAt: "asc" },
    take: count,
  });
  for (const [i, o] of next.entries()) {
    const startsAt = new Date(Date.now() - (count + 1 - i) * DAY_MS);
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

async function classWithSeat() {
  const host = await seedHost();
  const cls = await seedClassUnderWay(host, SHAPE);
  const seat = await seatClassBuyer(cls, SHAPE);
  return { host, cls, seat };
}

describe("an admin whole-event refund counts against the seat's undelivered sessions", () => {
  it("₹6,000 at 2 delivered, then the host cancels at 4 delivered: nothing more, ₹6,000 in all, and the preview says so", async () => {
    const { host, cls, seat } = await classWithSeat();
    await adminRefundsClass(cls.classId);
    expect(await refundedPaise(seat.paymentId)).toBe(6 * UNIT);
    await deliverNext(cls.appointmentId, 2);

    const quote = await quoteWholeEventRefunds(
      "class",
      cls.classId,
      await classSeriesLedgers(cls.classId),
    );
    expect(quote.owedPaise).toBe(0);
    expect((await hostCancels(host, cls.appointmentId)).status).toBe(200);

    expect(await refundedPaise(seat.paymentId)).toBe(6 * UNIT);
  });

  it("₹6,000 at 2 delivered, then 4 more held and the last 2 never scheduled: class end owes nothing more", async () => {
    const { cls, seat } = await classWithSeat();
    await adminRefundsClass(cls.classId);
    await deliverNext(cls.appointmentId, 4);
    await prisma.appointmentOccurrence.deleteMany({
      where: {
        appointmentId: cls.appointmentId,
        completionStatus: "SCHEDULED",
      },
    });

    await autoCompleteAppointments({ startedAt: Date.now() });

    const done = await prisma.class.findUniqueOrThrow({
      where: { id: cls.classId },
      select: { status: true },
    });
    expect(done.status).toBe("COMPLETED");
    const row = await prisma.payment.findUniqueOrThrow({
      where: { id: seat.paymentId },
      select: REFUND_OWED_SELECT,
    });
    const marker = markerFromRow(row);
    if (marker) await driveRefundOwed(marker);
    expect(await refundedPaise(seat.paymentId)).toBe(6 * UNIT);
  });

  it("a re-run of the admin door replays its own refund and sends nothing new", async () => {
    const { cls, seat } = await classWithSeat();
    await adminRefundsClass(cls.classId);
    await adminRefundsClass(cls.classId);

    expect(await refundedPaise(seat.paymentId)).toBe(6 * UNIT);
    expect(
      await prisma.refund.count({
        where: { paymentId: seat.paymentId, status: "SUCCEEDED" },
      }),
    ).toBe(1);
  });
});

/** The gateway refuses the admin door's drive once, so its ₹6,000 marker stays owed on the payment. */
function adminDriveFailsOnce() {
  const door = jest.requireMock(
    "../../../lib/payments/operations/booking-refund",
  ) as { refundBookingPayment: jest.Mock };
  door.refundBookingPayment.mockImplementationOnce(async () => {
    throw new Error("gateway unavailable");
  });
}

/** The operator's refund door: a hand refund that settles the payment's owed marker and records it. */
const handRefund = (paymentId: string, handPaise: number) =>
  prisma.$transaction(async (tx) => {
    const payment = await tx.payment.findUniqueOrThrow({
      where: { id: paymentId },
      select: { amount: true, ...REFUNDABLE_BALANCE_SELECT },
    });
    const settled = await settleOwedByHand(tx, paymentId, {
      kind: "amount",
      handPaise,
      refundableBeforePaise: refundableBalancePaise(
        Number(payment.amount),
        payment,
      ),
    });
    await tx.refund.create({
      data: {
        paymentId,
        amountPaise: BigInt(handPaise),
        status: "SUCCEEDED",
        cascadedAt: new Date(),
        refundId: `rfnd_hand_${randomUUID()}`,
        dedupeKey: `admin-refund:ops:${paymentId}:${randomUUID()}`,
        paymentGateway: "RAZORPAY",
        metadata: settled ? { settledOwed: settled } : {},
      },
    });
    return settled;
  });

/** Sessions 3 to `3 + held - 1` held, the rest never scheduled, then the class-end sweep and its refund. */
async function classEnds(
  cls: { classId: string; appointmentId: string },
  held: number,
  paymentId: string,
) {
  await deliverNext(cls.appointmentId, held);
  await prisma.appointmentOccurrence.deleteMany({
    where: { appointmentId: cls.appointmentId, completionStatus: "SCHEDULED" },
  });
  await autoCompleteAppointments({ startedAt: Date.now() });
  const done = await prisma.class.findUniqueOrThrow({
    where: { id: cls.classId },
    select: { status: true },
  });
  expect(done.status).toBe("COMPLETED");
  const row = await prisma.payment.findUniqueOrThrow({
    where: { id: paymentId },
    select: REFUND_OWED_SELECT,
  });
  const marker = markerFromRow(row);
  if (marker) await driveRefundOwed(marker);
}

describe("a hand refund counts for the obligation its record names", () => {
  it("the admin door's ₹6,000 settled by hand at 2 delivered, then 4 more held and 2 never scheduled: class end owes nothing more, ₹6,000 in all", async () => {
    const { cls, seat } = await classWithSeat();
    adminDriveFailsOnce();
    await adminRefundsClass(cls.classId);
    expect(await refundedPaise(seat.paymentId)).toBe(0);
    const settled = await handRefund(seat.paymentId, 6 * UNIT);
    expect(settled?.key).toBe(
      `admin-event-refund:${cls.classId}:pay:${seat.paymentId}`,
    );

    await classEnds(cls, 4, seat.paymentId);

    expect(await refundedPaise(seat.paymentId)).toBe(6 * UNIT);
  });

  it("₹4,000 of the admin door's ₹6,000 settled by hand and the ₹2,000 left sent under its key, then 3 more held and 3 never scheduled: class end owes nothing more, ₹6,000 in all", async () => {
    const { cls, seat } = await classWithSeat();
    adminDriveFailsOnce();
    await adminRefundsClass(cls.classId);
    await handRefund(seat.paymentId, 4 * UNIT);
    const left = markerFromRow(
      await prisma.payment.findUniqueOrThrow({
        where: { id: seat.paymentId },
        select: REFUND_OWED_SELECT,
      }),
    );
    expect(left?.amountPaise).toBe(2 * UNIT);
    if (left) await driveRefundOwed(left);
    expect(await refundedPaise(seat.paymentId)).toBe(6 * UNIT);

    await classEnds(cls, 3, seat.paymentId);

    expect(await refundedPaise(seat.paymentId)).toBe(6 * UNIT);
  });

  it("a hand refund that settled a support remedy is not this class's paid-back money: class end still owes its ₹2,000", async () => {
    const { cls, seat } = await classWithSeat();
    await prisma.$transaction((tx) =>
      stampOwedOrHeld(tx, {
        paymentId: seat.paymentId,
        amountPaise: UNIT,
        key: `case-recommendation:${randomUUID()}:pay:${seat.paymentId}`,
        reason: "support remedy",
      }),
    );
    const settled = await handRefund(seat.paymentId, UNIT);
    expect(settled?.key.startsWith("case-recommendation:")).toBe(true);

    // Sessions 3 to 6 held, 7 and 8 never scheduled.
    await classEnds(cls, 4, seat.paymentId);

    expect(await refundedPaise(seat.paymentId)).toBe(3 * UNIT);
  });
});
