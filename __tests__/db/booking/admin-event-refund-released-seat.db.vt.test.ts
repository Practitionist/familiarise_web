/**
 * The admin whole-event refund sizes each class seat as a seat released now,
 * on real Postgres and through the real door: an ₹8,000 seat, eight ₹1,000
 * sessions, two delivered, is owed ₹6,000 in all. A recorded hand settlement
 * counts once; an unrecorded refund parks the seat with one operator row. A
 * webinar seat is still refunded its whole balance.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import "./harness-admin-refund-route.vt";
import prisma from "../../../lib/prisma";
import { seedUser } from "../seed";
import { opsAdmin } from "./harness-edges.vt";
import { refundedPaise, refundOnRowsEachTest } from "./harness-refunds.vt";
import { seedHeldSeat, seedWebinar } from "./harness-seats";
import {
  adminRefundsEvent as refundEvent,
  EIGHT_SESSIONS_TWO_HELD as SHAPE,
  handRefundSettlingOwed,
  operatorRows,
  paidClassSeat,
  plainRefund,
  sessionCancelledAndOwed,
} from "./harness-release-doors.vt";

vi.mock("../../../lib/auth-helpers", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).opsAdminAuthMock(),
);
vi.mock("../../../lib/novu/stage-then-attempt", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).noFlushMock(),
);

const UNIT = SHAPE.price / SHAPE.sessions;
const UNDELIVERED = UNIT * (SHAPE.sessions - SHAPE.delivered);

beforeAll(async () => {
  opsAdmin.id = (await seedUser("ADMIN")).userId;
});
refundOnRowsEachTest();

const classWithSeat = () => paidClassSeat(SHAPE);

describe("the admin whole-event refund of a class", () => {
  it("nothing else on the payment: every undelivered session, ₹6,000", async () => {
    const { cls, seat } = await classWithSeat();

    await refundEvent({ classId: cls.classId });

    expect(await refundedPaise(seat.paymentId)).toBe(UNDELIVERED);
    expect(await operatorRows(seat.paymentId)).toBe(0);
  });

  it("a recorded ₹1,000 hand settlement of session 3: ₹5,000 more, ₹6,000 in all", async () => {
    const { cls, seat } = await classWithSeat();
    await sessionCancelledAndOwed(cls, seat, SHAPE.delivered, UNIT);
    await handRefundSettlingOwed(seat.paymentId, UNIT);

    await refundEvent({ classId: cls.classId });

    expect(await refundedPaise(seat.paymentId)).toBe(UNDELIVERED);
  });

  it("an unrecorded ₹2,000 from the plain refund door: nothing sent for the seat, one operator row", async () => {
    const { cls, seat } = await classWithSeat();
    await plainRefund(seat.paymentId, 2 * UNIT);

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
