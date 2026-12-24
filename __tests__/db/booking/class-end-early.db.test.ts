/**
 * The host ends a class early through the real door, on real Postgres: each seat gets back exactly what it was not
 * given, once, whatever settles later, and keeps its place on a class that reads Completed.
 * The seat: ₹8,000 for eight ₹1,000 sessions, two held.
 */
import { expect, it, vi } from "vitest";
import "./harness-cancel-route";
import prisma from "../../../lib/prisma";
import {
  EIGHT_SESSIONS_TWO_HELD,
  paidClassSeat,
  plainRefund,
} from "./harness-release-doors";
import { seatClassBuyer } from "./harness-class-series";
import { refundedPaise, refundOnRowsEachTest } from "./harness-refunds";
import { UNIT } from "./harness-sold-seats";

vi.mock("../../../lib/cron/with-cron-lock", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).cronLockPassThroughMock(),
);
vi.mock("../../../lib/payments/index", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).orderGatewayMock(),
);

import {
  endClassEarly,
  previewClassEndEarly,
} from "../../../lib/booking/class-end-early";
import {
  cancelClassSession,
  readHostedClass,
} from "../../../lib/booking/class-sessions";
import { settleCancelledSessions } from "../../../scripts/appointments/settle-cancelled-sessions";

refundOnRowsEachTest();

async function runningClass() {
  const world = await paidClassSeat(EIGHT_SESSIONS_TWO_HELD);
  const hosted = await readHostedClass(world.cls.appointmentId);
  if (!hosted.found) throw new Error("class not seeded");
  const end = async (expected?: number) =>
    endClassEarly({
      hosted,
      actorUserId: world.host.userId,
      byExpert: true,
      expectedRefundPaise:
        expected ?? (await previewClassEndEarly(hosted)).refundPaise ?? -1,
    });
  return { ...world, hosted, end };
}
const strikes = (appointmentId: string) =>
  prisma.systemEvent.count({
    where: {
      message: { startsWith: "Expert reliability strike" },
      context: { path: ["appointmentId"], equals: appointmentId },
    },
  });
const seatStatus = async (appointmentId: string, userId: string) =>
  (
    await prisma.appointmentParticipant.findFirstOrThrow({
      where: { appointmentId, userId },
      select: { status: true },
    })
  ).status;

it("returns the six sessions not held, once, keeps the seat, completes the class and strikes once", async () => {
  const { cls, seat, end } = await runningClass();
  await expect(end()).resolves.toMatchObject({ held: 2, sold: 8 });
  expect(await refundedPaise(seat.paymentId)).toBe(6 * UNIT);
  await expect(end(6 * UNIT)).resolves.toMatchObject({ refund: null });
  expect(await refundedPaise(seat.paymentId)).toBe(6 * UNIT);
  expect(await strikes(cls.appointmentId)).toBe(1);
  expect(await seatStatus(cls.appointmentId, seat.userId)).toBe("CONFIRMED");
  const row = await prisma.class.findUniqueOrThrow({
    where: { id: cls.classId },
    select: { status: true },
  });
  expect(row.status).toBe("COMPLETED");
});

it("pays a session the host had cancelled and not made up with the rest, and the 14-day job pays it no second time", async () => {
  const { host, cls, seat, hosted, end } = await runningClass();
  const next = await prisma.appointmentOccurrence.findFirstOrThrow({
    where: { appointmentId: cls.appointmentId, completionStatus: "SCHEDULED" },
    orderBy: { startsAt: "asc" },
    select: { id: true },
  });
  await cancelClassSession(hosted, next.id, host.userId);
  await end();
  expect(await refundedPaise(seat.paymentId)).toBe(6 * UNIT);
  await prisma.appointmentOccurrence.update({
    where: { id: next.id },
    data: { hostCancelledAt: new Date(Date.now() - 20 * 86_400_000) },
  });
  await settleCancelledSessions();
  expect(await refundedPaise(seat.paymentId)).toBe(6 * UNIT);
});

it("takes off a session the learner already got back", async () => {
  const { cls, seat, end } = await runningClass();
  const next = await prisma.appointmentOccurrence.findFirstOrThrow({
    where: { appointmentId: cls.appointmentId, completionStatus: "SCHEDULED" },
    select: { id: true },
  });
  await plainRefund(seat.paymentId, UNIT, {
    dedupeKey: `occ:${next.id}:pay:${seat.paymentId}`,
  });
  await end();
  expect(await refundedPaise(seat.paymentId)).toBe(6 * UNIT);
});

it("sizes every seat, and refuses the whole end for a figure that is not the one shown", async () => {
  const { cls, seat, end } = await runningClass();
  const second = await seatClassBuyer(cls, EIGHT_SESSIONS_TWO_HELD);
  await expect(end(6 * UNIT)).rejects.toMatchObject({
    code: "CLASS_END_QUOTE_CHANGED",
  });
  expect(await strikes(cls.appointmentId)).toBe(0);
  expect(await refundedPaise(seat.paymentId)).toBe(0);
  await end();
  for (const { paymentId } of [seat, second]) {
    expect(await refundedPaise(paymentId)).toBe(6 * UNIT);
  }
});
