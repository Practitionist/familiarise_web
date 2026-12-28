/**
 * A class pays per session held, on real Postgres: one row per payee and session at capture, a date only for
 * a session held, a release on that date alone, and a date for what the expert keeps however a seat ends.
 */
import { expect, it, vi } from "vitest";
import "./harness-guard-mocks";
import "./harness-incident-walk";
import prisma from "../../../lib/prisma";
import { leaveEventSeat } from "../../../lib/booking/seat-leave";
import { closeCreditReturnWithoutCredit } from "../../../lib/payments/operations/credit-plan-return";
import { dateEndedClassSeats } from "../../../lib/payments/payouts/class-seat-pay";
import { releaseEarningsFromHold } from "../../../scripts/earnings/release-earnings";
import { seedUser } from "../seed";
import { banLearner, sweepOwed } from "./harness-ban";
import {
  accrue,
  classWithSeat,
  type ClassWithSeat,
  datesOf,
  DAY_MS,
  EXPERT_HOLD_MS,
  expertRows,
  ORG_HOLD_MS,
  orgRow,
  realRefundsEachTest,
  ruled,
  rulesHeld,
  SHAPE,
  sharesOf,
} from "./harness-class-pay";
import { hostCancels } from "./harness-class-series";
import { opsAdmin } from "./harness-edges";
import { payInCredit } from "./harness-plan-sessions";
import {
  adminRefundsEvent,
  classEndsAfter,
  declareIncident,
} from "./harness-release-doors";
import { refundedPaise } from "./harness-refunds";
import { leaveAsShown } from "./harness-seat-leave";

vi.mock("../../../lib/feature-flags", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/feature-flags")>(
    "../../../lib/feature-flags",
  )),
  ENABLE_HOST_ORGS: true,
}));

realRefundsEachTest();

/** A class with its one paid seat's earnings written and session 1 held. */
async function oneSessionHeld() {
  const w = await classWithSeat();
  await accrue(w.seat.paymentId);
  const endedAt = await rulesHeld(w.cls, 1);
  return { ...w, endedAt };
}

const net = (r: {
  expertSharePaise: bigint | number;
  refundedSharePaise: bigint | number;
}) => Number(r.expertSharePaise) - Number(r.refundedSharePaise);

it("a capture writes one undated row per payee and session, and the shares add up to the sale", async () => {
  const w = await classWithSeat({ coInstructor: true });
  await accrue(w.seat.paymentId);

  const rows = await expertRows(w.seat.paymentId);
  expect(rows.map((r) => [r.role, r.cycleOrdinal])).toEqual(
    ["OWNER", "COLLABORATOR"].flatMap((role) =>
      [0, 1, 2, 3].map((k) => [role, k]),
    ),
  );
  expect(datesOf(rows).every((d) => d === null)).toBe(true);
  expect((await orgRow(w.seat.paymentId)).holdUntilAt).toBeNull();
  expect((await sharesOf(w.seat.paymentId)).gross).toBe(SHAPE.price);
});

it("each held session dates one row; the organisation's row waits for the last", async () => {
  const w = await oneSessionHeld();
  const { paymentId } = w.seat;
  expect(datesOf(await expertRows(paymentId))).toEqual([
    w.endedAt.getTime() + EXPERT_HOLD_MS,
    null,
    null,
    null,
  ]);
  const ends = [w.endedAt];
  for (const number of [2, 3]) ends.push(await rulesHeld(w.cls, number));
  expect((await orgRow(paymentId)).holdUntilAt).toBeNull();

  const last = await rulesHeld(w.cls, 4);
  expect(datesOf(await expertRows(paymentId))).toEqual(
    [...ends, last].map((end) => end.getTime() + EXPERT_HOLD_MS),
  );
  expect((await orgRow(paymentId)).holdUntilAt?.getTime()).toBe(
    last.getTime() + ORG_HOLD_MS,
  );
});

it("the held session is released while later ones are ahead and one is missed; nothing else is", async () => {
  const w = await oneSessionHeld();
  // Session 2 was cancelled by the host and is neither made up nor refunded.
  await prisma.appointmentOccurrence.update({
    where: { id: w.cls.occurrenceIds[1] },
    data: { completionStatus: "CANCELLED", hostCancelledAt: new Date() },
  });
  await releaseEarningsFromHold();
  expect((await expertRows(w.seat.paymentId)).map((r) => r.status)).toEqual([
    "READY",
    "PENDING",
    "PENDING",
    "PENDING",
  ]);
  expect((await orgRow(w.seat.paymentId)).status).toBe("PENDING");
});

it.each([
  ["a staff ruling", (w: ClassWithSeat) => ruled(w.cls, 1, "CUT_SHORT")],
  [
    "a platform incident",
    async (w: ClassWithSeat) => {
      const { startsAt } = await prisma.appointmentOccurrence.findUniqueOrThrow(
        { where: { id: w.cls.occurrenceIds[0] }, select: { startsAt: true } },
      );
      await declareIncident(
        new Date(startsAt.getTime() + 60_000),
        new Date(startsAt.getTime() + 120_000),
        w.host.userId,
      );
    },
  ],
])(
  "%s that the session was not held takes its date away",
  async (_n, unheld) => {
    const w = await oneSessionHeld();
    await unheld(w);
    expect(datesOf(await expertRows(w.seat.paymentId))).toEqual([
      null,
      null,
      null,
      null,
    ]);
  },
);

it("earnings written after a session was held are dated for it", async () => {
  const w = await classWithSeat();
  const endedAt = await rulesHeld(w.cls, 1);
  await accrue(w.seat.paymentId, true);
  expect(datesOf(await expertRows(w.seat.paymentId))).toEqual([
    endedAt.getTime() + EXPERT_HOLD_MS,
    null,
    null,
    null,
  ]);
});

const seatOf = (w: ClassWithSeat) => ({
  kind: "class" as const,
  eventId: w.cls.classId,
  userId: w.seat.userId,
});

const EXITS: [string, (w: ClassWithSeat) => Promise<unknown>][] = [
  ["the learner leaves", (w) => leaveAsShown(seatOf(w))],
  [
    "the host removes the learner",
    (w) =>
      leaveEventSeat({
        ...seatOf(w),
        actorUserId: w.host.userId,
        isSelfLeave: false,
      }),
  ],
  [
    "the host cancels the class",
    async (w) =>
      expect((await hostCancels(w.host, w.cls.appointmentId)).status).toBe(200),
  ],
  ["the learner is banned", (w) => banLearner(w.seat.userId)],
  ["the host is banned", (w) => banLearner(w.host.userId)],
  [
    "an admin refunds the class",
    async (w) => {
      opsAdmin.id = (await seedUser("ADMIN")).userId;
      await adminRefundsEvent({ classId: w.cls.classId });
    },
  ],
  [
    "the class ends with sessions never placed",
    (w) => classEndsAfter(w.cls, 0, w.seat.paymentId),
  ],
];

it.each(EXITS)(
  "%s after one held session: the refund takes the other three rows and the first keeps its date",
  async (_name, exit) => {
    const w = await oneSessionHeld();
    const { paymentId } = w.seat;
    await exit(w);
    await sweepOwed(paymentId);
    expect((await dateEndedClassSeats(new Date())).errors).toEqual([]);

    expect(await refundedPaise(paymentId)).toBe((SHAPE.price * 3) / 4);
    const rows = await expertRows(paymentId);
    const kept = rows.filter((r) => net(r) > 0);
    // Rounding moves at most a paisa a row; the session held keeps its share otherwise.
    expect(Number(rows[0].expertSharePaise) - net(rows[0])).toBeLessThanOrEqual(
      4,
    );
    expect(
      rows.slice(1).every((r) => net(r) < 5),
      JSON.stringify([
        rows.map((r) => [r.status, net(r)]),
        await prisma.refund.findMany({
          where: { paymentId },
          select: { status: true, purpose: true, cascadedAt: true },
        }),
      ]),
    ).toBe(true);
    expect(rows[0].holdUntilAt?.getTime()).toBe(
      w.endedAt.getTime() + EXPERT_HOLD_MS,
    );
    expect(kept.every((r) => r.holdUntilAt !== null)).toBe(true);
    expect((await orgRow(paymentId)).holdUntilAt).not.toBeNull();
  },
);

it("what a late leaver forfeits is paid from seven days after they leave", async () => {
  const w = await oneSessionHeld();
  // Session 2 starts in ten hours: leaving returns half of it.
  const startsAt = new Date(Date.now() + 10 * 3_600_000);
  await prisma.appointmentOccurrence.update({
    where: { id: w.cls.occurrenceIds[1] },
    data: { startsAt, endsAt: new Date(startsAt.getTime() + 3_600_000) },
  });
  await leaveAsShown(seatOf(w));
  const now = new Date();
  await dateEndedClassSeats(now);

  const [, forfeited] = await expertRows(w.seat.paymentId);
  expect(net(forfeited)).toBeGreaterThan(0);
  expect(forfeited.holdUntilAt?.getTime()).toBe(now.getTime() + EXPERT_HOLD_MS);
});

it("a credit seat left to a person keeps its rows held, and closing the item dates them", async () => {
  const w = await oneSessionHeld();
  const { paymentId } = w.seat;
  await payInCredit({ paymentId, learner: { userId: w.seat.userId } });
  // A seat priced at zero is free and owes nothing; this one was paid for in credit.
  await prisma.payment.update({
    where: { id: paymentId },
    data: { originalAmountPaise: BigInt(SHAPE.price) },
  });
  expect((await hostCancels(w.host, w.cls.appointmentId)).status).toBe(200);
  await dateEndedClassSeats(new Date());
  await releaseEarningsFromHold();
  expect((await expertRows(paymentId)).map((r) => r.status)).toEqual(
    Array(4).fill("HELD"),
  );

  await prisma.$transaction(async (tx) =>
    closeCreditReturnWithoutCredit(tx, {
      paymentId,
      initiatedByUserId: (await seedUser("ADMIN")).userId,
      reason: "database tier",
    }),
  );
  await dateEndedClassSeats(new Date());
  const rows = await expertRows(paymentId);
  expect(rows.every((r) => r.status === "PENDING" && r.holdUntilAt)).toBe(true);
  expect(rows[1].holdUntilAt!.getTime()).toBeGreaterThan(
    Date.now() + 6 * DAY_MS,
  );
});
