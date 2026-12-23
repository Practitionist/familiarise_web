/**
 * The host moves session 3 of a sold class and the learner takes its share
 * back: whatever happens to that session or the class afterwards, session 3 is
 * refunded once, on real Postgres through the real doors. The seat: ₹8,000 for
 * eight ₹1,000 sessions, two delivered.
 */
import "./harness-cancel-route";
import "./harness-incident-walk";
import prisma from "../../../lib/prisma";
import { futureAt } from "./harness";
import { hostCancels } from "./harness-class-series";
import { refundedPaise, refundOnRowsEachTest } from "./harness-refunds";
import {
  classEndsAfter,
  declareIncident,
  EIGHT_SESSIONS_TWO_HELD,
  paidClassSeat,
  sessionHeldDaysAgo,
} from "./harness-release-doors";
import { daysAgo, UNIT } from "./harness-sold-seats";

jest.mock("../../../lib/cron/with-cron-lock", () =>
  jest.requireActual("./harness-edges").cronLockPassThroughMock(),
);
jest.mock("../../../lib/payments/index", () =>
  jest.requireActual("./harness-edges").orderGatewayMock(),
);

import { moveClassSessions } from "../../../lib/booking/class-session-move";
import {
  cancelClassSession,
  readHostedClass,
} from "../../../lib/booking/class-sessions";
import { giveUpMovedSession } from "../../../lib/booking/moved-session-share";
import { settleCancelledSessionForOne } from "../../../scripts/appointments/settle-cancelled-sessions";

refundOnRowsEachTest();

/** Session 3 moved twenty days ahead, inside the hours its host published for that day alone. */
async function sessionThreeMoved(payment?: { credit: true }) {
  const { host, cls, seat } = await paidClassSeat(EIGHT_SESSIONS_TWO_HELD);
  if (payment?.credit) {
    // A payment's legs must add up to its amount when the transaction commits.
    await prisma.$transaction([
      prisma.paymentLeg.deleteMany({ where: { paymentId: seat.paymentId } }),
      prisma.payment.update({
        where: { id: seat.paymentId },
        data: {
          paymentIntent: `free_${seat.paymentId}`,
          amountPaise: BigInt(0),
        },
      }),
    ]);
  }
  const session3 = cls.occurrenceIds[2];
  const startsAt = futureAt(20, 9);
  await prisma.expertProfile.update({
    where: { id: host.expertProfileId },
    data: { scheduleType: "CUSTOM" },
  });
  await prisma.availabilityWindowCustom.create({
    data: {
      expertProfileId: host.expertProfileId,
      startsAt,
      endsAt: futureAt(20, 12),
    },
  });
  const hosted = await readHostedClass(cls.appointmentId);
  if (!hosted.found) throw new Error("class not seeded");
  const move = () =>
    moveClassSessions({
      hosted,
      moves: [{ occurrenceId: session3, startsAt }],
      actorUserId: host.userId,
    });
  const first = await move();
  const giveUp = () =>
    giveUpMovedSession({
      appointmentId: cls.appointmentId,
      occurrenceId: session3,
      userId: seat.userId,
      shown: payment?.credit
        ? { amountPaise: 0, credit: true }
        : { amountPaise: UNIT, credit: false },
    });
  return { host, cls, seat, hosted, session3, startsAt, first, move, giveUp };
}

/** The host cancels session 3 after it was given up, and its make-up window lapses. */
async function hostCancelsAndLapses(
  world: Awaited<ReturnType<typeof sessionThreeMoved>>,
) {
  await cancelClassSession(world.hosted, world.session3, world.host.userId);
  await prisma.appointmentOccurrence.update({
    where: { id: world.session3 },
    data: { hostCancelledAt: daysAgo(15) },
  });
  await settleCancelledSessionForOne(world.session3);
}

it("moves the row in place once, answers a repeat the same way, and refunds ₹1,000 with the seat kept", async () => {
  const world = await sessionThreeMoved();
  await expect(world.move()).resolves.toEqual(world.first);
  expect(
    await prisma.appointmentOccurrence.findUniqueOrThrow({
      where: { id: world.session3 },
      select: { ordinal: true, startsAt: true, movedAt: true },
    }),
  ).toEqual({ ordinal: 3, startsAt: world.startsAt, movedAt: null });

  await world.giveUp();
  await world.giveUp();

  expect(await refundedPaise(world.seat.paymentId)).toBe(UNIT);
  expect(
    await prisma.appointmentParticipant.count({
      where: { paymentId: world.seat.paymentId, status: "CONFIRMED" },
    }),
  ).toBe(1);
});

it("the host cancels session 3 afterwards and no make-up comes: nothing more", async () => {
  const world = await sessionThreeMoved();
  await world.giveUp();
  await hostCancelsAndLapses(world);
  expect(await refundedPaise(world.seat.paymentId)).toBe(UNIT);
});

it("the class is cancelled with session 3 still ahead: the five others, ₹6,000 in all", async () => {
  const { host, cls, seat, giveUp } = await sessionThreeMoved();
  await giveUp();
  expect((await hostCancels(host, cls.appointmentId)).status).toBe(200);
  expect(await refundedPaise(seat.paymentId)).toBe(6 * UNIT);
});

it("session 3 is held without them, then the class is cancelled: still ₹6,000 in all, and an incident over session 3 adds nothing", async () => {
  const { host, cls, seat, session3, giveUp } = await sessionThreeMoved();
  await giveUp();
  const startsAt = await sessionHeldDaysAgo(session3, 5);
  expect((await hostCancels(host, cls.appointmentId)).status).toBe(200);
  expect(await refundedPaise(seat.paymentId)).toBe(6 * UNIT);

  await declareIncident(
    new Date(startsAt.getTime() + 60_000),
    new Date(startsAt.getTime() + 2 * 60_000),
    host.userId,
  );
  expect(await refundedPaise(seat.paymentId)).toBe(6 * UNIT);
});

it("the class ends with every session held: only session 3's ₹1,000", async () => {
  const { cls, seat, giveUp } = await sessionThreeMoved();
  await giveUp();
  await classEndsAfter(cls, 6, seat.paymentId);
  expect(await refundedPaise(seat.paymentId)).toBe(UNIT);
});

it("a credit seat gets one item for a person, though the host cancels session 3 later and the window lapses", async () => {
  const world = await sessionThreeMoved({ credit: true });
  await world.giveUp();
  await world.giveUp();
  await hostCancelsAndLapses(world);
  expect(
    await prisma.systemEvent.count({
      where: { correlationId: `partial-credit:${world.seat.paymentId}` },
    }),
  ).toBe(1);
  expect(await refundedPaise(world.seat.paymentId)).toBe(0);
});
