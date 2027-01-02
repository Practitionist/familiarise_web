/**
 * @vitest-environment node
 */

// Invariant: a restore puts each released session back as the release found
// it — an unpaid hold stays tentative, a confirmed session comes back firm.

import { expect, it, vi, type Mock } from "vitest";
const transitionOccurrenceCompletion = vi.hoisted(() =>
  vi.fn(
    async (_tx: unknown, args: { where: { id: { in: string[] } } }) =>
      args.where.id.in.length,
  ),
);
vi.mock("../../lib/booking/transitions", async () => ({
  ...(await vi.importActual<typeof import("../../lib/booking/transitions")>(
    "../../lib/booking/transitions",
  )),
  transitionOccurrenceCompletion: (tx: unknown, args: never) =>
    transitionOccurrenceCompletion(tx, args),
}));
vi.mock("../../lib/payments/payouts/earnings-hold", () => ({
  restoreEarningsHold: vi.fn(),
}));

import "../fixtures/no-open-dispute";
import { restoreRescheduledBooking } from "@/lib/booking/reschedule-restore";
import type { Tx } from "@/lib/prisma";

it("restores the hold tentative and the confirmed session firm", async () => {
  const tx = {
    rescheduleRequest: {
      findUnique: vi.fn(async function () {
        return {
          releasedSessions: [
            { ordinal: 1, startsAt: "2030-01-01T10:00:00.000Z" },
            {
              ordinal: 2,
              startsAt: "2030-01-08T10:00:00.000Z",
              tentative: true,
            },
          ],
        };
      }),
      updateMany: vi.fn(),
    },
    payment: { count: vi.fn(async () => 0) },
    // Rows an older build released for the move.
    appointmentOccurrence: { findMany: vi.fn(async () => [{ id: "r-1" }]) },
  };

  const restored = await restoreRescheduledBooking(
    tx as unknown as Tx,
    {
      id: "req-1",
      appointmentId: "appt-1",
      createdAt: new Date(),
      originStatus: null,
      releasedOccurrenceIds: ["firm-1", "hold-2"],
      appointment: null,
    },
    { actorUserId: "u-1", reason: "reschedule withdrawn", op: "test" },
  );

  expect(restored).toEqual({ restored: 2, gone: 0 });
  expect(
    transitionOccurrenceCompletion.mock.calls.map(([, args]) => args),
  ).toEqual([
    expect.objectContaining({
      where: { id: { in: ["firm-1"] } },
      data: { isTentative: false },
    }),
    expect.objectContaining({
      where: { id: { in: ["hold-2"] } },
      data: { isTentative: true },
    }),
  ]);
});

it("a hold paid for since the release comes back confirmed", async () => {
  transitionOccurrenceCompletion.mockClear();
  const tx = {
    rescheduleRequest: {
      findUnique: vi.fn(async function () {
        return {
          releasedSessions: [
            {
              ordinal: 1,
              startsAt: "2030-01-01T10:00:00.000Z",
              tentative: true,
            },
          ],
        };
      }),
      updateMany: vi.fn(),
    },
    payment: { count: vi.fn(async () => 1) },
    // Rows an older build released for the move.
    appointmentOccurrence: { findMany: vi.fn(async () => [{ id: "r-1" }]) },
  };
  await restoreRescheduledBooking(
    tx as unknown as Tx,
    {
      id: "req-2",
      appointmentId: "appt-2",
      createdAt: new Date(),
      originStatus: null,
      releasedOccurrenceIds: ["hold-1"],
      appointment: null,
    },
    { actorUserId: "u-1", reason: "reschedule withdrawn", op: "test" },
  );
  expect(transitionOccurrenceCompletion.mock.calls[0][1]).toMatchObject({
    where: { id: { in: ["hold-1"] } },
    data: { isTentative: false },
  });
});

it("on a booking under a payment dispute, puts nothing back: the released sessions return to the plan at nobody's cost", async () => {
  const guard =
    (await import("../../lib/payments/dispute-guard")) as unknown as {
      bookingIsFrozen: Mock;
    };
  guard.bookingIsFrozen.mockResolvedValueOnce(true);
  transitionOccurrenceCompletion.mockClear();
  const updateMany = vi.fn();
  const tx = {
    rescheduleRequest: {
      findUnique: vi.fn(async function () {
        return { releasedSessions: [] };
      }),
      updateMany,
    },
    payment: { count: vi.fn(async () => 0) },
    // Rows an older build released for the move.
    appointmentOccurrence: { findMany: vi.fn(async () => [{ id: "r-1" }]) },
  };

  const restored = await restoreRescheduledBooking(
    tx as unknown as Tx,
    {
      id: "req-1",
      appointmentId: "appt-1",
      createdAt: new Date(),
      originStatus: null,
      releasedOccurrenceIds: ["firm-1", "hold-2"],
      appointment: null,
    },
    { actorUserId: null, reason: "Proposal lapsed", op: "test" },
  );

  expect(restored).toEqual({ restored: 0, gone: 0 });
  expect(
    transitionOccurrenceCompletion.mock.calls.map(([, args]) => args),
  ).toEqual([
    expect.objectContaining({
      where: { id: { in: ["firm-1", "hold-2"] } },
      to: "CANCELLED",
      fromIn: ["RESCHEDULED"],
    }),
  ]);
  expect(updateMany).toHaveBeenCalledWith({
    where: { id: "req-1", resolutionNote: null },
    data: { resolutionNote: "PAYMENT_DISPUTE_OPENED" },
  });
});
