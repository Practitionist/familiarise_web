/**
 * @vitest-environment node
 */

// Invariant: every booking page and its API read through readAppointmentDetail.
// A move past its deadline is over there without a write; only a session an
// older build released is put back first, and the booking read again.

import { expect, it, vi } from "vitest";
const settle = vi.hoisted(() => vi.fn(async (_appointmentId: string) => true));
vi.mock("../../lib/booking/reschedule-lapse", () => ({
  settleLapsedProposal: (id: string) => settle(id),
}));
const findUnique = vi.hoisted(() => vi.fn());
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: { appointment: { findUnique: (a: unknown) => findUnique(a) } },
}));

import { readAppointmentDetail } from "@/lib/data/appointment-detail";

const withLapsedMove = (session: object) => ({
  id: "appt-1",
  occurrences: [{ id: "occ-1", deletedAt: null, ...session }],
  payments: [],
  participants: [],
  statusHistory: [],
  _count: { occurrences: 0 },
  rescheduleRequests: [
    {
      expiresAt: new Date(Date.now() - 60_000),
      releasedOccurrenceIds: ["occ-1"],
    },
  ],
});

it("shows a booking without its lapsed move, and writes nothing", async () => {
  findUnique.mockResolvedValueOnce(
    withLapsedMove({ isTentative: false, completionStatus: "SCHEDULED" }),
  );
  const detail = await readAppointmentDetail("appt-1");
  expect(detail?.appointment.rescheduleRequests).toEqual([]);
  expect(settle).not.toHaveBeenCalled();
});

it("puts a session an older build released back, and returns the booking as it now stands", async () => {
  findUnique
    .mockReset()
    .mockResolvedValueOnce(
      withLapsedMove({ isTentative: true, completionStatus: "RESCHEDULED" }),
    )
    .mockResolvedValueOnce(null);
  await readAppointmentDetail("appt-1");
  expect(settle).toHaveBeenCalledWith("appt-1");
  expect(findUnique).toHaveBeenCalledTimes(2);
});

it("reads once when no move has lapsed", async () => {
  settle.mockClear();
  findUnique.mockReset().mockResolvedValueOnce(null);
  await readAppointmentDetail("appt-1");
  expect(settle).not.toHaveBeenCalled();
});
