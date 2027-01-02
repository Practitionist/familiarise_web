/**
 * A sold class is measured by the session numbers its seats bought, whatever its plan says later, on real Postgres:
 * it ends once those were placed, or with its period, which pays back exactly the ones never placed, once. ₹1,000 a
 * session, the real completion job, seat doors and accrual.
 */
import { describe, expect, it, vi } from "vitest";
import "./harness-cancel-route";
import "./harness-incident-walk";
import prisma from "../../../lib/prisma";
import { releaseEarningsFromHold } from "../../../scripts/earnings/release-earnings";
import { autoCompleteAppointments } from "../../../scripts/appointments/auto-complete-appointments";
import { toPresentationInput } from "../../../lib/appointments/presentation-input";
import { readAppointmentDetail } from "../../../lib/data/appointment-detail";
import { readHostedSessions } from "../../../lib/enterprise/hosted-sessions";
import { seedOrgWithExpert } from "../enterprise/harness-org";
import { accrue, expertRows, rulesHeld } from "./harness-class-pay";
import { HOUR_MS, seedHost } from "./harness";
import { hostCancels, seedClassUnderWay } from "./harness-class-series";
import { refundedPaise, refundOnRowsEachTest } from "./harness-refunds";
import { openTwentyDaysAhead } from "./harness-release-doors";
import { leaveAsShown } from "./harness-seat-leave";
import { daysAgo, paidSeat, UNIT } from "./harness-sold-seats";

vi.mock("../../../lib/payments/index", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).orderGatewayMock(),
);

import {
  driveRefundOwed,
  markerFromRow,
  REFUND_OWED_SELECT,
} from "../../../lib/payments/operations/refund-owed";
import { addClassSessions } from "../../../lib/booking/class-session-add";
import { previewClassEndEarly } from "../../../lib/booking/class-end-early";
import { readHostedClass } from "../../../lib/booking/class-sessions";

refundOnRowsEachTest();

const numbers = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i);

/** A class whose sessions 1 to `held` were held and whose others have no date, with a seat per list in `sold`, and a plan of `planned` sessions now. */
async function soldClass({
  held,
  sold,
  planned,
}: {
  held: number;
  sold: number[][];
  planned: number;
}) {
  const host = await seedHost();
  const cls = await seedClassUnderWay(host, {
    price: held * UNIT,
    sessions: held,
    delivered: held,
  });
  await prisma.class.update({
    where: { id: cls.classId },
    data: {
      schedulingPeriodStartsAt: daysAgo(40),
      schedulingPeriodEndsAt: daysAgo(-40),
      classPlan: { update: { totalSessions: planned } },
    },
  });
  const seats: Awaited<ReturnType<typeof paidSeat>>[] = [];
  for (const list of sold) {
    seats.push(await paidSeat(cls, list.length * UNIT, list, 20));
  }
  return { host, cls, seats };
}
type World = Awaited<ReturnType<typeof soldClass>>;

const statusOf = async ({ cls }: World) =>
  (
    await prisma.class.findUniqueOrThrow({
      where: { id: cls.classId },
      select: { status: true },
    })
  ).status;
const markersOf = async ({ seats }: World) =>
  (
    await prisma.payment.findMany({
      where: { id: { in: seats.map((seat) => seat.paymentId) } },
      select: REFUND_OWED_SELECT,
    })
  ).flatMap((row) => markerFromRow(row) ?? []);
/** The completion job twice, each followed by the refunds it owes. */
async function completesTwice(world: World) {
  for (let run = 0; run < 2; run += 1) {
    await autoCompleteAppointments({ startedAt: Date.now() });
    for (const marker of await markersOf(world)) await driveRefundOwed(marker);
  }
}
const refunded = async ({ seats }: World) =>
  Promise.all(seats.map((seat) => refundedPaise(seat.paymentId)));
const periodEnds = ({ cls }: World) =>
  prisma.class.update({
    where: { id: cls.classId },
    data: { schedulingPeriodEndsAt: daysAgo(1) },
  });

describe("eight sessions sold, the plan now four, four held", () => {
  const cut = () => soldClass({ held: 4, sold: [numbers(1, 8)], planned: 4 });

  it("is not over: nothing goes back, and the host may still date the other four", async () => {
    const world = await cut();
    await completesTwice(world);
    expect(await statusOf(world)).toBe("SCHEDULED");
    expect(await refunded(world)).toEqual([0]);

    const { hosted, startsAt } = await openTwentyDaysAhead(
      world.host,
      world.cls,
    );
    const added = await addClassSessions({
      hosted,
      starts: [0, 1, 24, 25].map(
        (hours) => new Date(startsAt.getTime() + hours * HOUR_MS),
      ),
      actorUserId: world.host.userId,
      viewer: { zone: "UTC", own: true },
      stillHost: async () => true,
    });
    expect(added?.added.map((session) => session.ordinal)).toEqual([
      5, 6, 7, 8,
    ]);
  });

  it("pays back exactly the four never placed when its period ends, once", async () => {
    const world = await cut();
    await periodEnds(world);
    await completesTwice(world);
    expect(await statusOf(world)).toBe("COMPLETED");
    expect(await refunded(world)).toEqual([4 * UNIT]);
  });

  it("still holds its expert, and the host may cancel it or end it with the four paid back", async () => {
    const world = await cut();
    const org = await seedOrgWithExpert(world.host);
    await prisma.class.update({
      where: { id: world.cls.classId },
      data: { classPlan: { update: { organizationId: org.orgId } } },
    });
    const scope = {
      organizationId: org.orgId,
      expertProfileId: org.host.expertProfileId,
    };
    expect(
      (await readHostedSessions(prisma, scope, new Date())).map(
        (session) => session.appointmentId,
      ),
    ).toEqual([world.cls.appointmentId]);

    const hosted = await readHostedClass(world.cls.appointmentId);
    if (!hosted.found) throw new Error("class not seeded");
    expect(await previewClassEndEarly(hosted)).toMatchObject({
      held: 4,
      sold: 8,
      refusal: null,
      refundPaise: 4 * UNIT,
    });

    const { status } = await hostCancels(world.host, world.cls.appointmentId);
    expect(status).toBe(200);
    expect(await refunded(world)).toEqual([4 * UNIT]);
  });
});

describe("four sessions sold, the plan now eight, four held", () => {
  it("is over: nothing goes back, and the expert is paid", async () => {
    const world = await soldClass({
      held: 4,
      sold: [numbers(1, 4)],
      planned: 8,
    });
    const [{ paymentId }] = world.seats;
    await prisma.payment.update({
      where: { id: paymentId },
      data: { isMockPayment: false, capturedAt: daysAgo(70) },
    });
    await accrue(paymentId);
    for (const number of numbers(1, 4)) await rulesHeld(world.cls, number);

    await completesTwice(world);
    expect(await statusOf(world)).toBe("COMPLETED");
    expect(await refunded(world)).toEqual([0]);
    await releaseEarningsFromHold();
    expect((await expertRows(paymentId)).map((row) => row.status)).toEqual([
      "READY",
      "READY",
      "READY",
      "READY",
    ]);
  });

  it("has nothing left for its host to end", async () => {
    const world = await soldClass({
      held: 4,
      sold: [numbers(1, 4)],
      planned: 8,
    });
    const hosted = await readHostedClass(world.cls.appointmentId);
    if (!hosted.found) throw new Error("class not seeded");
    expect(await previewClassEndEarly(hosted)).toMatchObject({
      held: 4,
      sold: 4,
      refusal: expect.stringMatching(/^Every session of this class was held/),
    });
  });
});

describe("a learner who joined late", () => {
  it("is counted by their own numbers, beside one who bought all eight", async () => {
    const world = await soldClass({
      held: 4,
      sold: [numbers(1, 8), numbers(3, 8)],
      planned: 4,
    });
    await completesTwice(world);
    expect(await statusOf(world)).toBe("SCHEDULED");
    expect(await refunded(world)).toEqual([0, 0]);

    await periodEnds(world);
    await completesTwice(world);
    expect(await refunded(world)).toEqual([4 * UNIT, 4 * UNIT]);
  });

  it("alone in a class, ends it once their last session is held", async () => {
    const world = await soldClass({
      held: 8,
      sold: [numbers(5, 8)],
      planned: 12,
    });
    await completesTwice(world);
    expect(await statusOf(world)).toBe("COMPLETED");
    expect(await refunded(world)).toEqual([0]);
  });
});

describe("a class no live seat bought", () => {
  it.each([
    ["nobody", false],
    ["one who has left", true],
  ])("is measured by its plan when its learners are %s", async (_who, left) => {
    const world = await soldClass({
      held: 4,
      sold: left ? [numbers(1, 4)] : [],
      planned: 8,
    });
    await prisma.appointmentParticipant.updateMany({
      where: { appointmentId: world.cls.appointmentId, role: "LEARNER" },
      data: { status: "CANCELLED" },
    });
    await completesTwice(world);
    expect(await statusOf(world)).toBe("SCHEDULED");
  });
});

describe("the exit right of a class sold as 40 sessions", () => {
  /** Forty sessions sold, `misses` of them cancelled by the host 31 days apart, and a plan of `planned` sessions now. */
  async function longClass(misses: number, planned: number) {
    const world = await soldClass({
      held: 20,
      sold: [numbers(1, 40)],
      planned,
    });
    for (let i = 0; i < misses; i += 1) {
      await prisma.appointmentOccurrence.update({
        where: { id: world.cls.occurrenceIds[i] },
        data: {
          completionStatus: "CANCELLED",
          hostCancelledAt: daysAgo(10 + 31 * i),
          seatsSettledAt: daysAgo(5),
        },
      });
    }
    return world;
  }
  const leave = ({ cls, seats }: World) =>
    leaveAsShown({
      kind: "class",
      eventId: cls.classId,
      userId: seats[0].userId,
      exit: true,
    });

  it("opens at six misses, 15% of what was sold, also when the plan was cut", async () => {
    const five = await longClass(5, 12);
    await expect(leave(five)).rejects.toMatchObject({
      code: "EXIT_NOT_AVAILABLE",
    });
    // The booking page says the same as the door.
    const detail = await readAppointmentDetail(five.cls.appointmentId);
    expect(
      toPresentationInput(detail!, {
        viewerId: five.seats[0].userId,
        names: { payer: "Priya", expert: "Rohan" },
        sponsorOrgName: null,
      }).series,
    ).toMatchObject({ misses: 5, N: 40, exitRight: false });
    expect(await leave(await longClass(6, 12))).not.toBeNull();
  });

  it("and when the plan grew", async () => {
    expect(await leave(await longClass(6, 80))).not.toBeNull();
  });
});
