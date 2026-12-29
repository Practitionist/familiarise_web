/**
 * A seat sold before class pay per session, on real Postgres: the next verdict on its class splits its one row
 * per payee into one per session, to the paisa and once; a row on hold keeps the old rule and still releases.
 */
import { expect, it, vi } from "vitest";
import "./harness-guard-mocks";
import prisma from "../../../lib/prisma";
import { releaseEarningsFromHold } from "../../../scripts/earnings/release-earnings";
import {
  accrue,
  classWithSeat,
  type ClassWithSeat,
  datesOf,
  DAY_MS,
  EXPERT_HOLD_MS,
  expertRows,
  orgRow,
  ruled,
  rulesHeld,
  sharesOf,
} from "./harness-class-pay";
import { sessionHeldDaysAgo } from "./harness-release-doors";

vi.mock("../../../lib/feature-flags", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/feature-flags")>(
    "../../../lib/feature-flags",
  )),
  ENABLE_HOST_ORGS: true,
}));

/** The seat's earnings as they were written before: one dated row per payee. */
async function soldBefore({
  coInstructor = false,
  sessionsSold = [1, 2, 3, 4],
  status = "PENDING" as "PENDING" | "PENDING_TRUST",
} = {}) {
  const w = await classWithSeat({ coInstructor });
  const { paymentId } = w.seat;
  await prisma.appointmentParticipant.updateMany({
    where: { paymentId },
    data: { sessionsSold: [] },
  });
  // A seat with no stored list is written as one row.
  await accrue(paymentId);
  await prisma.appointmentParticipant.updateMany({
    where: { paymentId },
    data: { sessionsSold, sessionsPurchased: sessionsSold.length },
  });
  await prisma.expertEarnings.updateMany({
    where: { paymentId },
    data: { status },
  });
  await prisma.organizationEarnings.updateMany({
    where: { paymentId },
    data: { status },
  });
  const rows = await expertRows(paymentId);
  expect(rows.map((r) => r.cycleOrdinal)).toEqual(rows.map(() => null));
  expect(rows.every((r) => r.holdUntilAt)).toBe(true);
  return { ...w, before: await sharesOf(paymentId), rows };
}

/** Session `number` was held before the new rule. */
async function heldBefore(cls: ClassWithSeat["cls"], number: number) {
  const id = cls.occurrenceIds[number - 1];
  await sessionHeldDaysAgo(id, 60 - number);
  const { endsAt } = await prisma.appointmentOccurrence.findUniqueOrThrow({
    where: { id },
    select: { endsAt: true },
  });
  return endsAt;
}

const eventsOf = (appointmentId: string) =>
  prisma.systemEvent.findMany({
    where: { correlationId: `class-pay-per-session:${appointmentId}` },
    select: { message: true, context: true },
  });

it("a seat half held is split to the paisa, its held sessions dated from their own ends, once however often it runs", async () => {
  const w = await soldBefore();
  const { paymentId } = w.seat;
  const ends = [await heldBefore(w.cls, 1), await heldBefore(w.cls, 2)];
  ends.push(await rulesHeld(w.cls, 3));

  const rows = await expertRows(paymentId);
  expect(rows.map((r) => r.cycleOrdinal)).toEqual([0, 1, 2, 3]);
  expect(rows[0].id).toBe(w.rows[0].id);
  expect(new Set(rows.map((r) => r.createdAt.getTime())).size).toBe(1);
  expect(datesOf(rows)).toEqual([
    ...ends.map((end) => end.getTime() + EXPERT_HOLD_MS),
    null,
  ]);
  expect(await sharesOf(paymentId)).toEqual(w.before);
  expect((await orgRow(paymentId)).holdUntilAt).toBeNull();

  await ruled(w.cls, 3, "CUT_SHORT");
  await ruled(w.cls, 3, "HELD");
  expect((await expertRows(paymentId)).map((r) => r.id)).toEqual(
    rows.map((r) => r.id),
  );
  expect(await sharesOf(paymentId)).toEqual(w.before);
  const events = await eventsOf(w.cls.appointmentId);
  expect(events.map((e) => e.context)).toEqual([
    expect.objectContaining({ converted: 1, left: {} }),
  ]);

  // The sessions held long ago are payable at once.
  await releaseEarningsFromHold();
  expect((await expertRows(paymentId)).map((r) => r.status)).toEqual([
    "READY",
    "READY",
    "READY",
    "PENDING",
  ]);
});

it("a late joiner's seat is split over the sessions it bought", async () => {
  const w = await soldBefore({ sessionsSold: [3, 4] });
  await heldBefore(w.cls, 1);
  const third = await rulesHeld(w.cls, 3);
  const rows = await expertRows(w.seat.paymentId);
  expect(rows.map((r) => r.cycleOrdinal)).toEqual([0, 1]);
  expect(datesOf(rows)).toEqual([third.getTime() + EXPERT_HOLD_MS, null]);
  expect(await sharesOf(w.seat.paymentId)).toEqual(w.before);
});

it("each payee of a class with a co-instructor keeps their own share", async () => {
  const w = await soldBefore({ coInstructor: true });
  const own = async () => {
    const totals: Record<string, number> = {};
    for (const r of await expertRows(w.seat.paymentId)) {
      totals[r.expertProfileId] =
        (totals[r.expertProfileId] ?? 0) + Number(r.expertSharePaise);
    }
    return totals;
  };
  const before = await own();
  expect(Object.keys(before)).toHaveLength(2);
  await rulesHeld(w.cls, 1);
  expect(await expertRows(w.seat.paymentId)).toHaveLength(8);
  expect(await own()).toEqual(before);
  expect(await sharesOf(w.seat.paymentId)).toEqual(w.before);
});

it("a seat whose organisation has not paid its invoice is split and keeps waiting for the invoice", async () => {
  const w = await soldBefore({ status: "PENDING_TRUST" });
  await rulesHeld(w.cls, 1);
  await releaseEarningsFromHold();
  const rows = await expertRows(w.seat.paymentId);
  expect(rows.map((r) => r.status)).toEqual(
    Array.from({ length: 4 }, () => "PENDING_TRUST"),
  );
  expect(rows[0].holdUntilAt).not.toBeNull();
  expect(await sharesOf(w.seat.paymentId)).toEqual(w.before);
});

it("a row on hold is left whole with its reason, and is released after the whole class as before", async () => {
  const w = await soldBefore();
  const { paymentId } = w.seat;
  const [row] = w.rows;
  const hold = await prisma.earningsHold.create({
    data: {
      expertEarningsId: row.id,
      reason: "SUPPORT_CASE",
      sourceRef: `dbtier:${paymentId}`,
    },
  });
  await prisma.expertEarnings.update({
    where: { id: row.id },
    data: { status: "HELD", preHoldStatus: "PENDING" },
  });
  await rulesHeld(w.cls, 1);
  expect(await expertRows(paymentId)).toMatchObject([
    { id: row.id, cycleOrdinal: null, holdUntilAt: row.holdUntilAt },
  ]);
  const [event] = await eventsOf(w.cls.appointmentId);
  expect(event.context).toMatchObject({ converted: 0, left: { "on hold": 1 } });

  await prisma.earningsHold.update({
    where: { id: hold.id },
    data: { releasedAt: new Date() },
  });
  await prisma.expertEarnings.update({
    where: { id: row.id },
    data: {
      status: "PENDING",
      preHoldStatus: null,
      holdUntilAt: new Date(Date.now() - DAY_MS),
    },
  });
  await releaseEarningsFromHold();
  expect((await expertRows(paymentId))[0].status).toBe("PENDING");
  for (const number of [2, 3, 4]) await rulesHeld(w.cls, number);
  await releaseEarningsFromHold();
  expect((await expertRows(paymentId)).map((r) => r.status)).toEqual(["READY"]);
});
