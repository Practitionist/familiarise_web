/**
 * @vitest-environment node
 */

// Invariant: the operator Appointments read keeps one read in flight on a
// one-connection pool and takes the list `total` from the open tab's count.

import { afterAll, beforeEach, expect, it, vi } from "vitest";
let inFlight = 0;
let peak = 0;
/** Every mocked read takes a tick and records how many overlap. */
function slow<A, R>(fn: (args: A) => R) {
  return vi.fn(async (args: A) => {
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 5));
    inFlight -= 1;
    return fn(args);
  });
}

let countCalls = vi.hoisted(() => 0);
const mockFindMany = vi.hoisted(() =>
  slow((_args: { where: unknown }): unknown[] => []),
);
const mockGroupBy = vi.hoisted(() =>
  slow((_args: { where: unknown }): unknown[] => []),
);
// Each count answers a distinct number, so `total` shows which one it came from.
const mockCount = vi.hoisted(() =>
  slow((_args: { where: unknown }) => (countCalls += 1) * 10),
);

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    appointment: {
      findMany: (args: { where: unknown }) => mockFindMany(args),
      count: (args: { where: unknown }) => mockCount(args),
    },
    appointmentOccurrence: {
      groupBy: (args: { where: unknown }) => mockGroupBy(args),
    },
    user: { findMany: async () => [] },
  },
}));

import { getStaffAppointments } from "../../lib/data/staff-appointments";
import { STAFF_APPOINTMENT_TABS } from "../../lib/data/staff-appointments-schema";

const ORIGINAL_POOL = process.env.PG_POOL_MAX;
beforeEach(() => {
  inFlight = 0;
  peak = 0;
  countCalls = 0;
  vi.clearAllMocks();
  process.env.PG_POOL_MAX = "1";
});
afterAll(() => {
  process.env.PG_POOL_MAX = ORIGINAL_POOL;
});

it.each([null, ...STAFF_APPOINTMENT_TABS])(
  "tab %s: one read in flight, one page of ids and five tab counts",
  async (tab) => {
    const { pagination, counts } = await getStaffAppointments({
      scope: { kind: "all" },
      tab,
    });
    expect(peak).toBe(1);
    expect(mockGroupBy).toHaveBeenCalledTimes(1);
    expect(mockCount).toHaveBeenCalledTimes(5);
    // The counts run in tab order, so the open tab's count is the list's total.
    const order = [...STAFF_APPOINTMENT_TABS];
    const at = order.indexOf(tab ?? "all");
    expect(pagination.total).toBe((at + 1) * 10);
    expect(counts[tab ?? "all"]).toBe(pagination.total);
    // The page's ids are read from sessions of exactly the bookings that count covers.
    const listed = (
      mockGroupBy.mock.calls[0][0].where as {
        AND: [unknown, { appointment: unknown }];
      }
    ).AND[1].appointment;
    expect(listed).toEqual(mockCount.mock.calls[at][0].where);
  },
);

it("reads bookings with no session only on a tab that lists them, and only past the dated ones", async () => {
  await getStaffAppointments({ scope: { kind: "all" }, tab: "upcoming" });
  expect(mockFindMany).not.toHaveBeenCalled();

  await getStaffAppointments({ scope: { kind: "all" }, tab: "all" });
  expect(mockFindMany).toHaveBeenCalledTimes(1);
  expect(mockFindMany.mock.calls[0][0]).toMatchObject({
    where: { AND: [expect.anything(), { occurrences: { none: {} } }] },
    select: { id: true },
  });
});
