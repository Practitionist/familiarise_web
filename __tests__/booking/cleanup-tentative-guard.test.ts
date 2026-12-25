/**
 * @vitest-environment node
 */

/**
 * #829 — the tentative-slot cleanup must never release a slot that was
 * confirmed (or paid) between its scan and its write. The CAS WHERE re-states
 * isTentative + no-SUCCEEDED-payment, so a concurrent capture webhook's flip
 * makes the row stop matching (re-evaluated under the row lock) instead of
 * being released. The release itself is a soft cancel, so the row survives.
 */

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
vi.mock("../../lib/prisma", () => {
  const client: Record<string, unknown> = {
    appointmentOccurrence: {
      findMany: vi.fn(),
      updateManyAndReturn: vi.fn().mockResolvedValue([]),
    },
    bookingStatusHistory: { create: vi.fn().mockResolvedValue({}) },
    $disconnect: vi.fn(),
  };
  // #1319 wave 6 — the release runs inside $transaction so the tombstone and
  // its history rows land together; the callback gets the same mocked client.
  client.$transaction = vi.fn((arg: unknown) =>
    typeof arg === "function"
      ? (arg as (tx: unknown) => unknown)(client)
      : Promise.all(arg as Promise<unknown>[]),
  );
  return { __esModule: true, default: client };
});
vi.mock("../../lib/cron/with-cron-lock", () => ({
  withCronLock: vi.fn((_j: string, _o: unknown, fn: () => unknown) => fn()),
  CronLockHeldError: class CronLockHeldError extends Error {},
  CronLockUnavailableError: class CronLockUnavailableError extends Error {},
  LONG_JOB_TTL_MS: 35 * 60 * 1000,
}));

import prisma from "../../lib/prisma";
import { cleanupTentativeOccurrences } from "@/scripts/appointments/cleanup-tentative-occurrences";

const mocked = prisma as unknown as {
  appointmentOccurrence: {
    findMany: Mock;
    updateManyAndReturn: Mock;
  };
};

const STALE_SLOT = {
  id: "slot-1",
  appointmentId: "appt-1",
  completionStatus: "SCHEDULED",
  createdAt: new Date("2026-05-01T00:00:00Z"),
  updatedAt: new Date("2026-05-01T00:00:00Z"),
  startsAt: new Date("2026-05-02T10:00:00Z"),
  endsAt: new Date("2026-05-02T11:00:00Z"),
  appointment: { payments: [], consultation: null, mentorship: null },
};

beforeEach(() => vi.clearAllMocks());

describe("#829 — cleanup release re-states the tentative + unpaid guards", () => {
  it("carries isTentative + no-SUCCEEDED-payment in the CAS WHERE", async () => {
    mocked.appointmentOccurrence.findMany.mockResolvedValue([STALE_SLOT]);
    mocked.appointmentOccurrence.updateManyAndReturn.mockResolvedValue([
      { id: "slot-1" },
    ]);

    const result = await cleanupTentativeOccurrences();

    expect(result.slotsReleased).toBe(1);
    expect(
      mocked.appointmentOccurrence.updateManyAndReturn,
    ).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: { in: ["slot-1"] },
          isTentative: true,
          deletedAt: null,
          // The parent-status guards ride alongside (wave 6); the money
          // predicate is what this pin protects.
          appointment: expect.objectContaining({
            payments: { none: { paymentStatus: "SUCCEEDED" } },
          }),
          // The from-set is the optimistic lock: a stale hold is released
          // from SCHEDULED, UNVERIFIED or RESCHEDULED. COMPLETED stays out,
          // because a session that happened is not a stale hold.
          completionStatus: { in: ["SCHEDULED", "UNVERIFIED", "RESCHEDULED"] },
        }),
        data: expect.objectContaining({ completionStatus: "CANCELLED" }),
      }),
    );
    // Freed by status, with the row left behind for support.
    const [{ data }] =
      mocked.appointmentOccurrence.updateManyAndReturn.mock.calls[0];
    expect(data.deletedAt).toBeInstanceOf(Date);
  });

  it("excludes already-released rows from the cohort read", async () => {
    // Without this the sweep re-collects its own soft-cancelled rows every
    // run and a backlog fills the per-run cap with dead slots forever.
    mocked.appointmentOccurrence.findMany.mockResolvedValue([]);
    await cleanupTentativeOccurrences();

    const [cohortRead] = mocked.appointmentOccurrence.findMany.mock.calls[0];
    expect(cohortRead.where).toEqual(
      expect.objectContaining({ isTentative: true, deletedAt: null }),
    );
  });

  it("reads and logs ids only, never a participant's name or email", async () => {
    const lines: string[] = [];
    const log = vi
      .spyOn(console, "log")
      .mockImplementation((...args: unknown[]) => {
        lines.push(args.join(" "));
      });
    // A read that still loaded the booker would print them.
    const booker = {
      requestedBy: {
        user: { name: "Priya Sharma", email: "priya@example.com" },
      },
    };
    mocked.appointmentOccurrence.findMany.mockResolvedValue([
      {
        ...STALE_SLOT,
        appointment: { payments: [], consultation: booker, mentorship: null },
      },
    ]);

    await cleanupTentativeOccurrences();
    log.mockRestore();

    const printed = lines.join("\n");
    expect(printed).toContain("slot-1");
    expect(printed).not.toContain("Priya Sharma");
    expect(printed).not.toContain("priya@example.com");
    const [cohortRead] = mocked.appointmentOccurrence.findMany.mock.calls[0];
    expect(JSON.stringify(cohortRead.include)).not.toMatch(/name|email/);
  });

  it("releases nothing when the scan finds nothing", async () => {
    mocked.appointmentOccurrence.findMany.mockResolvedValue([]);
    await cleanupTentativeOccurrences();
    expect(
      mocked.appointmentOccurrence.updateManyAndReturn,
    ).not.toHaveBeenCalled();
  });
});

describe("a session being moved, held by a live trial or planned by a draft is not a stale hold", () => {
  const OPEN_MOVE_GUARD = {
    rescheduleRequests: { none: { status: { in: ["PENDING_REVIEW"] } } },
  };
  const LIVE_TRIAL_GUARD = {
    OR: [
      { trial: null },
      { trial: { status: { notIn: ["AWAITING_PAYMENT", "SCHEDULED"] } } },
    ],
  };

  it("leaves out a released session whose reschedule request is open", async () => {
    mocked.appointmentOccurrence.findMany.mockResolvedValue([]);
    await cleanupTentativeOccurrences();

    const [cohortRead] = mocked.appointmentOccurrence.findMany.mock.calls[0];
    expect(cohortRead.where.appointment).toEqual(
      expect.objectContaining(OPEN_MOVE_GUARD),
    );
  });

  it("leaves out the session of a trial that is awaiting payment or scheduled", async () => {
    mocked.appointmentOccurrence.findMany.mockResolvedValue([]);
    await cleanupTentativeOccurrences();

    const [cohortRead] = mocked.appointmentOccurrence.findMany.mock.calls[0];
    expect(cohortRead.where.appointment.AND).toEqual(
      expect.arrayContaining([LIVE_TRIAL_GUARD]),
    );
  });

  it.each(["webinar", "class"])(
    "leaves out the times a draft %s was saved with, in the read and the release",
    async (kind) => {
      const guard = {
        OR: [
          { [kind]: null },
          { [kind]: { status: { notIn: ["DRAFT", "SCHEDULED"] } } },
        ],
      };
      mocked.appointmentOccurrence.findMany.mockResolvedValue([STALE_SLOT]);
      mocked.appointmentOccurrence.updateManyAndReturn.mockResolvedValue([
        { id: "slot-1" },
      ]);
      await cleanupTentativeOccurrences();

      const [cohortRead] = mocked.appointmentOccurrence.findMany.mock.calls[0];
      const [release] =
        mocked.appointmentOccurrence.updateManyAndReturn.mock.calls[0];
      for (const { where } of [cohortRead, release]) {
        expect(where.appointment.AND).toEqual(expect.arrayContaining([guard]));
      }
    },
  );

  it("re-states both guards in the release compare-and-set", async () => {
    mocked.appointmentOccurrence.findMany.mockResolvedValue([STALE_SLOT]);
    mocked.appointmentOccurrence.updateManyAndReturn.mockResolvedValue([
      { id: "slot-1" },
    ]);
    await cleanupTentativeOccurrences();

    const [{ where }] =
      mocked.appointmentOccurrence.updateManyAndReturn.mock.calls[0];
    expect(where.appointment).toEqual(expect.objectContaining(OPEN_MOVE_GUARD));
    expect(where.appointment.AND).toEqual(
      expect.arrayContaining([LIVE_TRIAL_GUARD]),
    );
  });
});
