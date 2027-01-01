/**
 * @vitest-environment node
 */

/**
 * #1771 K-6 — the class-series doors, one pin per group: a staff door writes
 * its audit row, staff are refused the money doors (series cancel, skip a
 * make-up) before anything runs, and a
 * make-up past day 14 cannot be granted without a reason. Doors that act for
 * every seat ask for a typed word: CANCEL to cancel, REFUND to refund; the
 * series cancel also needs a fresh sign-in.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BackofficeSurface } from "../../lib/auth/backoffice-permissions";
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
let mockRole: "STAFF" | "ADMIN" = vi.hoisted(() => "STAFF");
/** When the operator last signed in; the step-up window is 15 minutes. */
let mockSignedInAt = vi.hoisted(() => new Date());
vi.mock("../../lib/auth-helpers", async () => {
  const { NextResponse } =
    await vi.importActual<typeof import("next/server")>("next/server");
  const { hasBackofficePermission } = await vi.importActual<
    typeof import("../../lib/auth/backoffice-permissions")
  >("../../lib/auth/backoffice-permissions");
  return {
    requireBackofficeSurface: async (surface: BackofficeSurface) =>
      hasBackofficePermission(mockRole, surface)
        ? {
            session: {
              user: { id: "op_1", role: mockRole },
              session: { createdAt: mockSignedInAt },
            },
          }
        : { error: NextResponse.json({}, { status: 403 }) },
  };
});
const create = vi.hoisted(() =>
  vi.fn(async function (_a: unknown) {
    return { id: "row" };
  }),
);
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    $transaction: async (fn: (t: unknown) => unknown) =>
      fn({ opsActionLog: { create: (a: unknown) => create(a) } }),
    appointmentOccurrence: {
      findUnique: async () => ({ appointmentId: "appt_1" }),
    },
    opsActionLog: {
      create: (a: unknown) => create(a),
      // A staff cancel reads the member's rolling total, reserves its refund and settles that row.
      findMany: async () => [],
      updateMany: async () => ({ count: 1 }),
    },
  },
}));
vi.mock("../../lib/backoffice/session-refund-charges", () => ({
  sessionLimitCharges: async () => ({ refunds: [], limited: [] }),
}));
const cancelAppointment = vi.hoisted(() => vi.fn());
vi.mock("../../app/api/appointments/[appointmentId]/cancel/route", () => ({
  POST: (...a: unknown[]) => cancelAppointment(...a),
}));
vi.mock("../../utils/appointmentlock", () => ({
  withAppointmentLock: vi.fn(),
  AppointmentBusyError: class extends Error {},
}));
vi.mock("../../lib/novu/stage-bell", () => ({ stageBell: vi.fn() }));
vi.mock("../../lib/payments/operations/booking-refund", () => ({
  refundBookingPayment: vi.fn(),
}));
vi.mock("../../lib/payments/payouts/earnings-hold", () => ({
  recomputeEarningsHold: vi.fn(),
}));
vi.mock("../../lib/backoffice/money-limit", async () =>
  (
    await vi.importActual<typeof import("../fixtures/ops-door-mocks")>(
      "../fixtures/ops-door-mocks",
    )
  ).moneyBudgetModule(),
);
vi.mock("../../lib/maintenance-edge", () => ({
  getMaintenanceState: async () => ({ phase: "OFF" }),
}));
vi.mock("../../lib/booking/platform-cancel", async () => ({
  ...(await vi.importActual<typeof import("../../lib/booking/platform-cancel")>(
    "../../lib/booking/platform-cancel",
  )),
  platformCancelCharges: vi.fn(async () => []),
}));
vi.mock("../../lib/backoffice/class-doors", async () => ({
  ...(await vi.importActual<typeof import("../../lib/backoffice/class-doors")>(
    "../../lib/backoffice/class-doors",
  )),
  hostedForClass: vi.fn(async function () {
    return { appointment: { id: "appt_1" } };
  }),
}));
const mockCancelSession = vi.hoisted(() =>
  vi.fn(async function (..._a: unknown[]) {
    return {
      misses: 1,
      exitRight: false,
      makeUpBy: new Date("2026-12-31T00:00:00.000Z"),
    };
  }),
);
vi.mock("../../lib/booking/class-sessions", async () => ({
  ...(await vi.importActual<typeof import("../../lib/booking/class-sessions")>(
    "../../lib/booking/class-sessions",
  )),
  cancelClassSession: (...a: unknown[]) => mockCancelSession(...a),
}));
const mockSettleSession = vi.hoisted(() =>
  vi.fn(async function (..._a: unknown[]) {
    return {
      scanned: 1,
      stamped: 1,
      refunded: 3,
      errors: 0,
    };
  }),
);
vi.mock("../../scripts/appointments/settle-cancelled-sessions", () => ({
  settleCancelledSessionForOne: (...a: unknown[]) => mockSettleSession(...a),
}));

import { NextRequest, NextResponse } from "next/server";
import { POST as note } from "../../app/api/admin/class-series/[classId]/note/route";
import { POST as cancelSeries } from "../../app/api/admin/class-series/[classId]/cancel-series/route";
import { POST as skipMakeUp } from "../../app/api/admin/class-series/[classId]/skip-make-up/route";
import { POST as cancelSession } from "../../app/api/admin/class-series/[classId]/cancel-session/route";
import { POST as settleSession } from "../../app/api/admin/class-series/sweeps/settle-session/route";
import { scheduleClassMakeUp } from "../../lib/booking/class-sessions";

const call = (door: typeof note, body: unknown): ReturnType<typeof note> =>
  door(
    new NextRequest("https://x.test/api", {
      method: "POST",
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ classId: "cls_1" } as never) },
  );

beforeEach(() => {
  vi.clearAllMocks();
  mockRole = "STAFF";
  mockSignedInAt = new Date();
});

it("a staff door writes one audit row", async () => {
  const res = await call(note, { reason: "host asked for a call back" });
  expect(res.status).toBe(200);
  expect(create).toHaveBeenCalledTimes(1);
  expect(create.mock.calls[0][0]).toMatchObject({
    data: { surface: "classSeries.support", targetId: "cls_1" },
  });
});

it("refuses staff on the admin money doors before anything runs", async () => {
  const res = await call(cancelSeries, { reason: "host left the platform" });
  expect(res.status).toBe(403);
  const skip = await call(skipMakeUp, {
    occurrenceId: "occ_1",
    userId: "u_1",
    reason: "learner cannot make it",
  });
  expect(skip.status).toBe(403);
  expect(cancelAppointment).not.toHaveBeenCalled();
  expect(create).not.toHaveBeenCalled();
});

it("refuses an admin's series cancel without the typed CANCEL before anything runs", async () => {
  mockRole = "ADMIN";
  const res = await call(cancelSeries, { reason: "host left the platform" });
  expect(res.status).toBe(400);
  expect(cancelAppointment).not.toHaveBeenCalled();
  expect(create).not.toHaveBeenCalled();
});

describe("an admin's series cancel needs a fresh sign-in", () => {
  const typed = { reason: "host left the platform", confirm: "CANCEL" };

  it("refuses a session signed in over 15 minutes ago with 403 REAUTH_REQUIRED before anything runs", async () => {
    mockRole = "ADMIN";
    mockSignedInAt = new Date(Date.now() - 20 * 60 * 1000);
    const res = await call(cancelSeries, typed);
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("REAUTH_REQUIRED");
    expect(cancelAppointment).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it("runs the cancel for a fresh session", async () => {
    mockRole = "ADMIN";
    cancelAppointment.mockResolvedValueOnce(
      NextResponse.json({
        eventRefund: {
          refundsIssued: 2,
          refundedPaise: 1_500_000,
          committedPaise: 4_000_000,
          committedPendingPaise: 2_500_000,
        },
      }),
    );
    const res = await call(cancelSeries, typed);
    expect(res.status).toBe(200);
    expect(cancelAppointment).toHaveBeenCalledTimes(1);
    // The large-action digest reads both figures from this row.
    expect(create.mock.lastCall).toMatchObject([
      {
        data: {
          after: {
            eventRefund: {
              committedPaise: 4_000_000,
              committedPendingPaise: 2_500_000,
            },
          },
        },
      },
    ]);
  });
});

it.each([
  [
    "cancelling one session for every attendee",
    "STAFF",
    () => cancelSession,
    "CANCEL",
    mockCancelSession,
  ],
  [
    "refunding a missed session to every seat",
    "ADMIN",
    () => settleSession,
    "REFUND",
    mockSettleSession,
  ],
] as const)(
  "%s asks for the typed word before anything runs, and runs with it",
  async (_label, role, door, word, action) => {
    mockRole = role;
    const body = { occurrenceId: "occ_1", reason: "the host is unwell" };
    expect((await call(door(), body)).status).toBe(400);
    expect(action).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect((await call(door(), { ...body, confirm: word })).status).toBe(200);
    expect(action).toHaveBeenCalledTimes(1);
  },
);

it("refuses a 14-day bypass without a reason", async () => {
  await expect(
    scheduleClassMakeUp({} as never, "occ_1", new Date(), {
      bypassWindow: { opsActorUserId: "staff_1", reason: " " },
    }),
  ).rejects.toMatchObject({ code: "BYPASS_NEEDS_REASON" });
});
