/**
 * A STAFF member who removes an attendee through the organiser's door refunds that seat, so the removal is held to the
 * staff refund limits: refused with nothing released, or one audit row that counts the refund. Real route, real Postgres.
 */
import { afterEach, beforeEach, expect, it } from "vitest";
import "./harness-seat-leave-route";
import prisma from "../../../lib/prisma";
import { rollingRefundPaise } from "../../../lib/support/money-policy";
import { seedUser } from "../seed";
import { seedHost } from "./harness";
import { seatClassBuyer, seedClassUnderWay } from "./harness-class-series";
import { refundedPaise, refundOnRowsEachTest } from "./harness-refunds";
import {
  asHost,
  NOTHING_WRITTEN,
  releaseWrites,
  seatAfter,
  sendSeatDelete,
} from "./harness-seat-leave-route";
import { sessionUser } from "./harness-session";

refundOnRowsEachTest();

const LIMIT = 500_000;
let staffId = "";
beforeEach(async () => {
  staffId = (await seedUser("STAFF")).userId;
  sessionUser.privileged = true;
});
afterEach(() => {
  sessionUser.privileged = false;
});

const operator = (id: string, role: "STAFF" | "ADMIN") => ({
  id,
  role,
  expertProfileId: null,
  learnerProfileId: null,
  name: "Ops",
});

/** A class with nothing delivered, so a removal refunds the seat's whole price. */
async function seatAt(price: number) {
  const shape = { price, sessions: 4, delivered: 0 };
  const host = await seedHost();
  const cls = await seedClassUnderWay(host, shape);
  const buyer = await seatClassBuyer(cls, shape);
  const ref = {
    kind: "class" as const,
    eventId: cls.classId,
    userId: buyer.userId,
  };
  return { host, ...cls, ...buyer, ref };
}
const counted = () => rollingRefundPaise(prisma, staffId, new Date());

it("above ₹5,000 on the payment: refused in plain words with the seat, its payment and the log untouched; an admin removes it", async () => {
  const seat = await seatAt(LIMIT + 1);

  const refused = await sendSeatDelete(operator(staffId, "STAFF"), seat.ref);

  expect(refused).toEqual({
    status: 403,
    body: {
      code: "ADMIN_REQUIRED",
      error: expect.stringContaining("An admin can decide it"),
    },
  });
  expect(
    await releaseWrites(seat.appointmentId, seat.userId, seat.paymentId),
  ).toEqual(NOTHING_WRITTEN);
  expect(
    await prisma.opsActionLog.count({ where: { actorUserId: staffId } }),
  ).toBe(0);

  const { userId } = await seedUser("ADMIN");
  expect(
    (await sendSeatDelete(operator(userId, "ADMIN"), seat.ref)).status,
  ).toBe(200);
  expect(await refundedPaise(seat.paymentId)).toBe(LIMIT + 1);
});

it("at the limit: the seat goes, its refund is sent, and one audit row counts it; a repeat adds nothing", async () => {
  const seat = await seatAt(LIMIT);

  for (let click = 0; click < 2; click += 1) {
    expect(
      (await sendSeatDelete(operator(staffId, "STAFF"), seat.ref)).status,
    ).toBe(200);
  }

  expect(await refundedPaise(seat.paymentId)).toBe(LIMIT);
  expect(await seatAfter(seat.appointmentId, seat.userId)).toMatchObject({
    status: "CANCELLED",
  });
  expect(
    await prisma.opsActionLog.findMany({
      where: { actorUserId: staffId },
      select: { action: true, targetKind: true, after: true },
    }),
  ).toEqual([
    {
      action: "appointment.seat.remove",
      targetKind: "AppointmentParticipant",
      after: { paymentId: seat.paymentId, reservedPaise: LIMIT },
    },
  ]);
});

it("counts with the member's other refunds of the last 24 hours", async () => {
  await prisma.opsActionLog.create({
    data: {
      actorUserId: staffId,
      actorRole: "STAFF",
      surface: "classSeries.support",
      action: "session.set-outcome",
      targetKind: "AppointmentOccurrence",
      targetId: "earlier-session",
      reason: "earlier decision",
      after: { status: "SUCCEEDED", reservedPaise: 2_600_000 },
    },
  });
  const over = await seatAt(400_001);
  expect(
    (await sendSeatDelete(operator(staffId, "STAFF"), over.ref)).body,
  ).toMatchObject({ code: "STAFF_DAILY_LIMIT" });
  const fits = await seatAt(400_000);
  expect(
    (await sendSeatDelete(operator(staffId, "STAFF"), fits.ref)).status,
  ).toBe(200);
  expect(await counted()).toBe(3_000_000);
});

it("the class's own host is not limited and leaves no operator row", async () => {
  sessionUser.privileged = false;
  const seat = await seatAt(LIMIT + 1);
  expect((await sendSeatDelete(asHost(seat.host), seat.ref)).status).toBe(200);
  expect(
    await prisma.opsActionLog.count({
      where: { actorUserId: seat.host.userId },
    }),
  ).toBe(0);
});
