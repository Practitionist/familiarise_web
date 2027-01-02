/**
 * The host dates the last two sessions of a sold class on real Postgres, and
 * the learner who was already busy on one gives it back once, keeping the
 * place. The seat: ₹8,000 for eight ₹1,000 sessions, two delivered.
 */
import { describe, expect, it, vi } from "vitest";
import "./harness-cancel-route";
import "./harness-incident-walk";
import prisma from "../../../lib/prisma";
import { HOUR_MS, seedHost } from "./harness";
import {
  acceptedCoInstructor,
  seedClassUnderWay,
} from "./harness-class-series";
import { bellRows, emailRows } from "./harness-email-commit";
import { refundedPaise, refundOnRowsEachTest } from "./harness-refunds";
import {
  EIGHT_SESSIONS_TWO_HELD,
  openTwentyDaysAhead,
  paidClassSeat,
} from "./harness-release-doors";
import { daysAgo, UNIT } from "./harness-sold-seats";

vi.mock("../../../lib/payments/index", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).orderGatewayMock(),
);

import { addClassSessions } from "../../../lib/booking/class-session-add";
import {
  giveUpMovedSession,
  readSeatAddedSessions,
} from "../../../lib/booking/moved-session-share";
import { readSeatOrder } from "../../../lib/booking/seat-session-refund";

refundOnRowsEachTest();

/** Sessions 7 and 8 sold and undated; the class ends in 40 days and its host is open 09:00 to noon, twenty days ahead. */
async function partDatedClass(undated = 2) {
  const { host, cls, seat } = await paidClassSeat(EIGHT_SESSIONS_TWO_HELD);
  await prisma.appointmentOccurrence.deleteMany({
    where: { id: { in: cls.occurrenceIds.slice(8 - undated) } },
  });
  await prisma.class.update({
    where: { id: cls.classId },
    data: { schedulingPeriodEndsAt: daysAgo(-40) },
  });
  const { hosted, startsAt } = await openTwentyDaysAhead(host, cls);
  const at = (hours: number) => new Date(startsAt.getTime() + hours * HOUR_MS);
  const add = (...starts: Date[]) =>
    addClassSessions({
      hosted,
      starts,
      actorUserId: host.userId,
      viewer: { zone: "UTC", own: true },
      stillHost: async () => true,
    });
  return { host, cls, seat, add, at };
}
type World = Awaited<ReturnType<typeof partDatedClass>>;

/** Another host's class the learner holds a place on, with one session at `startsAt`. */
async function busyElsewhere(userId: string, startsAt: Date) {
  const other = await seedClassUnderWay(await seedHost(), {
    price: 0,
    sessions: 1,
    delivered: 0,
  });
  await prisma.appointmentOccurrence.update({
    where: { id: other.occurrenceIds[0] },
    data: { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
  });
  await prisma.appointmentParticipant.create({
    data: {
      appointmentId: other.appointmentId,
      userId,
      role: "LEARNER",
      status: "CONFIRMED",
    },
  });
}

const numbers = async ({ cls }: World) =>
  (
    await prisma.appointmentOccurrence.findMany({
      where: { appointmentId: cls.appointmentId, deletedAt: null },
      orderBy: { ordinal: "asc" },
      select: { ordinal: true },
    })
  ).map((row) => row.ordinal);

const giveBack = ({ cls, seat }: World, occurrenceId: string) =>
  giveUpMovedSession({
    appointmentId: cls.appointmentId,
    occurrenceId,
    userId: seat.userId,
    shown: { amountPaise: UNIT, credit: false },
  });

it("dates both, tells the learner by bell and email, and the same list again changes nothing", async () => {
  const world = await partDatedClass();
  const first = await world.add(world.at(0), world.at(2));
  expect(first?.added.map((s) => s.ordinal)).toEqual([7, 8]);
  await expect(world.add(world.at(0), world.at(2))).resolves.toEqual(first);

  expect(await numbers(world)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  expect(await bellRows("class-dates-added", [world.seat.userId])()).toBe(1);
  expect(
    await emailRows(
      "CLASS_DATES_ADDED",
      `appointment:${world.cls.appointmentId}`,
    ),
  ).toHaveLength(1);
});

it("gives back only the session the learner was already busy for, once, and keeps the place", async () => {
  const world = await partDatedClass();
  await busyElsewhere(world.seat.userId, world.at(2));
  const answer = await world.add(world.at(0), world.at(2));
  expect(answer?.attendeesWithClash).toBe(1);
  const [free, clashing] = answer!.added.map((s) => s.occurrenceId);

  // A booking made after the notice opens nothing.
  await busyElsewhere(world.seat.userId, world.at(0));
  await expect(giveBack(world, free)).rejects.toMatchObject({
    code: "MOVED_SHARE_UNAVAILABLE",
  });
  await giveBack(world, clashing);
  await giveBack(world, clashing);

  expect(await refundedPaise(world.seat.paymentId)).toBe(UNIT);
  expect(
    await prisma.appointmentParticipant.count({
      where: { paymentId: world.seat.paymentId, status: "CONFIRMED" },
    }),
  ).toBe(1);
});

describe("a date outside the days the class promised", () => {
  const DAY = 24;
  /** The class promises the weekday twenty days ahead; its host adds that day and the next. */
  async function outsideDateAdded() {
    const world = await partDatedClass();
    await prisma.class.update({
      where: { id: world.cls.classId },
      data: {
        schedulingTimezone: "UTC",
        promisedTimes: [world.at(0).getUTCDay() * 1440 + 9 * 60],
      },
    });
    const answer = await world.add(world.at(0), world.at(DAY));
    const [inside, outside] = answer!.added.map((s) => s.occurrenceId);
    return { world, inside, outside };
  }

  it("is given back by a learner who is free then, once, for its share; the promised day is not", async () => {
    const { world, inside, outside } = await outsideDateAdded();
    const order = await readSeatOrder(
      prisma,
      world.cls.appointmentId,
      world.seat.userId,
    );
    expect(
      await readSeatAddedSessions(prisma, world.cls.appointmentId, order),
    ).toMatchObject([
      { occurrenceId: inside, outsideUsualDays: false, share: null },
      {
        occurrenceId: outside,
        outsideUsualDays: true,
        share: { amountPaise: UNIT, credit: false, taken: null },
      },
    ]);

    await expect(giveBack(world, inside)).rejects.toMatchObject({
      code: "MOVED_SHARE_UNAVAILABLE",
    });
    await giveBack(world, outside);
    await giveBack(world, outside);
    expect(await refundedPaise(world.seat.paymentId)).toBe(UNIT);
  });

  it("can no longer go back 48 hours after the notice", async () => {
    const { world, outside } = await outsideDateAdded();
    vi.useFakeTimers({
      toFake: ["Date"],
      now: Date.now() + 48 * HOUR_MS + 60_000,
    });
    await expect(giveBack(world, outside)).rejects.toMatchObject({
      code: "MOVED_SHARE_UNAVAILABLE",
    });
    vi.useRealTimers();
    expect(await refundedPaise(world.seat.paymentId)).toBe(0);
  });
});

it("two hosts' requests at once cannot date more sessions than were sold", async () => {
  const world = await partDatedClass(1);
  const answers = await Promise.allSettled([
    world.add(world.at(0)),
    world.add(world.at(2)),
  ]);
  expect(answers.filter((a) => a.status === "fulfilled")).toHaveLength(1);
  expect(await numbers(world)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
});

it("refuses a time the host or a co-host is busy at, and dates nothing", async () => {
  const world = await partDatedClass();
  const cohost = await acceptedCoInstructor(world.cls.classId);
  const other = await seedClassUnderWay(cohost, {
    price: 0,
    sessions: 1,
    delivered: 0,
  });
  await prisma.appointmentOccurrence.update({
    where: { id: other.occurrenceIds[0] },
    data: { startsAt: world.at(0), endsAt: world.at(1) },
  });
  await expect(world.add(world.at(0))).rejects.toMatchObject({
    code: "SCHEDULE_CONFLICT",
  });
  expect(await numbers(world)).toEqual([1, 2, 3, 4, 5, 6]);
});
