/**
 * An incident over a session that was already void judges each seat's share on its own payment: a refund on one seat
 * says nothing about another's. Real Postgres. A class of ₹8,000 seats, eight ₹1,000 sessions, two held; Ada leaves
 * (₹6,000 back), staff then rule session 2 cut short, which owes her its ₹1,000, and Ben and Cy stay. And a ₹1,000 webinar with two seats.
 */
import { expect, it } from "vitest";
import "./harness-cancel-route";
import "./harness-incident-walk";
import prisma from "../../../lib/prisma";
import { overturnSessionOutcome } from "../../../lib/backoffice/session-outcomes";
import {
  occurrenceRefundKey,
  readHostedClass,
  scheduleClassMakeUp,
  skipClassMakeUp,
} from "../../../lib/booking/class-sessions";
import { settlePlatformIncidentForOne } from "../../../scripts/appointments/settle-platform-incidents";
import { settleCancelledSessionForOne } from "../../../scripts/appointments/settle-cancelled-sessions";
import { futureAt, HOUR_MS } from "./harness";
import { sweepOwed } from "./harness-ban";
import {
  hostCancels,
  seatClassBuyer,
  type ClassShape,
} from "./harness-class-series";
import { declareOver } from "./harness-incident";
import {
  handRefundSettlingOwed,
  paidClassSeat,
  plainRefund,
  sessionHeldDaysAgo,
} from "./harness-release-doors";
import { refundedPaise, refundOnRowsEachTest } from "./harness-refunds";
import { leaveAsShown } from "./harness-seat-leave";
import { seedWebinar } from "./harness-seats";
import { seedUser } from "../seed";

refundOnRowsEachTest();

const SHAPE: ClassShape = { price: 800_000, sessions: 8, delivered: 2 };
const UNIT = 100_000;
const DAY_MS = 24 * HOUR_MS;

let daysAgo = 140;

const rules = async (
  occurrenceId: string,
  outcome: "CUT_SHORT" | "HOST_ABSENT" | "PLATFORM_OUTAGE",
) =>
  overturnSessionOutcome({
    occurrenceId,
    outcome,
    actorUserId: (await seedUser("ADMIN")).userId,
  });

/** Every refund the payment owes, sent. */
async function total(paymentId: string) {
  await sweepOwed(paymentId);
  await sweepOwed(paymentId);
  return refundedPaise(paymentId);
}

async function cutShortAfterAdaLeft() {
  const { host, cls, seat: ada } = await paidClassSeat(SHAPE);
  const ben = await seatClassBuyer(cls, SHAPE);
  const cy = await seatClassBuyer(cls, SHAPE);
  const occurrenceId = cls.occurrenceIds[1];
  const startsAt = await sessionHeldDaysAgo(occurrenceId, (daysAgo += 1));
  await leaveAsShown({
    kind: "class",
    eventId: cls.classId,
    userId: ada.userId,
  });
  expect(await total(ada.paymentId)).toBe(6 * UNIT);
  await rules(occurrenceId, "CUT_SHORT");
  return { host, cls, ada, ben, cy, occurrenceId, startsAt };
}
type Fixture = Awaited<ReturnType<typeof cutShortAfterAdaLeft>>;
type Seat = Fixture["ada"];

/** Declares and settles an incident of its own second inside the session. */
let declaredCount = 0;
const incident = async (f: Pick<Fixture, "startsAt" | "host">) => {
  const second = 1_000 * ((declaredCount += 1) % 50);
  await settlePlatformIncidentForOne(
    await declareOver(new Date(f.startsAt.getTime() + second), f.host.userId),
  );
};

/** The host schedules session 2's make-up, and the seat takes its refund instead. */
async function skipsMakeUp(f: Fixture, seat: Seat) {
  const hosted = await readHostedClass(f.cls.appointmentId);
  if (!hosted.found) throw new Error("class not found");
  await scheduleClassMakeUp(hosted, f.occurrenceId, futureAt(2, 9));
  await skipClassMakeUp({
    appointmentId: f.cls.appointmentId,
    sourceOccurrenceId: f.occurrenceId,
    userId: seat.userId,
  });
  expect(await total(seat.paymentId)).toBe(UNIT);
}

/** The session's own refund, sent by an operator. */
const refundedByHand = (f: { occurrenceId: string }, seat: Seat) =>
  plainRefund(seat.paymentId, UNIT, {
    dedupeKey: occurrenceRefundKey(f.occurrenceId, seat.paymentId),
  });

/** Session 2's make-up window passes and its day-14 sweep runs. */
async function deadlinePasses(f: Fixture) {
  const past = new Date(Date.now() - 20 * DAY_MS);
  const { outcomeConfirmedAt } =
    await prisma.appointmentOccurrence.findUniqueOrThrow({
      where: { id: f.occurrenceId },
      select: { outcomeConfirmedAt: true },
    });
  await prisma.appointmentOccurrence.update({
    where: { id: f.occurrenceId },
    data: outcomeConfirmedAt
      ? { outcomeConfirmedAt: past }
      : { voidedAt: past },
  });
  await settleCancelledSessionForOne(f.occurrenceId);
}

it("Ben took his refund instead of the make-up: the incident still returns Ada's ₹1,000, and Ben's is not sent twice", async () => {
  const f = await cutShortAfterAdaLeft();
  await skipsMakeUp(f, f.ben);

  await incident(f);

  expect(await total(f.ada.paymentId)).toBe(7 * UNIT);
  expect(await total(f.ben.paymentId)).toBe(UNIT);
  expect(await total(f.cy.paymentId)).toBe(0);
  expect(
    await prisma.appointmentOccurrence.findUniqueOrThrow({
      where: { id: f.occurrenceId },
      select: { completionStatus: true, outcome: true },
    }),
  ).toEqual({ completionStatus: "VOIDED", outcome: "PLATFORM_OUTAGE" });
});

it.each([
  ["before", true],
  ["after", false],
])(
  "Ben's session refunded by hand %s the incident: Ada and Ben are each paid once, and Cy is paid when no make-up comes",
  async (_when, handFirst) => {
    const f = await cutShortAfterAdaLeft();
    if (handFirst) await refundedByHand(f, f.ben);
    await incident(f);
    if (!handFirst) await refundedByHand(f, f.ben);
    expect(await total(f.ada.paymentId)).toBe(7 * UNIT);

    await deadlinePasses(f);

    expect(await total(f.ada.paymentId)).toBe(7 * UNIT);
    expect(await total(f.ben.paymentId)).toBe(UNIT);
    expect(await total(f.cy.paymentId)).toBe(UNIT);
  },
);

it("the session settled for Ben and Cy at its make-up deadline: the incident returns Ada's ₹1,000 and nothing more to them", async () => {
  const f = await cutShortAfterAdaLeft();
  await deadlinePasses(f);
  expect(await total(f.ben.paymentId)).toBe(UNIT);

  await incident(f);
  await incident(f);

  expect(await total(f.ada.paymentId)).toBe(7 * UNIT);
  expect(await total(f.ben.paymentId)).toBe(UNIT);
  expect(await total(f.cy.paymentId)).toBe(UNIT);
});

it("an operator sent Ada ₹400 of the ₹1,000 her session is owed: the rest follows, and the incident adds nothing", async () => {
  const f = await cutShortAfterAdaLeft();
  await handRefundSettlingOwed(f.ada.paymentId, 40_000);
  await refundedByHand(f, f.ben);

  await incident(f);

  expect(await total(f.ada.paymentId)).toBe(7 * UNIT);
  expect(await total(f.ben.paymentId)).toBe(UNIT);
});

it.each([
  ["before", true],
  ["after", false],
])(
  "the class cancelled %s the incident, with Ben already refunded: every seat ends with ₹7,000",
  async (_when, cancelFirst) => {
    const f = await cutShortAfterAdaLeft();
    await skipsMakeUp(f, f.ben);
    const seats = [f.ada, f.ben, f.cy];
    const cancels = async () => {
      expect((await hostCancels(f.host, f.cls.appointmentId)).status).toBe(200);
      for (const s of seats) await total(s.paymentId);
    };
    if (cancelFirst) await cancels();
    await incident(f);
    for (const s of seats) await total(s.paymentId);
    if (!cancelFirst) await cancels();

    for (const s of seats) expect(await total(s.paymentId)).toBe(7 * UNIT);
  },
);

it("a webinar found void before the incident, one of its two seats already refunded: the incident returns the other's ₹1,000 at once", async () => {
  const webinar = await seedWebinar({
    capacity: 10,
    price: UNIT,
    startsAt: new Date(Date.now() - 3 * HOUR_MS),
  });
  const ben = await seatClassBuyer(webinar, { price: UNIT, sessions: 1 });
  const cy = await seatClassBuyer(webinar, { price: UNIT, sessions: 1 });
  const { id: occurrenceId } =
    await prisma.appointmentOccurrence.findFirstOrThrow({
      where: { appointmentId: webinar.appointmentId },
      select: { id: true },
    });
  const startsAt = await sessionHeldDaysAgo(occurrenceId, 2);
  await rules(occurrenceId, "CUT_SHORT");
  await refundedByHand({ occurrenceId }, ben);

  await incident({ startsAt, host: webinar.host });

  expect(await total(ben.paymentId)).toBe(UNIT);
  expect(await total(cy.paymentId)).toBe(UNIT);
});
