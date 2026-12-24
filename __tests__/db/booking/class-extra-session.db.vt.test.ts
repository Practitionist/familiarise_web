/**
 * The host adds and cancels a free extra session through the real doors, on real Postgres: the overlap constraint, the
 * learners' copies as seats come and go, two hosts' clicks at once, and the class's own cancel.
 * The seat: ₹8,000 for eight ₹1,000 sessions, two delivered, so the class may have two extras.
 */
import { expect, it, vi } from "vitest";
import "./harness-cancel-route.vt";
import prisma from "../../../lib/prisma";
import { HOUR_MS } from "./harness";
import {
  acceptedCoInstructor,
  hostCancels,
  seatClassBuyer,
} from "./harness-class-series.vt";
import { cancelFutureEngagementsForUser } from "../../../lib/moderation/cancel-user-engagements";
import { refundedPaise, refundOnRowsEachTest } from "./harness-refunds.vt";
import {
  EIGHT_SESSIONS_TWO_HELD,
  openTwentyDaysAhead,
  paidClassSeat,
} from "./harness-release-doors.vt";
import { UNIT } from "./harness-sold-seats.vt";

vi.mock("../../../lib/cron/with-cron-lock", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).cronLockPassThroughMock(),
);
vi.mock("../../../lib/payments/index", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).orderGatewayMock(),
);

import {
  addClassExtraSession,
  cancelClassExtraSession,
} from "../../../lib/booking/class-extra-session";
import { syncExtraSeats } from "../../../lib/booking/extra-session-seats";
import { leaveEventSeat } from "../../../lib/booking/seat-leave";

refundOnRowsEachTest();

async function openClass() {
  const world = await paidClassSeat(EIGHT_SESSIONS_TWO_HELD);
  const { hosted, startsAt } = await openTwentyDaysAhead(world.host, world.cls);
  const actorUserId = world.host.userId;
  const add = (hours = 0, minutes = 60) =>
    addClassExtraSession({
      hosted,
      startsAt: new Date(startsAt.getTime() + hours * HOUR_MS),
      minutes,
      actorUserId,
    });
  const cancel = (extraId: string) =>
    cancelClassExtraSession({ hosted, extraId, actorUserId });
  return { ...world, add, cancel };
}

const seatOn = async (extraId: string, userId: string) =>
  (
    await prisma.appointmentParticipant.findFirst({
      where: { appointmentId: extraId, userId },
      select: { status: true },
    })
  )?.status;
const sessionOf = (extraId: string) =>
  prisma.appointmentOccurrence.findFirstOrThrow({
    where: { appointmentId: extraId },
    select: { completionStatus: true, deletedAt: true, hostCancelledAt: true },
  });

it("adds two, refuses a third, and a cancel frees one place without reusing its number", async () => {
  const { seat, add, cancel } = await openClass();
  const first = await add();
  expect(first).toMatchObject({ allowed: 2, used: 1, extra: { ordinal: 1 } });
  await expect(add()).resolves.toMatchObject({ extra: first.extra });
  await add(1);
  await expect(add(2)).rejects.toMatchObject({
    code: "EXTRA_SESSIONS_USED_UP",
  });
  await expect(cancel(first.extra.id)).resolves.toMatchObject({ used: 1 });
  await expect(sessionOf(first.extra.id)).resolves.toMatchObject({
    completionStatus: "CANCELLED",
    deletedAt: expect.any(Date),
    hostCancelledAt: null,
  });
  // The freed hour can be taken again, and the new extra is the third by name.
  await expect(add()).resolves.toMatchObject({ extra: { ordinal: 3 } });
  expect(await refundedPaise(seat.paymentId)).toBe(0);
});

it("refuses an extra that overlaps one already there", async () => {
  const { add } = await openClass();
  await add();
  await expect(add(0.5)).rejects.toMatchObject({ code: "SCHEDULE_CONFLICT" });
});

it("two different extras added at once never pass the allowance", async () => {
  const { cls, add } = await openClass();
  await Promise.allSettled([add(0), add(1), add(2)]);
  expect(
    await prisma.appointment.count({
      where: { extraOfAppointmentId: cls.appointmentId },
    }),
  ).toBeLessThanOrEqual(2);
});

it("releases a removed learner's copy, and copies in a learner who joins later", async () => {
  const { host, cls, seat, add } = await openClass();
  const { extra } = await add();
  expect(await seatOn(extra.id, seat.userId)).toBe("CONFIRMED");
  await leaveEventSeat({
    kind: "class",
    eventId: cls.classId,
    userId: seat.userId,
    actorUserId: host.userId,
    isSelfLeave: false,
  });
  expect(await seatOn(extra.id, seat.userId)).toBe("CANCELLED");

  const joiner = await seatClassBuyer(cls, EIGHT_SESSIONS_TWO_HELD);
  await prisma.$transaction((tx) => syncExtraSeats(tx, cls.appointmentId));
  expect(await seatOn(extra.id, joiner.userId)).toBe("CONFIRMED");
});

it("cancelling the class cancels the extra still ahead and refunds only the six sold sessions left", async () => {
  const { host, cls, seat, add } = await openClass();
  const { extra } = await add();
  expect((await hostCancels(host, cls.appointmentId)).status).toBe(200);
  await expect(sessionOf(extra.id)).resolves.toMatchObject({
    completionStatus: "CANCELLED",
    hostCancelledAt: null,
  });
  expect(await refundedPaise(seat.paymentId)).toBe(6 * UNIT);
});

it("a ban of the host cancels the extra of a class that is over; a co-host's ban does not", async () => {
  const { host, cls, add } = await openClass();
  const { extra } = await add();
  const cohost = await acceptedCoInstructor(cls.classId);
  await prisma.appointmentOccurrence.updateMany({
    where: { appointmentId: cls.appointmentId },
    data: { completionStatus: "COMPLETED" },
  });
  await prisma.class.update({
    where: { id: cls.classId },
    data: { status: "COMPLETED" },
  });
  const ban = (userId: string) =>
    cancelFutureEngagementsForUser(userId, { initiatedByUserId: host.userId });

  await ban(cohost.userId);
  await expect(sessionOf(extra.id)).resolves.toMatchObject({
    completionStatus: "SCHEDULED",
  });
  await ban(host.userId);
  await expect(sessionOf(extra.id)).resolves.toMatchObject({
    completionStatus: "CANCELLED",
  });
});
