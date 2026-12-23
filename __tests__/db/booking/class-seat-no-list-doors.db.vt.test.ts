/**
 * A paid class seat that stores no list of the sessions it was sold is refused at every door that would size
 * its money, on real Postgres through the real doors: an ₹8,000 class of 8 sessions, two held, one seat with
 * its list and Cy's seat without one. Nothing moves for any seat; a door that tells a person "Our team has been
 * told" writes the one operator item for Cy's seat.
 */
import { beforeAll, expect, it, vi } from "vitest";
import "./harness-admin-refund-route.vt";
import "./harness-class-end.vt";
import "./harness-incident-walk.vt";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import { seedUser } from "../seed";
import { opsAdmin } from "./harness-edges.vt";
import { hostCancels } from "./harness-class-series.vt";
import { refundedPaise, refundOnRowsEachTest } from "./harness-refunds.vt";
import {
  EIGHT_SESSIONS_TWO_HELD as SHAPE,
  holdNextSessions,
  paidClassSeat,
} from "./harness-release-doors.vt";
import { itemsFor, paidSeat } from "./harness-sold-seats.vt";
import { banLearner } from "./harness-ban";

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
vi.mock("../../../lib/stream/access-revocation", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module.vt")>(
      "../../fixtures/noop-module.vt",
    )
  ).noopModule(),
);
/** How many of the next operator-item writes for a seat with no list fail. */
const mockItemWrite = vi.hoisted(() => ({ failNext: 0 }));
vi.mock("../../../lib/booking/seat-sessions-unknown", async () => {
  const actual = await vi.importActual<
    typeof import("../../../lib/booking/seat-sessions-unknown")
  >("../../../lib/booking/seat-sessions-unknown");
  return {
    ...actual,
    reportSeatSessionsUnknownFrom: async (error: unknown) => {
      if (mockItemWrite.failNext > 0) {
        mockItemWrite.failNext -= 1;
        throw new Error("the operator item could not be written");
      }
      return actual.reportSeatSessionsUnknownFrom(error);
    },
  };
});

import { POST as adminRefund } from "../../../app/api/admin/refunds/route";
import { stampClassEndRefundsOwed } from "../../../lib/payments/operations/event-refunds";

const NO_LIST =
  "We can't work out this seat's refund automatically. Our team has been told and will sort it out.";

beforeAll(async () => {
  opsAdmin.id = (await seedUser("ADMIN")).userId;
});
refundOnRowsEachTest();

/** The class with a listed seat and Cy's seat that stores no list. */
async function classWithUnlistedSeat() {
  const { host, cls, seat } = await paidClassSeat(SHAPE);
  const cy = await paidSeat(cls, SHAPE.price, [], 20);
  return { host, cls, seat, cy };
}

const statusOf = async (classId: string) =>
  (
    await prisma.class.findUniqueOrThrow({
      where: { id: classId },
      select: { status: true },
    })
  ).status;

const seatStatus = async (seatId: string) =>
  (
    await prisma.appointmentParticipant.findUniqueOrThrow({
      where: { id: seatId },
      select: { status: true },
    })
  ).status;

it("the host's cancel of the whole class is refused: the class stays on, nobody is refunded, and the team is told once", async () => {
  const { host, cls, seat, cy } = await classWithUnlistedSeat();

  for (let i = 0; i < 2; i += 1) {
    expect(await hostCancels(host, cls.appointmentId)).toEqual({
      status: 409,
      body: { error: NO_LIST, code: "SEAT_SESSIONS_UNKNOWN" },
    });
  }

  expect(await statusOf(cls.classId)).toBe("SCHEDULED");
  expect(await refundedPaise(seat.paymentId)).toBe(0);
  expect(await refundedPaise(cy.paymentId)).toBe(0);
  expect(await itemsFor(cy.seatId)).toBe(1);
});

it("the admin whole-event refund is refused before it is priced, and the team is told once", async () => {
  const { cls, seat, cy } = await classWithUnlistedSeat();

  const res = await adminRefund(
    new NextRequest("https://x.test/api/admin/refunds", {
      method: "POST",
      headers: { "Idempotency-Key": `event-${randomUUID()}` },
      body: JSON.stringify({
        classId: cls.classId,
        reason: "the class was a poor fit",
        confirm: "REFUND",
      }),
    }),
    { params: Promise.resolve({}) },
  );

  expect(res.status).toBe(409);
  expect(await res.json()).toMatchObject({ code: "SEAT_SESSIONS_UNKNOWN" });
  expect(await refundedPaise(seat.paymentId)).toBe(0);
  expect(await refundedPaise(cy.paymentId)).toBe(0);
  expect(await itemsFor(cy.seatId)).toBe(1);
});

it("a moderation ban of Cy leaves the seat for a person: the seat stays, nothing is owed, the ban lists the failure and the team is told once", async () => {
  const { cls, cy } = await classWithUnlistedSeat();

  const summary = await banLearner(cy.userId);

  expect(summary.failures).toEqual([
    expect.objectContaining({ kind: "class-attendance", id: cls.classId }),
  ]);
  expect(await seatStatus(cy.seatId)).toBe("CONFIRMED");
  const payment = await prisma.payment.findUniqueOrThrow({
    where: { id: cy.paymentId },
    select: { refundOwedKey: true },
  });
  expect(payment.refundOwedKey).toBeNull();
  expect(await refundedPaise(cy.paymentId)).toBe(0);
  expect(await itemsFor(cy.seatId)).toBe(1);
});

it("a ban whose first operator-item write fails still works through the learner's other class: both are listed, the second item is written", async () => {
  const first = await classWithUnlistedSeat();
  const { cls: other } = await paidClassSeat(SHAPE);
  const second = await paidSeat(other, SHAPE.price, [], 20, first.cy);
  mockItemWrite.failNext = 1;

  const summary = await banLearner(first.cy.userId);

  expect(summary.failures.map((f) => f.kind)).toEqual([
    "class-attendance",
    "class-attendance",
  ]);
  expect(
    (await itemsFor(first.cy.seatId)) + (await itemsFor(second.seatId)),
  ).toBe(1);
  expect(await seatStatus(second.seatId)).toBe("CONFIRMED");
});

it("class-end settlement refuses a class while a seat stores no list, and owes nobody anything", async () => {
  const { cls, seat, cy } = await classWithUnlistedSeat();
  // Sessions 3 to 6 held, 7 and 8 never scheduled: the listed seat would be owed ₹2,000 at class end.
  await holdNextSessions(cls.appointmentId, 4);
  await prisma.appointmentOccurrence.deleteMany({
    where: { appointmentId: cls.appointmentId, completionStatus: "SCHEDULED" },
  });

  // The completing transaction's own settlement; the class-end sweep runs it for every finished class at once.
  await expect(
    prisma.$transaction((tx) => stampClassEndRefundsOwed(tx, cls.classId)),
  ).rejects.toMatchObject({ code: "SEAT_SESSIONS_UNKNOWN" });

  expect(await statusOf(cls.classId)).toBe("SCHEDULED");
  const owed = await prisma.payment.findMany({
    where: { id: { in: [seat.paymentId, cy.paymentId] } },
    select: { refundOwedKey: true },
  });
  expect(owed.map((p) => p.refundOwedKey)).toEqual([null, null]);
  expect(await refundedPaise(seat.paymentId)).toBe(0);
});
