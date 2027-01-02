/**
 * The host dates the last two sessions of a sold class on real Postgres, and
 * the learner who was already busy on one gives it back once, keeping the
 * place. The seat: ₹8,000 for eight ₹1,000 sessions, two delivered.
 */
import { describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import "./harness-cancel-route";
import "./harness-incident-walk";
import prisma from "../../../lib/prisma";
import { HOUR_MS, seedHost, seedOneToOne } from "./harness";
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
import { shownCancelBody } from "./harness-cancel-quote";
import { sessionUser } from "./harness-session";
import { daysAgo, UNIT } from "./harness-sold-seats";

vi.mock("../../../lib/payments/index", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).orderGatewayMock(),
);
vi.mock("../../../lib/email/render", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).markupEmailMock(),
);

import { POST as cancelRoute } from "../../../app/api/appointments/[appointmentId]/cancel/route";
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

/** A paid 1:1 at `startsAt` that somebody asked to move: it keeps its time until the move is accepted. */
async function sessionOnTheMove(
  host: Parameters<typeof seedOneToOne>[1],
  learner: Parameters<typeof seedOneToOne>[2],
  startsAt: Date,
) {
  const booking = await seedOneToOne(
    "consultation",
    host,
    learner,
    { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
    {
      status: "APPROVED",
      isTentative: false,
      payment: { status: "SUCCEEDED", expiresAt: null },
    },
  );
  const move = await prisma.rescheduleRequest.create({
    data: {
      appointmentId: booking.appointmentId,
      openForAppointmentId: booking.appointmentId,
      initiatedById: learner.userId,
      initiatorRole: "LEARNER",
      reason: "A clash at work",
      releasedOccurrenceIds: [booking.occurrenceId],
      expiresAt: daysAgo(-2),
    },
  });
  /** The move is accepted: the session goes a day later. */
  const accept = async () => {
    await prisma.rescheduleRequest.update({
      where: { id: move.id },
      data: { status: "ACCEPTED", openForAppointmentId: null },
    });
    await prisma.appointmentOccurrence.update({
      where: { id: booking.occurrenceId },
      data: {
        startsAt: new Date(startsAt.getTime() + 24 * HOUR_MS),
        endsAt: new Date(startsAt.getTime() + 25 * HOUR_MS),
      },
    });
  };
  return { accept };
}

describe("a 1:1 at that hour that somebody asked to move", () => {
  const learnerOf = async ({ seat }: World) => ({
    userId: seat.userId,
    learnerProfileId: (
      await prisma.learnerProfile.upsert({
        where: { userId: seat.userId },
        create: { userId: seat.userId },
        update: {},
      })
    ).id,
  });

  it("is the learner's: the new date may go back until the move frees the hour", async () => {
    const world = await partDatedClass();
    const { accept } = await sessionOnTheMove(
      await seedHost(),
      await learnerOf(world),
      world.at(2),
    );
    const answer = await world.add(world.at(2));
    expect(answer?.attendeesWithClash).toBe(1);
    const shares = async () =>
      (
        await readSeatAddedSessions(
          prisma,
          world.cls.appointmentId,
          await readSeatOrder(
            prisma,
            world.cls.appointmentId,
            world.seat.userId,
          ),
        )
      ).map((session) => session.share?.amountPaise ?? null);
    expect(await shares()).toEqual([UNIT]);

    await accept();
    expect(await shares()).toEqual([null]);
  });

  it("is the host's: no date goes there before the move frees the hour", async () => {
    const world = await partDatedClass();
    const { accept } = await sessionOnTheMove(
      world.host,
      await learnerOf(world),
      world.at(2),
    );
    await expect(world.add(world.at(2))).rejects.toMatchObject({
      code: "SCHEDULE_CONFLICT",
    });

    await accept();
    expect((await world.add(world.at(2)))?.added).toHaveLength(1);
  });
});

describe("a date outside the days the class promised", () => {
  const DAY = 24;
  /** The class promises the weekday twenty days ahead. */
  async function promisingClass() {
    const world = await partDatedClass();
    await prisma.class.update({
      where: { id: world.cls.classId },
      data: {
        schedulingTimezone: "UTC",
        promisedTimes: [world.at(0).getUTCDay() * 1440 + 9 * 60],
      },
    });
    return world;
  }
  /** Its host adds that day and the next. */
  async function outsideDateAdded() {
    const world = await promisingClass();
    const answer = await world.add(world.at(0), world.at(DAY));
    const [inside, outside] = answer!.added.map((s) => s.occurrenceId);
    return { world, inside, outside };
  }
  async function twoOutsideDatesAdded() {
    const world = await promisingClass();
    const answer = await world.add(world.at(DAY), world.at(DAY + 2));
    const [outside, alsoOutside] = answer!.added.map((s) => s.occurrenceId);
    return { world, outside, alsoOutside };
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

  it("under a bank dispute nothing goes back, and a cancelled class says the rest waits for the bank", async () => {
    const { world, outside, alsoOutside } = await twoOutsideDatesAdded();
    await giveBack(world, outside);
    const offered = async () =>
      (
        await readSeatAddedSessions(
          prisma,
          world.cls.appointmentId,
          await readSeatOrder(
            prisma,
            world.cls.appointmentId,
            world.seat.userId,
          ),
        )
      ).find((session) => session.occurrenceId === alsoOutside)?.share;
    expect(await offered()).toMatchObject({ amountPaise: UNIT, taken: null });

    await prisma.dispute.create({
      data: {
        paymentId: world.seat.paymentId,
        disputeId: `disp_${world.seat.paymentId}`,
        amountPaise: BigInt(UNIT),
        reason: "goods_not_received",
        paymentGateway: "RAZORPAY",
        status: "NEEDS_RESPONSE",
      },
    });
    expect(await offered()).toBeNull();
    await expect(giveBack(world, alsoOutside)).rejects.toMatchObject({
      code: "MOVED_SHARE_UNAVAILABLE",
    });
    expect(await refundedPaise(world.seat.paymentId)).toBe(UNIT);

    const { appointmentId } = world.cls;
    sessionUser.current = {
      id: world.host.userId,
      role: "EXPERT",
      learnerProfileId: null,
      expertProfileId: world.host.expertProfileId,
      name: "Rohan",
    };
    const shown = await shownCancelBody(appointmentId);
    const response = await cancelRoute(
      new NextRequest(
        `http://localhost/api/appointments/${appointmentId}/cancel`,
        {
          method: "POST",
          body: JSON.stringify({ reason: "SCHEDULE_CONFLICT", ...shown }),
        },
      ),
      { params: Promise.resolve({ appointmentId }) },
    );
    expect(response.status).toBe(200);

    // Eight sold, two delivered, one given back: five sessions wait.
    const { refundOwedPaise } = await prisma.payment.findUniqueOrThrow({
      where: { id: world.seat.paymentId },
      select: { refundOwedPaise: true },
    });
    expect(refundOwedPaise).toBe(5 * UNIT);
    expect(await refundedPaise(world.seat.paymentId)).toBe(UNIT);
    expect(
      await prisma.emailOutbox.findMany({
        where: {
          emailType: "APPOINTMENT_CANCELLED",
          deliveryUserId: world.seat.userId,
        },
        select: { htmlBody: true },
      }),
    ).toEqual([
      { htmlBody: expect.stringContaining("your refund waits for the bank") },
    ]);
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
