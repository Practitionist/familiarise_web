/**
 * A class cancelled while a session that has ended still waits for its attendance verdict keeps that session: the
 * cancel's quote counts it as delivered, so the session is judged like any other and an outage found later returns
 * its share, once, whatever comes first. Real Postgres. A ₹8,000 seat, eight ₹1,000 sessions, two held, the rest
 * ahead, so the cancel returns ₹6,000 and the outage of session 2 makes it ₹7,000.
 */
import { expect, it, vi } from "vitest";
import "./harness-cancel-route.vt";
import "./harness-incident-walk.vt";
import prisma from "../../../lib/prisma";
import { NOVU_WORKFLOWS } from "../../../lib/novu/workflows";
import { overturnSessionOutcome } from "../../../lib/backoffice/session-outcomes";
import {
  decideSlotOutcome,
  OUTCOME_SLOT_SELECT,
} from "../../../lib/booking/session-outcome-sweep";
import {
  classSeriesLedgers,
  quoteWholeEventRefunds,
} from "../../../lib/payments/operations/event-refunds";
import { clearOfIncidents } from "../../../scripts/earnings/release-earnings";
import { settlePlatformIncidentForOne } from "../../../scripts/appointments/settle-platform-incidents";
import { settleCancelledSessionForOne } from "../../../scripts/appointments/settle-cancelled-sessions";
import { HOUR_MS } from "./harness";
import { banLearner, sweepOwed } from "./harness-ban";
import {
  hostCancels,
  seatClassBuyer,
  type ClassShape,
} from "./harness-class-series.vt";
import { refundDoor } from "./harness-edges.vt";
import { declareOver, incidentOver } from "./harness-incident";
import { payFromWallet } from "./harness-outage-plan";
import { payInCredit } from "./harness-plan-sessions";
import {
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

/** A day of its own for each ended session, so no incident here overlaps another test's session. */
let daysAgo = 90;

/** A seat on a class whose session 2 has ended with no verdict yet. */
async function endedUnjudged() {
  const { host, cls, seat } = await paidClassSeat(SHAPE);
  const occurrenceId = cls.occurrenceIds[1];
  const startsAt = await sessionHeldDaysAgo(occurrenceId, (daysAgo += 1));
  await prisma.appointmentOccurrence.update({
    where: { id: occurrenceId },
    data: { completionStatus: "SCHEDULED" },
  });
  return { host, cls, seat, occurrenceId, startsAt };
}
type Fixture = Awaited<ReturnType<typeof endedUnjudged>>;

const session = (id: string) =>
  prisma.appointmentOccurrence.findUniqueOrThrow({
    where: { id },
    select: { completionStatus: true, outcome: true, deletedAt: true },
  });

/** Every refund the payment owes, sent. */
async function total(paymentId: string) {
  await sweepOwed(paymentId);
  await sweepOwed(paymentId);
  return refundedPaise(paymentId);
}

const cancels = async (f: Fixture) => {
  expect((await hostCancels(f.host, f.cls.appointmentId)).status).toBe(200);
};
const hostBanned = async (f: Fixture) => {
  expect((await banLearner(f.host.userId)).failures).toEqual([]);
};
/** Declares and settles an incident of its own second inside the session. */
let declaredCount = 0;
const incident = async (f: Fixture) => {
  const second = 1_000 * ((declaredCount += 1) % 50);
  await settlePlatformIncidentForOne(
    await declareOver(new Date(f.startsAt.getTime() + second), f.host.userId),
  );
};
const leaves = (f: Fixture) =>
  leaveAsShown({
    kind: "class",
    eventId: f.cls.classId,
    userId: f.seat.userId,
  });
const ruled =
  (outcome: "CUT_SHORT" | "PLATFORM_OUTAGE" | "HELD") => async (f: Fixture) => {
    await overturnSessionOutcome({
      occurrenceId: f.occurrenceId,
      outcome,
      actorUserId: (await seedUser("ADMIN")).userId,
    });
  };
/** The attendance verdict, with the platform's own outage over the session's first minute. */
const judgedOutage = async (f: Fixture) => {
  await decideSlotOutcome(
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
};
/** The attendance verdict that the session was held. */
const judgedHeld = async (f: Fixture) => {
  const { count } = await prisma.appointmentOccurrence.updateMany({
    where: {
      id: f.occurrenceId,
      completionStatus: "SCHEDULED",
      deletedAt: null,
    },
    data: { completionStatus: "COMPLETED", outcome: "HELD" },
  });
  expect(count).toBe(1);
};

it("the cancel leaves the ended session waiting for its verdict and returns the ₹6,000 the preview quoted", async () => {
  const f = await endedUnjudged();
  const quote = await quoteWholeEventRefunds(
    "class",
    f.cls.classId,
    await classSeriesLedgers(f.cls.classId),
  );
  expect(quote.owedPaise).toBe(6 * UNIT);

  await cancels(f);

  expect(await total(f.seat.paymentId)).toBe(quote.owedPaise);
  expect(await session(f.occurrenceId)).toEqual({
    completionStatus: "SCHEDULED",
    outcome: null,
    deletedAt: null,
  });
  expect(await session(f.cls.occurrenceIds[2])).toMatchObject({
    completionStatus: "CANCELLED",
    deletedAt: expect.any(Date),
  });
});

it("an ended session released for a new time, and one under way when the host is banned, are cancelled: neither was delivered", async () => {
  const f = await endedUnjudged();
  await prisma.appointmentOccurrence.update({
    where: { id: f.occurrenceId },
    data: { completionStatus: "RESCHEDULED" },
  });
  const running = f.cls.occurrenceIds[2];
  await prisma.appointmentOccurrence.update({
    where: { id: running },
    data: {
      startsAt: new Date(Date.now() - 20 * 60_000),
      endsAt: new Date(Date.now() + 40 * 60_000),
    },
  });

  await hostBanned(f);

  for (const id of [f.occurrenceId, running]) {
    expect(await session(id)).toMatchObject({
      completionStatus: "CANCELLED",
      deletedAt: expect.any(Date),
    });
  }
  expect(await total(f.seat.paymentId)).toBe(7 * UNIT);
});

type Step = (f: Fixture) => Promise<unknown>;
const ORDERS: [string, Step[]][] = [
  ["the cancel, then the incident", [cancels, incident]],
  ["the incident, then the cancel", [incident, cancels]],
  ["the cancel, then the incident twice", [cancels, incident, incident]],
  ["the cancel, a held verdict, the incident", [cancels, judgedHeld, incident]],
  ["the cancel, the attendance verdict's outage", [cancels, judgedOutage]],
  [
    "the cancel, the attendance verdict's outage, the incident",
    [cancels, judgedOutage, incident],
  ],
  [
    "the cancel, a held verdict, a cut-short ruling, the incident",
    [cancels, judgedHeld, ruled("CUT_SHORT"), incident],
  ],
  [
    "the cancel, the incident, a staff ruling",
    [cancels, incident, ruled("PLATFORM_OUTAGE")],
  ],
  ["a leave, the cancel, the incident", [leaves, cancels, incident]],
  ["a leave, the incident, the cancel", [leaves, incident, cancels]],
  ["the host's ban, then the incident", [hostBanned, incident]],
  ["the incident, then the host's ban", [incident, hostBanned]],
  [
    "the host's ban, the attendance verdict's outage",
    [hostBanned, judgedOutage],
  ],
  [
    "the host's ban, a held verdict, a cut-short ruling, the incident",
    [hostBanned, judgedHeld, ruled("CUT_SHORT"), incident],
  ],
  [
    "the host's ban, the attendance verdict's outage, the incident, a staff ruling",
    [hostBanned, judgedOutage, incident, ruled("PLATFORM_OUTAGE")],
  ],
];

it.each(ORDERS)("%s: ₹7,000 in all", async (_order, steps) => {
  const f = await endedUnjudged();
  for (const step of steps) {
    await step(f);
    await total(f.seat.paymentId);
  }

  expect(await total(f.seat.paymentId)).toBe(7 * UNIT);
});

it("a cancel and an incident at the same moment pay it once", async () => {
  const f = await endedUnjudged();
  const declared = await incidentOver(f.startsAt, f.host.userId);

  await Promise.allSettled([
    hostCancels(f.host, f.cls.appointmentId),
    settlePlatformIncidentForOne(declared.id),
  ]);
  if ((await session(f.cls.occurrenceIds[2])).completionStatus !== "CANCELLED")
    await cancels(f);
  await total(f.seat.paymentId);
  await settlePlatformIncidentForOne(declared.id);

  expect(await total(f.seat.paymentId)).toBe(7 * UNIT);
});

it.each([
  ["₹400", 40_000, 7 * UNIT],
  ["₹1,500", 150_000, 750_000],
])(
  "%s refunded by hand after the cancel counts towards it",
  async (_amount, paise, expected) => {
    const f = await endedUnjudged();
    await cancels(f);
    await total(f.seat.paymentId);
    await plainRefund(f.seat.paymentId, paise);

    await incident(f);

    expect(await total(f.seat.paymentId)).toBe(expected);
  },
);

it("a learner who left and one who stayed until the cancel are each paid once, and a seat bought after the session is not", async () => {
  const f = await endedUnjudged();
  const stays = await seatClassBuyer(f.cls, SHAPE);
  const late = await seatClassBuyer(f.cls, { price: 600_000, sessions: 6 });
  await prisma.appointmentParticipant.updateMany({
    where: { paymentId: late.paymentId },
    data: { sessionsSold: [3, 4, 5, 6, 7, 8] },
  });
  await leaves(f);
  await cancels(f);
  for (const seat of [f.seat, stays, late]) await total(seat.paymentId);

  await incident(f);

  expect(await total(f.seat.paymentId)).toBe(7 * UNIT);
  expect(await total(stays.paymentId)).toBe(7 * UNIT);
  expect(await total(late.paymentId)).toBe(6 * UNIT);
});

it("an incident not yet walked holds the class's earnings for the ended session after the cancel", async () => {
  const f = await endedUnjudged();
  await cancels(f);
  const declared = await incidentOver(f.startsAt, f.host.userId);

  const { AND } = clearOfIncidents([declared]);

  expect(
    await prisma.payment.count({
      where: { id: f.seat.paymentId, ...AND?.[0].payment },
    }),
  ).toBe(0);
});

it("a void after the cancel is stamped settled at its make-up deadline with nothing sent, and an incident still returns the ₹1,000", async () => {
  const f = await endedUnjudged();
  await cancels(f);
  await total(f.seat.paymentId);
  await judgedHeld(f);
  await ruled("CUT_SHORT")(f);
  const past = new Date(Date.now() - 20 * DAY_MS);
  await prisma.appointmentOccurrence.update({
    where: { id: f.occurrenceId },
    data: { outcomeConfirmedAt: past },
  });
  expect((await settleCancelledSessionForOne(f.occurrenceId)).stamped).toBe(1);
  expect(await total(f.seat.paymentId)).toBe(6 * UNIT);

  await incident(f);

  expect(await total(f.seat.paymentId)).toBe(7 * UNIT);
});

it("a seat an organisation paid for gets the share back in its wallet", async () => {
  const writer = await vi.importActual<
    typeof import("../../../lib/payments/operations/booking-refund")
  >("../../../lib/payments/operations/booking-refund");
  refundDoor.refundBookingPayment.mockImplementation(
    writer.refundBookingPayment,
  );
  const f = await endedUnjudged();
  const accountId = await payFromWallet(f.seat, SHAPE.price);
  await cancels(f);
  await total(f.seat.paymentId);

  await incident(f);

  expect(await total(f.seat.paymentId)).toBe(7 * UNIT);
  const account = await prisma.billingAccount.findUniqueOrThrow({
    where: { id: accountId },
    select: { walletBalancePaise: true },
  });
  expect(Number(account.walletBalancePaise)).toBe(7 * UNIT);
});

it("a seat paid in referral credit is queued for an operator for the ended session, with no money sent", async () => {
  const f = await endedUnjudged();
  await payInCredit({
    paymentId: f.seat.paymentId,
    learner: { userId: f.seat.userId },
  });
  await cancels(f);

  await incident(f);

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

it("on a banned host's class, a seat paid in credit is left to an operator and does not hold back the card seat beside it", async () => {
  const f = await endedUnjudged();
  const credit = await seatClassBuyer(f.cls, SHAPE);
  await payInCredit({
    paymentId: credit.paymentId,
    learner: { userId: credit.userId },
  });
  await hostBanned(f);

  await incident(f);

  expect(await total(f.seat.paymentId)).toBe(7 * UNIT);
  expect(await total(credit.paymentId)).toBe(0);
  expect(await session(f.occurrenceId)).toMatchObject({
    completionStatus: "VOIDED",
    outcome: "PLATFORM_OUTAGE",
  });
});

it("a banned host's class promises its seats no make-up when the ended session is found void", async () => {
  const f = await endedUnjudged();
  await hostBanned(f);

  await judgedOutage(f);

  expect(await session(f.occurrenceId)).toMatchObject({
    completionStatus: "VOIDED",
  });
  expect(
    await prisma.notificationOutbox.count({
      where: {
        workflowId: NOVU_WORKFLOWS.CLASS_SESSION_CANCELLED,
        recipients: { has: f.seat.userId },
      },
    }),
  ).toBe(0);
});
