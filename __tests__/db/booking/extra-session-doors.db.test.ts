/**
 * The host adds and cancels a free extra session through the real doors, on real Postgres: the overlap constraint, the
 * learners' copies as seats come and go, two hosts' clicks at once, and the class's own cancel. A mentorship's
 * extras go through the same doors.
 * The seat: ₹8,000 for eight ₹1,000 sessions, two delivered, so the class may have two extras.
 */
import { expect, it, vi } from "vitest";
import "./harness-cancel-route";
import prisma from "../../../lib/prisma";
import {
  HOUR_MS,
  seedApprovedPlan,
  seedOneToOne,
  type SeededHost,
  seedHost,
} from "./harness";
import {
  acceptedCoInstructor,
  hostCancels,
  seatClassBuyer,
} from "./harness-class-series";
import { cancelFutureEngagementsForUser } from "../../../lib/moderation/cancel-user-engagements";
import { refundedPaise, refundOnRowsEachTest } from "./harness-refunds";
import {
  EIGHT_SESSIONS_TWO_HELD,
  paidClassSeat,
  publishTwentyDaysAhead,
} from "./harness-release-doors";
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
  addExtraSession,
  cancelExtraSession,
  moveExtraSession,
} from "../../../lib/booking/extra-session-doors";
import { readExtraParent } from "../../../lib/booking/extra-session-parent";
import { notifyAppointmentCancelled } from "../../../lib/novu";
import { syncExtraSeats } from "../../../lib/booking/extra-session-seats";
import { leaveEventSeat } from "../../../lib/booking/seat-leave";

refundOnRowsEachTest();

/** Adds and cancels extras of one sold booking, by its host, in the hours the host opens twenty days ahead. */
async function extrasOf(host: SeededHost, appointmentId: string) {
  const startsAt = await publishTwentyDaysAhead(host);
  const parent = await readExtraParent(appointmentId);
  if (!parent) throw new Error("no class or mentorship seeded");
  const actorUserId = host.userId;
  const add = (hours = 0, minutes = 60) =>
    addExtraSession({
      parent,
      startsAt: new Date(startsAt.getTime() + hours * HOUR_MS),
      minutes,
      actorUserId,
    });
  const cancel = (extraId: string) =>
    cancelExtraSession({ parent, extraId, actorUserId });
  const move = (extraId: string, hours: number) =>
    moveExtraSession({
      parent,
      extraId,
      startsAt: new Date(startsAt.getTime() + hours * HOUR_MS),
      actorUserId,
    });
  return { add, cancel, move, startsAt };
}

async function openClass() {
  const world = await paidClassSeat(EIGHT_SESSIONS_TWO_HELD);
  return {
    ...world,
    ...(await extrasOf(world.host, world.cls.appointmentId)),
  };
}

/** A paid plan of eight sessions that ends in thirty days. */
async function openPlan() {
  const plan = await seedApprovedPlan(new Date(), {
    sessionsPerWeek: 2,
    totalSessions: 8,
  });
  return { ...plan, ...(await extrasOf(plan.host, plan.appointmentId)) };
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

it("moves an extra over its own old time, keeps its number, and refuses the time of another extra", async () => {
  const { add, move } = await openClass();
  const { extra } = await add();
  const other = await add(2);
  const moved = await move(extra.id, 0.5);
  expect(moved).toMatchObject({
    extra: { id: extra.id, occurrenceId: extra.occurrenceId, ordinal: 1 },
    used: 2,
  });
  expect(moved.extra.startsAt.getTime()).toBe(
    extra.startsAt.getTime() + HOUR_MS / 2,
  );
  await expect(move(extra.id, 2)).rejects.toMatchObject({
    code: "SCHEDULE_CONFLICT",
  });
  await expect(move(other.extra.id, 1.5)).resolves.toMatchObject({ used: 2 });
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

it("a mentorship of eight sessions takes two extras, and its learner is in them", async () => {
  const { buyer, paymentId, add } = await openPlan();
  const { extra } = await add();
  await expect(add(1)).resolves.toMatchObject({ allowed: 2, used: 2 });
  await expect(add(2)).rejects.toMatchObject({
    code: "EXTRA_SESSIONS_USED_UP",
  });
  expect(await seatOn(extra.id, buyer.userId)).toBe("CONFIRMED");
  expect(await refundedPaise(paymentId)).toBe(0);
});

it("a mentorship's extra is refused while its learner is booked with someone else", async () => {
  const { buyer, add, startsAt } = await openPlan();
  await seedOneToOne(
    "consultation",
    await seedHost(),
    buyer,
    { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
    { status: "APPROVED", isTentative: false },
  );
  await expect(add()).rejects.toMatchObject({ code: "SCHEDULE_CONFLICT" });
  await expect(add(1)).resolves.toMatchObject({ used: 1 });
});

it("ending a plan early cancels its extra, refunds the sold sessions only, and its notice says so", async () => {
  const { host, appointmentId, paymentId, add } = await openPlan();
  const { extra } = await add();
  const answer = await hostCancels(host, appointmentId, {
    expectedRefundPaise: 400_000,
  });
  expect(answer.status).toBe(200);
  await expect(sessionOf(extra.id)).resolves.toMatchObject({
    completionStatus: "CANCELLED",
    hostCancelledAt: null,
  });
  expect(await refundedPaise(paymentId)).toBe(400_000);
  expect(
    vi.mocked(notifyAppointmentCancelled).mock.calls.flat(),
  ).toContainEqual(
    expect.objectContaining({
      reason: expect.stringContaining("extra sessions are cancelled too"),
    }),
  );
});

it.each([
  ["APPROVED", "cancelled with the plan"],
  ["COMPLETED", "cancelled on its own, because the plan is over"],
] as const)(
  "a ban of the expert of a plan that is %s: the extra is %s",
  async (status, _how) => {
    const { host, mentorshipId, add } = await openPlan();
    const { extra } = await add();
    await prisma.mentorship.update({
      where: { id: mentorshipId },
      data: { status },
    });
    await cancelFutureEngagementsForUser(host.userId, {
      initiatedByUserId: host.userId,
    });
    await expect(sessionOf(extra.id)).resolves.toMatchObject({
      completionStatus: "CANCELLED",
      hostCancelledAt: null,
    });
  },
);
