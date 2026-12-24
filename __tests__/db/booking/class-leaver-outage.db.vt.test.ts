/**
 * A learner who left a class keeps having paid for the sessions they attended. When a platform problem is later found
 * to have ruined one, they are owed its share, once, whichever door names it: an incident, a staff ruling or the
 * attendance verdict. Real Postgres. A ₹8,000 seat, eight ₹1,000 sessions, two held, the rest more than a day out,
 * so leaving returns ₹6,000.
 */
import { describe, expect, it, vi } from "vitest";
import "./harness-guard-mocks.vt";
import "./harness-incident-walk.vt";
import prisma from "../../../lib/prisma";
import { overturnSessionOutcome } from "../../../lib/backoffice/session-outcomes";
import {
  decideSlotOutcome,
  OUTCOME_SLOT_SELECT,
} from "../../../lib/booking/session-outcome-sweep";
import {
  enumerateIncident,
  OtherRefundOwedError,
} from "../../../lib/booking/platform-incidents";
import { OWED_ALREADY_HELD_PREFIX } from "../../../lib/payments/operations/top-up-record";
import { autoCompleteAppointments } from "../../../scripts/appointments/auto-complete-appointments";
import { settleCancelledSessions } from "../../../scripts/appointments/settle-cancelled-sessions";
import { settlePlatformIncidentForOne } from "../../../scripts/appointments/settle-platform-incidents";
import { HOUR_MS } from "./harness";
import { banLearner, sweepOwed } from "./harness-ban";
import {
  hostCancels,
  seatClassBuyer,
  type ClassShape,
} from "./harness-class-series.vt";
import { payInCredit } from "./harness-plan-sessions";
import { payFromWallet } from "./harness-outage-plan";
import { refundDoor } from "./harness-edges.vt";
import { declareOver, incidentOver } from "./harness-incident";
import {
  declareIncident,
  handRefundSettlingOwed,
  owedKeyOf,
  owedUnder,
  paidClassSeat,
  plainRefund,
  sessionHeldDaysAgo,
} from "./harness-release-doors.vt";
import { refundedPaise, refundOnRowsEachTest } from "./harness-refunds.vt";
import { leaveAsShown } from "./harness-seat-leave";
import { seedUser } from "../seed";

refundOnRowsEachTest();

const SHAPE: ClassShape = { price: 800_000, sessions: 8, delivered: 2 };
const UNIT = 100_000;
const DAY_MS = 24 * HOUR_MS;

type Fixture = Awaited<ReturnType<typeof attended>>;

/** A day of its own for each held session, so no incident here overlaps another test's session. */
let daysAgo = 40;
const heldOnItsOwnDay = (occurrenceId: string) =>
  sessionHeldDaysAgo(occurrenceId, (daysAgo += 1));

/** A seat whose session 2 was held in the past, as `status`. */
async function attended(status: "COMPLETED" | "SCHEDULED" = "COMPLETED") {
  const { host, cls, seat } = await paidClassSeat(SHAPE);
  const occurrenceId = cls.occurrenceIds[1];
  const startsAt = await heldOnItsOwnDay(occurrenceId);
  await prisma.appointmentOccurrence.update({
    where: { id: occurrenceId },
    data: { completionStatus: status },
  });
  return { host, cls, seat, occurrenceId, startsAt };
}

const leaves = (f: Fixture, seat = f.seat) =>
  leaveAsShown({ kind: "class", eventId: f.cls.classId, userId: seat.userId });

/** Declares and walks an incident inside the session. */
async function incident(f: Fixture, startsAt = f.startsAt) {
  await declareIncident(
    new Date(startsAt.getTime() + 60_000),
    new Date(startsAt.getTime() + 2 * 60_000),
    f.host.userId,
  );
}

const ruled = async (
  f: Fixture,
  outcome: "PLATFORM_OUTAGE" | "CUT_SHORT" = "PLATFORM_OUTAGE",
  occurrenceId = f.occurrenceId,
) =>
  overturnSessionOutcome({
    occurrenceId,
    outcome,
    actorUserId: (await seedUser("ADMIN")).userId,
  });

const judged = async (f: Fixture) =>
  decideSlotOutcome(
    await prisma.appointmentOccurrence.findUniqueOrThrow({
      where: { id: f.occurrenceId },
      select: OUTCOME_SLOT_SELECT,
    }),
    {
      now: new Date(),
      outages: [
        {
          source: "incident",
          startsAt: f.startsAt,
          endsAt: new Date(f.startsAt.getTime() + 60_000),
        },
      ],
    },
  );

const DOORS: [
  string,
  (f: Fixture) => Promise<unknown>,
  "COMPLETED" | "SCHEDULED",
][] = [
  ["an incident", incident, "COMPLETED"],
  ["a staff ruling", ruled, "COMPLETED"],
  ["the attendance verdict", judged, "SCHEDULED"],
];

/** Every refund the payment owes, sent. */
async function total(paymentId: string) {
  await sweepOwed(paymentId);
  await sweepOwed(paymentId);
  return refundedPaise(paymentId);
}

it.each(DOORS)(
  "%s finds an attended session ruined after the learner left: ₹1,000 on top of the ₹6,000",
  async (_door, names, status) => {
    const f = await attended(status);
    await leaves(f);
    expect(await total(f.seat.paymentId)).toBe(6 * UNIT);

    await names(f);

    expect(await total(f.seat.paymentId)).toBe(7 * UNIT);
  },
);

it.each([
  ["an incident, then a staff ruling", [incident, ruled], "COMPLETED"],
  ["a staff ruling, then an incident", [ruled, incident], "COMPLETED"],
  ["the attendance verdict, then both", [judged, incident, ruled], "SCHEDULED"],
] as const)("%s pay it once", async (_order, doors, status) => {
  const f = await attended(status);
  await leaves(f);
  for (const door of doors) {
    await door(f);
    await total(f.seat.paymentId);
  }

  expect(await total(f.seat.paymentId)).toBe(7 * UNIT);
});

it("an incident and a staff ruling at the same moment pay it once", async () => {
  const f = await attended();
  await leaves(f);
  await total(f.seat.paymentId);

  await Promise.allSettled([incident(f), ruled(f)]);

  expect(await total(f.seat.paymentId)).toBe(7 * UNIT);
});

it("two learners who left are each paid, and one who stayed is paid by the class when no make-up comes", async () => {
  const f = await attended();
  const second = await seatClassBuyer(f.cls, SHAPE);
  const stays = await seatClassBuyer(f.cls, SHAPE);
  await leaves(f);
  await leaves(f, second);
  await total(f.seat.paymentId);
  await total(second.paymentId);

  await incident(f);

  expect(await total(f.seat.paymentId)).toBe(7 * UNIT);
  expect(await total(second.paymentId)).toBe(7 * UNIT);
  expect(await total(stays.paymentId)).toBe(0);
  await prisma.appointmentOccurrence.update({
    where: { id: f.occurrenceId },
    data: { voidedAt: new Date(Date.now() - 20 * DAY_MS) },
  });
  await settleCancelledSessions();
  expect(await total(stays.paymentId)).toBe(UNIT);
  expect(await total(f.seat.paymentId)).toBe(7 * UNIT);
});

it("settling the incident for a learner who left leaves the session open for one who stayed: their make-up window, then their ₹1,000", async () => {
  const f = await attended();
  const stays = await seatClassBuyer(f.cls, SHAPE);
  await leaves(f);
  await total(f.seat.paymentId);
  const incidentId = await declareOver(f.startsAt, f.host.userId);

  await settlePlatformIncidentForOne(incidentId);

  expect(await refundedPaise(f.seat.paymentId)).toBe(7 * UNIT);
  expect(
    await prisma.appointmentOccurrence.findUniqueOrThrow({
      where: { id: f.occurrenceId },
      select: { completionStatus: true, seatsSettledAt: true },
    }),
  ).toEqual({ completionStatus: "VOIDED", seatsSettledAt: null });
  await prisma.appointmentOccurrence.update({
    where: { id: f.occurrenceId },
    data: { voidedAt: new Date(Date.now() - 20 * DAY_MS) },
  });
  await settleCancelledSessions();
  expect(await total(stays.paymentId)).toBe(UNIT);
  expect(await total(f.seat.paymentId)).toBe(7 * UNIT);
});

it("both attended sessions ruined in turn return the whole ₹8,000 and no more", async () => {
  const f = await attended();
  const first = await heldOnItsOwnDay(f.cls.occurrenceIds[0]);
  await leaves(f);

  await incident(f);
  expect(await total(f.seat.paymentId)).toBe(7 * UNIT);
  await incident(f, first);
  expect(await total(f.seat.paymentId)).toBe(8 * UNIT);
});

it.each([
  ["₹400", 40_000, 7 * UNIT],
  ["₹1,000", UNIT, 7 * UNIT],
  ["₹1,500", 150_000, 750_000],
])(
  "%s refunded by hand after the learner left counts towards it",
  async (_amount, paise, expected) => {
    for (const door of [incident, ruled]) {
      const f = await attended();
      await leaves(f);
      await total(f.seat.paymentId);
      await plainRefund(f.seat.paymentId, paise);

      await door(f);

      expect(await total(f.seat.paymentId)).toBe(expected);
    }
  },
);

it("a refund by hand that settled part of the leave's own refund is that refund, not an advance", async () => {
  const f = await attended();
  await owedUnder(
    f.seat.paymentId,
    6 * UNIT,
    `seat-leave:${f.cls.classId}:${f.seat.userId}:${f.seat.paymentId}`,
  );
  await handRefundSettlingOwed(f.seat.paymentId, 2 * UNIT);
  await prisma.payment.update({
    where: { id: f.seat.paymentId },
    data: { refundOwedKey: null, refundOwedPaise: null },
  });
  await plainRefund(f.seat.paymentId, 4 * UNIT, {
    dedupeKey: `seat-leave:${f.cls.classId}:${f.seat.userId}:${f.seat.paymentId}`,
  });
  await prisma.appointmentParticipant.updateMany({
    where: { paymentId: f.seat.paymentId },
    data: { status: "CANCELLED" },
  });
  const seat = await prisma.appointmentParticipant.findFirstOrThrow({
    where: { paymentId: f.seat.paymentId },
    select: { id: true },
  });
  await prisma.bookingStatusHistory.create({
    data: {
      entity: "SEAT",
      entityId: seat.id,
      fromStatus: "CONFIRMED",
      toStatus: "CANCELLED",
      reason: "self_leave",
      createdAt: new Date(Date.now() - DAY_MS),
    },
  });

  await incident(f);

  expect(await total(f.seat.paymentId)).toBe(7 * UNIT);
});

it("a refund that failed gave nothing back", async () => {
  const f = await attended();
  await leaves(f);
  await total(f.seat.paymentId);
  const refund = await plainRefund(f.seat.paymentId, UNIT);
  await prisma.refund.update({
    where: { id: refund.id },
    data: { status: "FAILED" },
  });

  await incident(f);

  expect(await total(f.seat.paymentId)).toBe(7 * UNIT);
});

it("a session under way when the learner left was kept by the leave, and is returned when it is found ruined", async () => {
  const f = await attended();
  const running = f.cls.occurrenceIds[2];
  const startsAt = new Date(Date.now() - 20 * 60_000);
  await prisma.appointmentOccurrence.update({
    where: { id: running },
    data: { startsAt, endsAt: new Date(Date.now() + 40 * 60_000) },
  });
  await leaves(f);
  expect(await total(f.seat.paymentId)).toBe(5 * UNIT);
  await prisma.appointmentOccurrence.update({
    where: { id: running },
    data: {
      endsAt: new Date(Date.now() - 60_000),
      completionStatus: "COMPLETED",
    },
  });

  await ruled(f, "PLATFORM_OUTAGE", running);

  expect(await total(f.seat.paymentId)).toBe(6 * UNIT);
});

it("a session voided before the learner left came back with the leave, so naming it an outage adds nothing", async () => {
  const f = await attended();
  await ruled(f, "CUT_SHORT");
  await leaves(f);
  const byLeave = await total(f.seat.paymentId);
  expect(byLeave).toBe(7 * UNIT);

  await ruled(f);
  await incident(f);

  expect(await total(f.seat.paymentId)).toBe(byLeave);
});

it("a session the class made up while the learner was still in it is owed nothing", async () => {
  const f = await attended();
  await ruled(f, "CUT_SHORT");
  const makeUp = new Date(Date.now() - DAY_MS);
  await prisma.appointmentOccurrence.create({
    data: {
      appointmentId: f.cls.appointmentId,
      ordinal: 2,
      startsAt: makeUp,
      endsAt: new Date(makeUp.getTime() + HOUR_MS),
      isTentative: false,
      expertProfileId: f.host.expertProfileId,
      completionStatus: "COMPLETED",
    },
  });
  await leaves(f);
  expect(await total(f.seat.paymentId)).toBe(6 * UNIT);

  await ruled(f);

  expect(await total(f.seat.paymentId)).toBe(6 * UNIT);
});

it("a session held only after the learner left is not theirs", async () => {
  const f = await attended();
  await leaves(f);
  await total(f.seat.paymentId);
  const later = f.cls.occurrenceIds[2];
  const startsAt = new Date(Date.now() + 500);
  const endsAt = new Date(startsAt.getTime() + 500);
  await prisma.appointmentOccurrence.update({
    where: { id: later },
    data: { startsAt, endsAt, completionStatus: "COMPLETED" },
  });
  await new Promise((resolve) => setTimeout(resolve, 1_500));

  await ruled(f, "PLATFORM_OUTAGE", later);

  expect(await total(f.seat.paymentId)).toBe(6 * UNIT);
});

it.each([
  ["before", true],
  ["after", false],
])(
  "the class cancelled %s the outage is found pays the learner who left ₹7,000 in all, and one who stayed ₹7,000 too",
  async (_when, cancelledFirst) => {
    for (const door of [incident, ruled]) {
      const f = await attended();
      const stays = await seatClassBuyer(f.cls, SHAPE);
      await leaves(f);
      await total(f.seat.paymentId);
      const cancels = async () => {
        expect((await hostCancels(f.host, f.cls.appointmentId)).status).toBe(
          200,
        );
        await total(stays.paymentId);
      };
      if (cancelledFirst) await cancels();
      await door(f);
      await total(f.seat.paymentId);
      if (!cancelledFirst) await cancels();

      expect(await total(f.seat.paymentId)).toBe(7 * UNIT);
      expect(await total(stays.paymentId)).toBe(7 * UNIT);
    }
  },
);

it("a banned learner's attended session is returned the same way", async () => {
  const f = await attended();
  expect((await banLearner(f.seat.userId)).failures).toEqual([]);
  expect(await total(f.seat.paymentId)).toBe(6 * UNIT);

  await incident(f);

  expect(await total(f.seat.paymentId)).toBe(7 * UNIT);
});

describe("while the leave's own ₹6,000 could not be sent yet", () => {
  /** The learner left, a second one stayed, and the bank refused the leave's refund. */
  async function leaveStillOwed(status?: "SCHEDULED") {
    const f = await attended(status);
    const stays = await seatClassBuyer(f.cls, SHAPE);
    // The leave sends its refund, then retries it once.
    const down = new Error("the bank is down");
    refundDoor.refundBookingPayment
      .mockRejectedValueOnce(down)
      .mockRejectedValueOnce(down);
    await leaves(f);
    const leaveKey = await owedKeyOf(f.seat.paymentId);
    expect(leaveKey).toMatch(/^seat-leave:/);
    return { ...f, stays, leaveKey };
  }
  /** The wait after the failed tries is over, and the sweep sends the leave's own refund. */
  async function leaveIsRefunded(f: Fixture) {
    await prisma.payment.update({
      where: { id: f.seat.paymentId },
      data: { refundOwedNextAt: null },
    });
    expect(await total(f.seat.paymentId)).toBe(6 * UNIT);
  }
  const session = (f: Fixture) =>
    prisma.appointmentOccurrence.findUniqueOrThrow({
      where: { id: f.occurrenceId },
      select: { completionStatus: true, outcome: true },
    });
  const topUps = (paymentId: string) =>
    prisma.systemEvent.findMany({
      where: {
        correlationId: {
          startsWith: `${OWED_ALREADY_HELD_PREFIX}${paymentId}:`,
        },
      },
      select: { context: true },
    });

  it("the attendance sweep records its verdict and leaves the ₹1,000 to an operator, once", async () => {
    const f = await leaveStillOwed("SCHEDULED");
    const declared = await incidentOver(f.startsAt, f.host.userId);

    await autoCompleteAppointments();

    expect(await session(f)).toEqual({
      completionStatus: "VOIDED",
      outcome: "PLATFORM_OUTAGE",
    });
    expect(await owedKeyOf(f.seat.paymentId)).toBe(f.leaveKey);
    expect(await topUps(f.seat.paymentId)).toEqual([
      { context: expect.objectContaining({ owedPaise: UNIT }) },
    ]);
    await leaveIsRefunded(f);
    await plainRefund(f.seat.paymentId, UNIT);

    await settlePlatformIncidentForOne(declared.id);
    await ruled(f);

    expect(await total(f.seat.paymentId)).toBe(7 * UNIT);
    expect(await topUps(f.seat.paymentId)).toHaveLength(1);
  });

  it("a staff ruling is refused with its message and changes nothing, then pays once the leave is refunded", async () => {
    const f = await leaveStillOwed();

    await expect(ruled(f)).rejects.toMatchObject({
      httpStatus: 409,
      message: expect.stringMatching(/refund/i),
    });

    expect(await session(f)).toMatchObject({ completionStatus: "COMPLETED" });
    expect(await owedKeyOf(f.seat.paymentId)).toBe(f.leaveKey);
    expect(await topUps(f.seat.paymentId)).toEqual([]);
    await leaveIsRefunded(f);
    await ruled(f);
    expect(await total(f.seat.paymentId)).toBe(7 * UNIT);
  });

  it("an incident waits, then pays on its next run", async () => {
    const f = await leaveStillOwed();
    const declared = await incidentOver(f.startsAt, f.host.userId);
    const walk = async () => {
      const failures: unknown[] = [];
      await enumerateIncident(
        declared,
        { limit: 10, pastDeadline: () => false, now: new Date() },
        {
          voided: 0,
          remediesCreated: 0,
          failed: (_id, error) => failures.push(error),
        },
      );
      return failures;
    };

    expect(await walk()).toEqual([expect.any(OtherRefundOwedError)]);

    expect(await session(f)).toMatchObject({ completionStatus: "COMPLETED" });
    expect(await topUps(f.seat.paymentId)).toEqual([]);
    await leaveIsRefunded(f);
    expect(await walk()).toEqual([]);
    expect(await total(f.seat.paymentId)).toBe(7 * UNIT);
  });
});

it("a seat an organisation paid for gets the share back in its wallet", async () => {
  const writer = await vi.importActual<
    typeof import("../../../lib/payments/operations/booking-refund")
  >("../../../lib/payments/operations/booking-refund");
  refundDoor.refundBookingPayment.mockImplementation(
    writer.refundBookingPayment,
  );
  const f = await attended();
  const accountId = await payFromWallet(f.seat, SHAPE.price);
  await leaves(f);
  await total(f.seat.paymentId);

  await incident(f);

  expect(await total(f.seat.paymentId)).toBe(7 * UNIT);
  const account = await prisma.billingAccount.findUniqueOrThrow({
    where: { id: accountId },
    select: { walletBalancePaise: true },
  });
  expect(Number(account.walletBalancePaise)).toBe(7 * UNIT);
});

it("a seat paid in referral credit is queued for an operator once, with no money sent", async () => {
  const f = await attended();
  await payInCredit({
    paymentId: f.seat.paymentId,
    learner: { userId: f.seat.userId },
  });
  await leaves(f);

  await incident(f);
  await ruled(f);

  expect(await total(f.seat.paymentId)).toBe(0);
  expect(
    await prisma.systemEvent.count({
      where: {
        correlationId: `partial-credit:${f.seat.paymentId}`,
        context: { path: ["occurrenceId"], equals: f.occurrenceId },
      },
    }),
  ).toBe(1);
});
