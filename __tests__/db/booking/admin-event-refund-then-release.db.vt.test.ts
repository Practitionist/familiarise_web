/**
 * The admin whole-event refund pays a class seat's undelivered sessions, so a
 * later door owes that seat only what the refund did not already return, on
 * real Postgres through the real admin route, the host's cancel route and the
 * class-end sweep: an ₹8,000 seat, eight ₹1,000 sessions, refunded ₹6,000 at
 * 2 delivered, is owed nothing more at 4 delivered or at class end. A re-run of
 * the admin door replays its own refund and sends nothing new.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import "./harness-admin-refund-route.vt";
import "./harness-class-end.vt";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { seedUser } from "../seed";
import { opsAdmin } from "./harness-edges.vt";
import { hostCancels } from "./harness-class-series.vt";
import { refundedPaise, refundOnRowsEachTest } from "./harness-refunds.vt";
import {
  adminRefundsEvent,
  classEndsAfter,
  EIGHT_SESSIONS_TWO_HELD as SHAPE,
  handRefundSettlingOwed as handRefund,
  holdNextSessions as deliverNext,
  nextRefundDriveFails as adminDriveFailsOnce,
  owedUnder,
  paidClassSeat,
} from "./harness-release-doors.vt";

vi.mock("../../../lib/auth-helpers", async () => ({
  ...(await (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).opsAdminAuthMock()),
  requireApiAuth: async () => ({
    session: {
      user: (
        await vi.importActual<typeof import("./harness-session.vt")>(
          "./harness-session.vt",
        )
      ).sessionUser.current,
    },
  }),
  isPrivileged: () => false,
}));
vi.mock("../../../lib/novu/stage-then-attempt", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).noFlushMock(),
);
vi.mock("../../../lib/stream/access-revocation", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module.vt")>(
      "../../fixtures/noop-module.vt",
    )
  ).noopModule(),
);

import {
  classSeriesLedgers,
  quoteWholeEventRefunds,
} from "../../../lib/payments/operations/event-refunds";
import {
  driveRefundOwed,
  markerFromRow,
  REFUND_OWED_SELECT,
} from "../../../lib/payments/operations/refund-owed";

const UNIT = SHAPE.price / SHAPE.sessions;

beforeAll(async () => {
  opsAdmin.id = (await seedUser("ADMIN")).userId;
});
refundOnRowsEachTest();

/** The admin whole-event refund of the class, as the Ops panel sends it. */
const adminRefundsClass = (classId: string) => adminRefundsEvent({ classId });

const classWithSeat = () => paidClassSeat(SHAPE);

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

    await classEndsAfter(cls, 4, seat.paymentId);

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

    await classEndsAfter(cls, 4, seat.paymentId);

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

    await classEndsAfter(cls, 3, seat.paymentId);

    expect(await refundedPaise(seat.paymentId)).toBe(6 * UNIT);
  });

  it("a hand refund that settled a support remedy is not this class's paid-back money: class end still owes its ₹2,000", async () => {
    const { cls, seat } = await classWithSeat();
    await owedUnder(
      seat.paymentId,
      UNIT,
      `case-recommendation:${randomUUID()}:pay:${seat.paymentId}`,
    );
    const settled = await handRefund(seat.paymentId, UNIT);
    expect(settled?.key.startsWith("case-recommendation:")).toBe(true);

    // Sessions 3 to 6 held, 7 and 8 never scheduled.
    await classEndsAfter(cls, 4, seat.paymentId);

    expect(await refundedPaise(seat.paymentId)).toBe(3 * UNIT);
  });
});
